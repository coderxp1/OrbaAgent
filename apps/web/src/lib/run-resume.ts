import {
  getChatRunStore,
  registerRunController,
  unregisterRunController,
  type ChatRunRecord,
  type ChatRunStore,
} from "./chat-runs";
import { getConversationStore } from "./conversations";
import { runLangdockPrimaryChat } from "./langdock-primary";
import { PROFILE_DEFINITIONS, type OrbaProfileId } from "./intelligence/profiles";
import { captureRunDeliveryBaseline, runPostStreamDelivery } from "./run-delivery-pipeline";

/**
 * Resume driver for interrupted chat runs (cycle 103, paul
 * 2026-12-09). A platform restart used to be fatal to any run in
 * flight: the journal honestly marked it "interrupted" and the
 * customer got RUN_FAILED — for a minutes-long video render, the
 * exact failure paul hit when an activation restart landed in the
 * middle of his Orba Video production. His requirement: users
 * running videos at the same time (or a restart, or any other
 * interruption) must not lose the run.
 *
 * How it works: when a conversation's run journal is read, any
 * interrupted run that was never resumed is claimed (exactly once,
 * atomically) and re-driven as a NEW run in the same conversation
 * carrying the ORIGINAL trace id — so a client still polling that
 * trace follows the resumed run to completion instead of failing.
 * The re-drive rebuilds history from the server-side conversation
 * store and appends a platform recovery note (API-bound only): the
 * agent must first check the state of work already started (for a
 * video, the HeyGen render/session status from the identifiers in
 * the conversation) and continue from there, never starting a
 * duplicate render or repeating completed steps.
 *
 * The resumed run executes the primary agent call, the chat
 * delivery passes (video persist + player) and — since the
 * lifecycle correction of 2026-12-09 — the same website
 * technical-review/promotion pass a live turn runs: a resumed
 * website build previously finished its work with no review at
 * all, so its version was never promoted and the preview never
 * opened. The recovery path now closes the delivery loop it
 * reopens.
 *
 * Cycle 124: the review alone was not the loop. A resumed run
 * whose review came back incomplete, or whose closing text was
 * truncated, still finished "completed" over a partial site —
 * the review was the only pipeline step the resume driver ran,
 * and it only logged the outcome (battery attempt 12 build 8,
 * run_0ccaccdf). The resumed run now goes through the SAME
 * post-stream delivery pipeline as a live turn
 * (run-delivery-pipeline.ts): closing judgment, repair and
 * finish continuations under the shared budget, delivery
 * failure recording, wrap-up and platform closing notes.
 */

const RESUME_NOTE =
  "[Platform recovery] The previous attempt at the user's last request was interrupted by a platform restart before it could finish. Continue that same request now and deliver its result in this conversation. First check the current state of anything already started — for a video, query the HeyGen render or session status using the identifiers in this conversation; for workspace work, inspect the files — and pick up from there. Do not start a duplicate render and do not repeat steps that already completed.";

const inFlight = new Set<string>();

/** Extract a Langdock history from stored (opaque) conversation messages. */
export function historyFromStoredMessages(
  messages: unknown[],
): Array<{ role: "user" | "assistant"; text: string }> {
  const history: Array<{ role: "user" | "assistant"; text: string }> = [];
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const message = raw as { role?: unknown; content?: unknown };
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (typeof message.content !== "string") continue;
    const text = message.content.trim();
    if (!text) continue;
    history.push({ role: message.role, text: text.slice(0, 8_000) });
  }
  return history.slice(-40);
}

/**
 * Which profile re-drives an interrupted run: its own early trace
 * when the run recorded one (cycle 103+ runs), else the most recent
 * profile traced in the same conversation (pre-103 runs — a
 * conversation's composer profile is the user's standing choice for
 * that thread), else null (not resumable automatically).
 */
export function profileForInterruptedRun(
  records: ChatRunRecord[],
  run: ChatRunRecord,
): OrbaProfileId | null {
  const own = run.trace?.profile;
  if (own && own in PROFILE_DEFINITIONS) return own as OrbaProfileId;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const profile = records[i].trace?.profile;
    if (profile && profile in PROFILE_DEFINITIONS) return profile as OrbaProfileId;
  }
  return null;
}

export function maybeResumeInterruptedRuns(input: {
  tenantId: string;
  userId: string;
  conversationId: string;
}): void {
  const store = getChatRunStore();
  if (!store) return;
  let candidates: ChatRunRecord[];
  try {
    candidates = store.listInterruptedResumable(input.tenantId, input.userId, input.conversationId);
  } catch {
    return;
  }
  if (candidates.length === 0) return;
  const records = store.listForConversation(input.conversationId, input.tenantId, input.userId);
  for (const run of candidates) {
    if (inFlight.has(run.runId)) continue;
    const profile = profileForInterruptedRun(records, run);
    if (!profile) {
      console.info(`[CHAT] run ${run.runId} interrupted but no profile on record; not auto-resumed`);
      continue;
    }
    if (!store.claimResume(run.runId)) continue;
    inFlight.add(run.runId);
    void resumeRun(store, run, profile)
      .catch((error: unknown) => {
        console.info(
          `[CHAT] resume of run ${run.runId} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        inFlight.delete(run.runId);
      });
  }
}

async function resumeRun(store: ChatRunStore, interrupted: ChatRunRecord, profile: OrbaProfileId): Promise<void> {
  const identity = { tenantId: interrupted.tenantId, userId: interrupted.userId };
  const conversation = getConversationStore()?.get(identity, interrupted.conversationId);
  const history = historyFromStoredMessages(conversation?.messages ?? []);
  if (!history.some((entry) => entry.role === "user")) {
    console.info(`[CHAT] run ${interrupted.runId} interrupted but its conversation has no stored user request; not resumed`);
    return;
  }
  const runId = `run_${crypto.randomUUID()}`;
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 25 * 60_000);
  const startedAt = Date.now();
  // Delivery state before the resumed work, for the shared
  // pipeline's post-run technical review (the same before/after
  // comparison a live turn makes in the chat route).
  const baseline = captureRunDeliveryBaseline(identity, interrupted.conversationId);
  store.start({
    runId,
    traceId: interrupted.traceId,
    conversationId: interrupted.conversationId,
    tenantId: identity.tenantId,
    userId: identity.userId,
  });
  store.recordProfile(runId, profile);
  registerRunController(runId, abort);
  console.info(
    `[CHAT] resuming interrupted run ${interrupted.runId} as ${runId} profile=${profile} conversation=${interrupted.conversationId}`,
  );
  try {
    const toolNamesById = new Map<string, string>();
    const toolSuccessById = new Map<string, boolean>();
    const callbacks = {
      onText: (delta: string) => {
        try { store.appendText(runId, delta); } catch {}
      },
      onToolCall: (call: { id: string; name: string }) => {
        toolNamesById.set(call.id, call.name);
      },
      onToolResult: ({ toolCallId, success }: { toolCallId: string; success: boolean }) => {
        toolSuccessById.set(toolCallId, success);
      },
    };
    let { agent, result } = await runLangdockPrimaryChat({
      profile,
      history: [...history, { role: "user", text: RESUME_NOTE }],
      identity,
      conversationId: interrupted.conversationId,
      runId,
      signal: abort.signal,
      ...callbacks,
    });
    // Post-stream delivery pipeline (cycle 124): the resumed run
    // goes through the SAME pipeline a live turn runs — video
    // wrap-up and delivery, the bridge review, the repair and
    // finish continuations under the shared one-continuation
    // budget, the closing judgment (declared-incomplete,
    // plan-ending, truncated), delivery-failure recording and
    // the platform closing notes. Before this cycle the resume
    // driver ran the review alone and finished "completed" over
    // whatever state the run had left. Platform notes journal
    // into the run record; there is no live client to stream to.
    const delivered = await runPostStreamDelivery({
      profile,
      history: [...history, { role: "user", text: RESUME_NOTE }],
      identity,
      conversationId: interrupted.conversationId,
      runId,
      signal: abort.signal,
      agent,
      result,
      baseline,
      callbacks,
      emitNote: (note) => {
        try { store.appendText(runId, note); } catch {}
      },
    });
    agent = delivered.agent;
    result = delivered.result;
    const narration = result.narration ?? "";
    store.recordResult(runId, {
      durationMs: Date.now() - startedAt,
      ...(narration ? { narration } : {}),
      agentLabel: `${PROFILE_DEFINITIONS[profile].label} · ${agent.agentName}`,
    });
    store.recordTrace(runId, {
      profile,
      tools: [...toolNamesById.entries()].map(([id, name]) => ({
        name,
        success: toolSuccessById.get(id) ?? true,
      })),
    });
    store.finish(runId, "completed");
    console.info(`[CHAT] resumed run ${runId} completed (interrupted run ${interrupted.runId})`);
  } catch (error) {
    store.finish(runId, abort.signal.aborted ? "cancelled" : "failed");
    throw error;
  } finally {
    clearTimeout(timeout);
    unregisterRunController(runId);
  }
}

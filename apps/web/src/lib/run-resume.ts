import {
  getChatRunStore,
  registerRunController,
  unregisterRunController,
  type ChatRunRecord,
  type ChatRunStore,
} from "./chat-runs";
import { getConversationStore } from "./conversations";
import { bridgeProjectState, reviewBridgeProjectAfterRun } from "./bridge-project-review";
import { runLangdockPrimaryChat } from "./langdock-primary";
import { retryWrapUpCall } from "./wrap-up-retry";
import { PROFILE_DEFINITIONS, type OrbaProfileId } from "./intelligence/profiles";
import { persistChatMedia } from "./chat-assets";
import { videoUrlsInRunOutput } from "./delegation";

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
  // Delivery state before the resumed work, for the post-run
  // technical review (the same before/after comparison a live turn
  // makes in the chat route).
  const bridgeDbPath = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  const bridgeBefore =
    bridgeDbPath && /^session_[0-9]{13}$/.test(interrupted.conversationId)
      ? bridgeProjectState(bridgeDbPath, identity.tenantId, identity.userId, interrupted.conversationId)
      : null;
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
      onToolCall: (call: { id: string; name: string }) => {
        toolNamesById.set(call.id, call.name);
      },
      onToolResult: ({ toolCallId, success }: { toolCallId: string; success: boolean }) => {
        toolSuccessById.set(toolCallId, success);
      },
    };
    const { agent, result } = await runLangdockPrimaryChat({
      profile,
      history: [...history, { role: "user", text: RESUME_NOTE }],
      identity,
      conversationId: interrupted.conversationId,
      runId,
      signal: abort.signal,
      onText: (delta: string) => {
        try { store.appendText(runId, delta); } catch {}
      },
      ...callbacks,
    });
    // Video runs close with the platform wrap-up, exactly like live
    // turns (cycle 106): the agent's raw closing — which keeps
    // naming the provider, video IDs and raw URLs — becomes the
    // narration record, and the wrap-up written under the
    // presentation instruction becomes the answer.
    let narration = result.narration ?? "";
    let wrapResult: typeof result | undefined;
    if (profile === "video" && (result.toolCalls?.length ?? 0) > 0 && !abort.signal.aborted) {
      try {
        const toolRecord = (result.toolResults ?? [])
          .map((entry) => `[${entry.name}] ${entry.text}`)
          .join("\n")
          .slice(0, 6_000);
        // Cycle 117: same bounded transient retry as the live
        // route's wrap-up — the call is summary-only, and a
        // resumed run has already survived one interruption; a
        // provider 503 must not be what finally silences it.
        const wrap = await retryWrapUpCall(
          () =>
            runLangdockPrimaryChat({
              profile,
              history: [
                ...history,
                ...(result.text ? [{ role: "assistant" as const, text: result.text }] : []),
                {
                  role: "user" as const,
                  text:
                    "The work for this task is now complete. Write a concise final summary based on your tool results. State the render's status plainly. Orba reads the finished video's address from your tool results and attaches the video to this conversation automatically, so do NOT include any video URL, video ID or the rendering provider's name in your summary — describe only the video itself: what it shows, its length and its format. If it is still rendering, check its status again with the get-video actions and wait for it to complete before summarizing; never promise that a player will appear or update later." +
                    (toolRecord ? `\n\nPlatform record — results your tools already returned earlier in this run:\n${toolRecord}` : ""),
                },
              ],
              identity,
              conversationId: interrupted.conversationId,
              runId,
              signal: abort.signal,
              ...callbacks,
            }),
          {
            signal: abort.signal,
            onRetry: (retryError, retryNumber) =>
              console.info(
                `[CHAT] resume ${runId} wrap-up attempt failed transiently (${retryError instanceof Error ? retryError.message : String(retryError)}); retry ${retryNumber}`,
              ),
          },
        );
        wrapResult = wrap.result;
        try { store.appendText(runId, wrap.result.text); } catch {}
        narration = result.text + (wrap.result.narration ?? "");
      } catch (wrapError) {
        console.info(
          `[CHAT] resume ${runId} wrap-up failed: ${wrapError instanceof Error ? wrapError.message : String(wrapError)}`,
        );
      }
    }
    // Video delivery, same rule as live turns (cycle 100-102): a
    // finished render named anywhere in the run's words or tool
    // results is persisted into Orba storage and appended as a
    // player — a bare URL in the text does not count as delivered.
    if (/^session_[0-9]{13}$/.test(interrupted.conversationId)) {
      const outputs = [result, ...(wrapResult ? [wrapResult] : [])];
      const urls = videoUrlsInRunOutput(
        outputs.flatMap((output) => [
          output.text,
          ...(output.toolResults ?? []).map((entry) => entry.text),
        ]),
      ).filter((url) => !outputs.some((output) => output.text.includes(`](${url})`)));
      let storedCount = 0;
      for (const url of urls.slice(0, 2)) {
        const stored = await persistChatMedia({
          identity,
          conversationId: interrupted.conversationId,
          url,
        });
        if (!stored) continue;
        storedCount += 1;
        // Cycle 107: no player/link is appended to the chat text —
        // the preview panel's media view is the delivery surface.
      }
      console.info(`[CHAT] run ${runId} video delivery urls=${urls.length} stored=${storedCount}`);
    }
    // Website technical review + promotion, the same pass a live
    // turn runs after its work (paul, 2026-12-09): the resumed run
    // is the platform's repair continuation for the interrupted
    // request, and this review is what promotes its finished
    // website to the current preview. Without it the recovery
    // delivered the work but never the delivery.
    if (
      bridgeDbPath &&
      /^session_[0-9]{13}$/.test(interrupted.conversationId) &&
      !abort.signal.aborted &&
      (profile === "light" || profile === "pro" || profile === "max")
    ) {
      const stateAfterResume = bridgeProjectState(
        bridgeDbPath,
        identity.tenantId,
        identity.userId,
        interrupted.conversationId,
      );
      const review = await reviewBridgeProjectAfterRun({
        tenantId: identity.tenantId,
        userId: identity.userId,
        conversationId: interrupted.conversationId,
        runId,
        before: bridgeBefore,
        preferredDispatch: stateAfterResume?.publishable ?? null,
        signal: AbortSignal.timeout(120_000),
      });
      if (review.outcome !== "unchanged" && review.outcome !== "skipped")
        console.info(`[CHAT] run ${runId} bridge project review outcome=${review.outcome}`);
    }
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

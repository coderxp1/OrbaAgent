import {
  bridgeProjectState,
  reviewBridgeProjectAfterRun,
  type BridgeProjectState,
} from "./bridge-project-review";
import { persistChatMedia } from "./chat-assets";
import { closingTextEndsAbnormally } from "./closing-text";
import { videoUrlsInRunOutput } from "./delegation";
import {
  detectDeclaredIncompleteness,
  detectLostWriteDeclarations,
  detectPlanEndingClosing,
} from "./delivery-incompleteness";
import { runLangdockPrimaryChat } from "./langdock-primary";
import {
  projectDelivery,
  projectLatestCompletedDispatch,
  recordProjectDeliveryFailure,
  type PublicationRefusalCategory,
} from "./project-worker-artifacts";
import { retryWrapUpCall } from "./wrap-up-retry";

/**
 * The post-stream delivery pipeline for a Langdock-primary chat
 * run (extracted from the chat route in cycle 124).
 *
 * Everything that happens between the primary agent call's return
 * and the caller's finalize lives here, once: the autonomous
 * step-budget continuation, video delivery, the bridge technical
 * review, the deliverable-driven repair continuation and the
 * cycle-121 final completion pass, the declared-incompleteness /
 * plan-ending closing judgment with its finish continuation and
 * honest close, the wrap-up for missing / fragment / truncated
 * closings, and the platform-written closing notes. The chat
 * route and the interrupted-run resume driver (run-resume.ts)
 * both run this pipeline, so a resumed run is judged and repaired
 * by exactly the machinery a live turn gets — before cycle 124
 * the resume driver ran the bridge review alone, logged its
 * outcome, and finished "completed" over whatever state the run
 * had left (battery attempt 12 build 8, run_0ccaccdf: review
 * outcome=incomplete, a mid-word truncated closing, no
 * continuation, no failure record, no note).
 *
 * Caller-specific presentation stays with the caller through the
 * optional hooks: the live route streams SSE and appends durable
 * image markdown (`presentPrimaryImages`, `ingestResultImages`,
 * `emitNote`); the resume driver journals (`emitNote`) and, with
 * persistence opted in, retains generated images durably through
 * the same hooks (WS19 FU-1).
 */

export type PrimaryRunAgent = Awaited<ReturnType<typeof runLangdockPrimaryChat>>["agent"];
export type PrimaryRunResult = Awaited<ReturnType<typeof runLangdockPrimaryChat>>["result"];

export interface RunDeliveryBaseline {
  bridgeBefore: BridgeProjectState | null;
  previewBefore: string | null;
  latestCompletedDispatch: string | null;
}

/**
 * The delivery state captured BEFORE a run's primary call: the
 * post-run review and every continuation gate compare against
 * these, so both callers capture them the same way, before the
 * agent starts work.
 */
export function captureRunDeliveryBaseline(
  identity: { tenantId: string; userId: string },
  conversationId: string,
): RunDeliveryBaseline {
  const bridgeDbPath = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  const eligible = !!bridgeDbPath && /^session_[0-9]{13}$/.test(conversationId);
  if (!eligible || !bridgeDbPath)
    return { bridgeBefore: null, previewBefore: null, latestCompletedDispatch: null };
  const bridgeBefore = bridgeProjectState(
    bridgeDbPath,
    identity.tenantId,
    identity.userId,
    conversationId,
  );
  // Cycle 121: the promoted preview before the run. The
  // final-completion-pass gate compares it against the
  // post-repair delivery to tell "this run published nothing the
  // user can see" apart from a version merely being recorded —
  // an incomplete review still records its artifact, so the
  // version list alone cannot make the call.
  const previewBefore =
    projectDelivery(bridgeDbPath, identity.tenantId, identity.userId, conversationId)
      ?.currentPreview ?? null;
  // Cycle 116: the newest VERIFIED dispatch before the run. The
  // publishable pointer keys on the newest dispatch row of any
  // state, so a run whose last commands never completed holds it
  // at null on both sides of the run — the pointer comparison
  // then reads "nothing changed" for a run that in fact left
  // finished, unpublished work behind. The verified-dispatch
  // comparison is the run-scoped signal that sees that work.
  let latestCompletedDispatch: string | null = null;
  try {
    latestCompletedDispatch =
      projectLatestCompletedDispatch(bridgeDbPath, identity.tenantId, identity.userId, conversationId)
        ?.dispatch ?? null;
  } catch {
    latestCompletedDispatch = null;
  }
  return { bridgeBefore, previewBefore, latestCompletedDispatch };
}

export interface RunDeliveryCallbacks {
  onText?: (delta: string) => void;
  onToolCall?: (call: { id: string; name: string; arguments: Record<string, unknown> }) => void;
  onToolResult?: (result: { toolCallId: string; success: boolean }) => void;
  onReasoning?: () => void;
  onImage?: (image: { url: string; name?: string; mimeType?: string }) => void;
}

export async function runPostStreamDelivery(args: {
  profile: string;
  history: Array<{ role: "user" | "assistant"; text: string }>;
  identity: { tenantId: string; userId: string };
  conversationId: string;
  runId: string;
  signal: AbortSignal;
  agent: PrimaryRunAgent;
  result: PrimaryRunResult;
  baseline: RunDeliveryBaseline;
  callbacks: RunDeliveryCallbacks;
  /** Platform-written closing notes (journal append in both
   *  callers; the live route also streams them to the client). */
  emitNote?: (note: string) => void;
  /** Caller image presentation after the primary work:
   *  the live route appends durable markdown + runs the
   *  workspace ingest backstop; the resume driver runs
   *  durable image retention (WS19 FU-1). */
  presentPrimaryImages?: (result: PrimaryRunResult) => Promise<void>;
  /** Caller per-image handling for images a continuation
   *  merge added to the run's result (live route: retention
   *  + workspace ingest; resume driver: retention only). */
  ingestResultImages?: (result: PrimaryRunResult) => Promise<void>;
}): Promise<{ agent: PrimaryRunAgent; result: PrimaryRunResult }> {
  const { profile, history, identity, runId, signal, baseline, callbacks } = args;
  const routeProfile = profile;
  const agentRunId = runId;
  const bridgeConversationId = args.conversationId;
  const runAbort = { signal };
  const primaryCallbacks = callbacks;
  const emitNote = args.emitNote;
  const presentPrimaryImages = args.presentPrimaryImages;
  const ingestResultImages = args.ingestResultImages;
  const bridgeDbPath = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  const bridgeBefore = baseline.bridgeBefore;
  const previewBefore = baseline.previewBefore;
  const bridgeBeforeLatestCompleted = baseline.latestCompletedDispatch;
  let agent = args.agent;
  let result = args.result;
  const latestCompletedDispatchOf = (): string | null => {
    if (!bridgeDbPath || !/^session_[0-9]{13}$/.test(bridgeConversationId))
      return null;
    try {
      return (
        projectLatestCompletedDispatch(
          bridgeDbPath,
          identity.tenantId,
          identity.userId,
          bridgeConversationId,
        )?.dispatch ?? null
      );
    } catch {
      return null;
    }
  };
  // The closing segment of a call: the text after its
  // last tool step. runText only sets narration when such
  // a segment exists; a worked call without one closed
  // with NOTHING (its whole text is working narration).
  // Tracked explicitly through every merge below — the
  // narration-prefix arithmetic does not survive merges
  // (benchmark run 3: the repair merge made the segment
  // compute as the repair call's entire narration blob,
  // so the wrap-up never fired and the turn ended on
  // fragments). The finalize step re-derives the merged
  // narration from this segment, keeping the client's
  // answer split identical to the server's judgment.
  const segmentOf = (callResult: typeof result): string =>
    callResult.narration !== undefined
      ? callResult.text.slice(callResult.narration.length)
      : (callResult.toolCalls?.length ?? 0) > 0
        ? ""
        : callResult.text;
  // For the platform-requested completion calls (repair,
  // wrap-up) the call's whole text is meant to close the
  // turn. Its segment can still compute empty when the
  // call's text all landed before its last verification
  // step — benchmark run 7's wrap-up wrote a full report
  // that segmentOf read as narration, so the last-resort
  // sentence fired after it ("...but did not leave a
  // written summary" appended to a complete summary).
  // Fall back to the whole text in that case.
  const closingSegmentOf = (callResult: typeof result): string => {
    const segment = segmentOf(callResult);
    return segment.trim() ? segment : callResult.text;
  };
  // Follow-up calls (continuation, repair, wrap-up) are
  // new API calls whose history is rebuilt from message
  // text; Langdock-side tool outputs do not travel with
  // it. Carry the results the agent's tools already
  // returned as an explicit platform record, so the
  // agent continues from facts instead of disbelieving
  // its own completed work (2026-12-09: a successful
  // Orba Image delegation was retracted in the
  // continuation because the delegate_task result was
  // no longer in context).
  const toolResultsContext = (callResult: typeof result): string => {
    const results = callResult.toolResults ?? [];
    if (!results.length) return "";
    const lines = results.slice(-12).map(
      (entry) => `- ${entry.name} (${entry.success ? "succeeded" : "failed"}): ${entry.text.replace(/\s+/g, " ").slice(0, 900)}`,
    );
    return `\n\nPlatform record — results your tools already returned earlier in this run. These stand as facts: do not re-derive them, do not disbelieve them, and do not claim the tools are unavailable — you have already used them in this run. Verify workspace state only through the Orba project tools (project_list_files, project_read_file, project_run_command), never through a local shell, which is a different environment.\n${lines.join("\n")}`;
  };
  let finalAnswerSegment = segmentOf(result);
  // Autonomous continuation (paul, 2026-12-08): when the
  // agent's step budget ends mid-task (finishReason
  // "tool-calls"), resume it once in the same turn so the
  // assignment finishes with a summary instead of dying
  // silently — the trio's reference refinement stopped
  // half-done this way. Work profiles only, one
  // continuation, and the combined record (text, steps,
  // images) stays a single assistant turn.
  if (
    (result.finishReason === "tool-calls" || result.finishReason === undefined) &&
    (result.toolCalls?.length ?? 0) > 0 &&
    !runAbort.signal.aborted &&
    (routeProfile === "light" || routeProfile === "pro" || routeProfile === "max")
  ) {
    console.info(`[CHAT] run ${agentRunId} continuing after ${result.finishReason === undefined ? "the stream ended without a finish marker mid-task" : "step budget ended mid-task"}`);
    try {
      const second = await runLangdockPrimaryChat({
        profile: routeProfile,
        history: [
          ...history,
          { role: "assistant", text: result.text },
          {
            role: "user",
            text: "Continue the task from exactly where you stopped. Do not restart work that is already done; inspect the current state first if you are unsure. Finish all remaining work, verify it with the tools, and end with a concise summary of everything you did." + toolResultsContext(result),
          },
        ],
        identity: { tenantId: identity.tenantId, userId: identity.userId },
        conversationId: bridgeConversationId,
        runId: agentRunId,
        signal: runAbort.signal,
        ...primaryCallbacks,
      });
      const first = result;
      result = {
        ...second.result,
        text: first.text + second.result.text,
        narration: second.result.narration
          ? first.text + second.result.narration
          : first.text,
        images: [...(first.images ?? []), ...(second.result.images ?? [])],
        toolCalls: [...(first.toolCalls ?? []), ...(second.result.toolCalls ?? [])],
        toolResults: [...(first.toolResults ?? []), ...(second.result.toolResults ?? [])],
        skippedStreamLines:
          (first.skippedStreamLines ?? 0) + (second.result.skippedStreamLines ?? 0) || undefined,
      };
      agent = second.agent;
      finalAnswerSegment = segmentOf(second.result);
    } catch (continuationError) {
      console.info(
        `[CHAT] run ${agentRunId} continuation failed: ${continuationError instanceof Error ? continuationError.message : String(continuationError)}`,
      );
    }
  }
  // The agent run's own end state, captured BEFORE the
  // ingest backstop's dispatches can become the newest
  // ones: the technical review snapshots the agent's last
  // dispatch, and the repair loop below compares against
  // the pre-run state. (The wrap-up that used to sit here
  // now runs after the review/repair loop, so it judges
  // the FINAL merged result.)
  const stateAfterRun =
    bridgeDbPath && /^session_[0-9]{13}$/.test(bridgeConversationId)
      ? bridgeProjectState(bridgeDbPath, identity.tenantId, identity.userId, bridgeConversationId)
      : null;
  // Caller-specific image presentation: the live route
  // appends the durable markdown and runs the workspace
  // ingest backstop here; the resume driver has no client
  // surface for that, so its hook carries durable image
  // retention only (WS19 FU-1).
  if (presentPrimaryImages) await presentPrimaryImages(result);
  // Direct video delivery (paul, 2026-12-09): a
  // finished HeyGen render must land IN the
  // conversation as a playable player. The first
  // direct Orba Video test ended with "the player
  // above will update automatically" and no video
  // ever appeared, because the agent finished before
  // the render did and nothing on the primary path
  // delivered it. The agent now polls to completion;
  // here the platform scans a call's own words and
  // tool results for finished-video URLs and persists
  // each into durable chat storage. Since cycle 107
  // (paul, 2026-12-09) NOTHING is appended to the chat
  // text: no player, no link. The preview panel's media
  // view is the only place a delivered video is shown —
  // it lists the conversation's stored media and opens
  // on the new delivery by itself. The helper runs for
  // the primary call and again for the wrap-up call:
  // the recovery run of 2026-12-09 showed the agent
  // can end its first call with tool results but no
  // closing text at all, so the URL may only surface
  // in the wrap-up.
  const deliverVideosFromRun = async (callResult: typeof result) => {
    if (!/^session_[0-9]{13}$/.test(bridgeConversationId)) return;
    const videoUrls = videoUrlsInRunOutput([
      callResult.text,
      ...(callResult.toolResults ?? []).map((entry) => entry.text),
    ]).filter((url) => !callResult.text.includes(`](${url})`));
    let storedCount = 0;
    for (const url of videoUrls.slice(0, 2)) {
      const stored = await persistChatMedia({
        identity: { tenantId: identity.tenantId, userId: identity.userId },
        conversationId: bridgeConversationId,
        url,
      });
      if (!stored) continue;
      storedCount += 1;
    }
    console.info(
      `[CHAT] run ${agentRunId} video delivery urls=${videoUrls.length} stored=${storedCount}`,
    );
  };
  await deliverVideosFromRun(result);
  // Technical review of agent-built website versions
  // (paul, 2026-12-08): if this run produced a new
  // version, run the server-side deliverable check and
  // record the verdict, so a passing version is promoted
  // to the current preview (and the panel may auto-open)
  // while a failing one stays closed with the failure on
  // its record. Review failures never fail the answer.
  let reviewOutcome: string | null = null;
  let reviewProblems: string[] = [];
  // Cycle 125: the review's full, untruncated error message.
  // The outcome token is capped at 160 characters for the log
  // line; the prompt builders below (repair, final completion
  // pass) receive the refusal whole through this, alongside the
  // structural problems list.
  let reviewReason: string | null = null;
  // Cycle 126: the publication refusal's recoverability
  // category, carried structurally from the review. A class S
  // (security) refusal is non-recoverable for the autonomous
  // recovery machinery — no repair continuation, no completion
  // pass, no finish continuation — because the boundary that
  // produced it must stay enforced; the run closes honestly
  // with the refusal recorded instead. Class T refusals keep
  // the cycle-125 behavior.
  let reviewRefusalCategory: PublicationRefusalCategory | null = null;
  // The honest-close record shared by the cycle-112 finish
  // judgment further down and the unchanged-unattested close
  // below: whichever machinery establishes that this run's
  // requested change did not complete writes the reason here,
  // and the closing note at the end of the pipeline speaks it.
  let incompleteDeliveryReason: string | null = null;
  // Whether this run's calls attempted to change the project —
  // the mutation-capable project tools, as opposed to reads and
  // questions answered from the workspace. The review's
  // unchanged-unattested verdict (the run dispatched work and
  // the deliverable came back byte-identical to the reviewed
  // version) engages the repair / honest-close machinery only
  // for such a run: a plain chat turn that dispatched nothing,
  // or only looked, has no change to attest and stays
  // record-free. Read at gate time, so continuation merges
  // count toward the run's attempts.
  const runAttemptedProjectChange = (): boolean =>
    (result.toolCalls ?? []).some(
      (call) =>
        call.name === "project_run_command" || call.name === "project_patch_file",
    );
  // Whether this run promoted a version the user can see (the
  // current preview moved across the run) — the cycle-121/129
  // signal that separates "this run delivered, later passes
  // merely verified" from "this run delivered nothing".
  const promotedThisRun = (): boolean => {
    if (!bridgeDbPath) return false;
    try {
      const deliveryNow = projectDelivery(
        bridgeDbPath,
        identity.tenantId,
        identity.userId,
        bridgeConversationId,
      );
      return (
        !!deliveryNow &&
        deliveryNow.currentPreview !== null &&
        deliveryNow.currentPreview !== previewBefore
      );
    } catch {
      return false;
    }
  };
  if (
    bridgeDbPath &&
    /^session_[0-9]{13}$/.test(bridgeConversationId) &&
    !runAbort.signal.aborted
  ) {
    const review = await reviewBridgeProjectAfterRun({
      tenantId: identity.tenantId,
      userId: identity.userId,
      conversationId: bridgeConversationId,
      runId: agentRunId,
      before: bridgeBefore,
      preferredDispatch: stateAfterRun?.publishable ?? null,
      signal: AbortSignal.timeout(150_000),
    });
    reviewOutcome = review.outcome;
    reviewProblems = review.problems;
    reviewReason = review.reason ?? null;
    reviewRefusalCategory = review.refusalCategory ?? null;
    if (reviewOutcome !== "unchanged" && reviewOutcome !== "skipped")
      console.info(
        `[CHAT] run ${agentRunId} bridge project review outcome=${reviewOutcome}`,
      );
    if (reviewRefusalCategory === "S")
      console.info(
        `[CHAT] run ${agentRunId} publication refused on security grounds (class ${review.refusalClass ?? "unknown"}); autonomous recovery suppressed — the boundary stays enforced and the run closes with the refusal recorded`,
      );
  }
  // Cycle 116: delivery engagement — did THIS run leave
  // work in the delivery pipeline? The original test
  // compares the delivery pointers across the run, but
  // the publishable pointer keys on the newest dispatch
  // row of any state: a run whose final commands failed
  // or lost their results holds it at null on BOTH
  // sides, and no version exists on either side either,
  // so the comparison reads "nothing changed" for the
  // exact runs that most need the repair pass below
  // (battery attempt 4 build 2, 2026-12-10: the agent
  // stopped mid-build, the review could not snapshot
  // anything, and neither the repair loop nor the
  // cycle-112 continuation engaged; the same blindness
  // kept the repair loop out of the cycle-113 incident).
  // The second test is run-scoped and verified-only:
  // the newest completed dispatch moved during this run
  // and its work has no version. A run that produced no
  // dispatches (plain chat over a project with older
  // stranded work) moves nothing and never engages.
  let deliveryEngaged =
    stateAfterRun !== null &&
    (stateAfterRun.newestVersionId !== (bridgeBefore?.newestVersionId ?? null) ||
      stateAfterRun.publishable !== (bridgeBefore?.publishable ?? null));
  if (!deliveryEngaged && stateAfterRun !== null && bridgeDbPath) {
    try {
      const latestCompleted = latestCompletedDispatchOf();
      if (
        latestCompleted !== null &&
        latestCompleted !== bridgeBeforeLatestCompleted
      ) {
        const deliveryNow = projectDelivery(
          bridgeDbPath,
          identity.tenantId,
          identity.userId,
          bridgeConversationId,
        );
        if (
          deliveryNow &&
          !deliveryNow.versions.some(
            (version) => version.dispatch === latestCompleted,
          )
        )
          deliveryEngaged = true;
      }
    } catch { /* engagement is a gate, never a failure source */ }
  }
  // Cycle 116: ONE delivery continuation budget per
  // run, shared by the repair loop below and the
  // cycle-112 finish continuation. The repair loop runs
  // first because it is driven by the platform's own
  // verdict (the gate's problems, the capture error);
  // the finish continuation is for the narrower case
  // where the check passed but the agent's own summary
  // declares the work unfinished. The cycle-112 honest
  // close (record + platform note) is NOT part of the
  // budget: it costs no agent call, and a run must
  // never close as an unqualified success behind a
  // declaring summary just because the budget is spent.
  let deliveryContinuationUsed = false;
  let repairContinuationUsed = false;
  let finishContinuationUsed = false;
  // Cycle 125: the closing segment the run itself ended with,
  // captured BEFORE the repair continuation below overwrites
  // finalAnswerSegment with the repair call's own closing.
  // Closing judgment after a repair ALSO judges this segment
  // (see the declaredIncomplete computation further down): a
  // plan or declaration the original run ended on and the
  // repair's closing silently dropped must still reach the
  // honest-close record (battery attempt 13 build 7: the run
  // ended on "Now assembling the site and removing the parts/
  // scratch folder.", the repair replaced the segment, and the
  // plan was never judged at all).
  const segmentBeforeRepair = finalAnswerSegment;
  // Deliverable-driven repair (paul, 2026-12-08:
  // build-inspect-refine): when the agent ended its turn
  // but the delivery check did not pass — an incomplete
  // gate verdict, or no snapshot of its work at all —
  // the platform sends it back ONCE with the verdict and
  // has the result re-checked, instead of leaving a
  // half-built site behind a narration fragment. (The
  // 2026-12-09 benchmark run stopped mid-build with
  // finishReason "stop" and an unfinished index.html;
  // nothing in the turn ever asked it to finish.)
  if (
    bridgeDbPath &&
    /^session_[0-9]{13}$/.test(bridgeConversationId) &&
    !runAbort.signal.aborted &&
    reviewOutcome !== null &&
    reviewOutcome !== "reviewed" &&
    reviewOutcome !== "already-reviewed" &&
    reviewOutcome !== "unchanged" &&
    reviewOutcome !== "skipped" &&
    reviewOutcome !== "not-a-website" &&
    reviewOutcome !== "unavailable" &&
    // Cycle 126: a class S (security) refusal is not a defect
    // to repair through — the corrective machinery must not
    // engage against it at all. The agent is not asked to work
    // around the boundary; the run closes honestly below with
    // the refusal on the project's record.
    reviewRefusalCategory !== "S" &&
    // The unchanged-unattested verdict engages the repair only
    // when the run actually attempted a change: a turn that
    // dispatched no mutation-capable project tool made no
    // promise the deliverable could break, and sending it back
    // to "finish the website" would manufacture work the user
    // never asked for.
    (reviewOutcome !== "unchanged-unattested" || runAttemptedProjectChange()) &&
    stateAfterRun !== null &&
    deliveryEngaged &&
    (routeProfile === "light" || routeProfile === "pro" || routeProfile === "max")
  ) {
    deliveryContinuationUsed = true;
    repairContinuationUsed = true;
    console.info(
      `[CHAT] run ${agentRunId} delivery check did not pass (${reviewOutcome}); asking the agent to finish and verify`,
    );
    try {
      const repair = await runLangdockPrimaryChat({
        profile: routeProfile,
        history: [
          ...history,
          ...(result.text ? [{ role: "assistant" as const, text: result.text }] : []),
          {
            role: "user",
            text: `The delivery check for the website you are building did not pass yet (outcome: ${reviewOutcome}).${reviewProblems.length ? ` Problems found: ${reviewProblems.slice(0, 5).join("; ")}.` : ""}${reviewOutcome === "unchanged-unattested" ? " The check compared the delivered site — the entry page and everything it references — against the published version and found it unchanged: the commands you ran did not change the delivered site. A change that lands only in files the delivered site does not reference never reaches the preview. Apply the requested change to the served entry page and the files it references, so the delivered site itself changes." : ""}${reviewOutcome.includes("too large") ? " The failure is a snapshot size failure: the workspace snapshot exceeds the platform's size budget. Remove scratch material that is not part of the site — the qa/ folder's screenshots and test scripts, and any unreferenced original-resolution images (keep the web-sized files the page actually references) — so the finished site fits the budget, then verify again." : ""}${reviewOutcome.startsWith("error:Project publication refused") ? ` The workspace WAS captured and checked — publication was refused at the publication gate for the reasons listed above (${reviewReason ?? reviewOutcome.slice("error:".length)}). Nothing is wrong with the capture; the fix is to make the snapshot publishable: resolve every reference named above so it points at a real file in the project, and make sure the assembled entry page (index.html) exists in the snapshot — work that exists only as unassembled fragments in the workspace does not publish.` : reviewOutcome.startsWith("error:") ? ` The check could not capture the workspace at all (${reviewOutcome.slice("error:".length)}), so nothing from this run could be published. When the site is finished, make your last tool call a simple command that succeeds (exit code 0 — for example, listing the finished site's files): the platform can only publish the workspace state that a successful final command leaves behind.` : ""} Inspect the current state of the workspace, finish everything that is incomplete — missing files, unfinished sections, unresolved references, scripts that do not parse — and verify with the tools that every local reference in the page resolves to a real file and every script parses. Then end with a concise summary of the finished site.` + toolResultsContext(result),
          },
        ],
        identity: { tenantId: identity.tenantId, userId: identity.userId },
        conversationId: bridgeConversationId,
        runId: agentRunId,
        signal: runAbort.signal,
        ...primaryCallbacks,
      });
      const first = result;
      result = {
        ...repair.result,
        text: first.text + repair.result.text,
        narration: repair.result.narration
          ? first.text + repair.result.narration
          : first.text,
        images: [...(first.images ?? []), ...(repair.result.images ?? [])],
        toolCalls: [...(first.toolCalls ?? []), ...(repair.result.toolCalls ?? [])],
        toolResults: [...(first.toolResults ?? []), ...(repair.result.toolResults ?? [])],
        skippedStreamLines:
          (first.skippedStreamLines ?? 0) + (repair.result.skippedStreamLines ?? 0) || undefined,
      };
      agent = repair.agent;
      finalAnswerSegment = closingSegmentOf(repair.result);
      if (ingestResultImages) await ingestResultImages(result);
      const stateAfterRepair = bridgeProjectState(
        bridgeDbPath,
        identity.tenantId,
        identity.userId,
        bridgeConversationId,
      );
      const reviewAfterRepair = await reviewBridgeProjectAfterRun({
        tenantId: identity.tenantId,
        userId: identity.userId,
        conversationId: bridgeConversationId,
        runId: agentRunId,
        before: stateAfterRun,
        preferredDispatch: stateAfterRepair?.publishable ?? null,
        signal: AbortSignal.timeout(150_000),
      });
      reviewOutcome = reviewAfterRepair.outcome;
      reviewProblems = reviewAfterRepair.problems;
      reviewReason = reviewAfterRepair.reason ?? null;
      reviewRefusalCategory = reviewAfterRepair.refusalCategory ?? null;
      console.info(
        `[CHAT] run ${agentRunId} bridge project review after repair outcome=${reviewOutcome}`,
      );
      // Cycle 121: fundamental incompleteness — the
      // repair pass ran, the re-check STILL finds the
      // captured site incomplete, and this run has
      // published no version at all: there is no
      // deliverable, only groundwork. (Battery
      // attempt 9 build 2, run_f9c53ef1: the first
      // pass laid groundwork — images, font,
      // stylesheet, script — and the repair pass
      // wrote five page fragments into src/ but
      // never assembled them into the served page;
      // both checks found the entry page a stub, and
      // the run ended with nothing publishable while
      // the very next user message completed the
      // same site from the same workspace.) One
      // final completion pass is granted for exactly
      // this case — the gate is the conjunction, so
      // a run that published a version, or whose
      // failure is a capture error rather than a
      // concrete incompleteness verdict, never pays
      // for it — and its prompt is assembly-first:
      // it names the served page as the only thing
      // the check counts and binds the agent to the
      // original request's full deliverable list.
      //
      // Cycle 125: the pass also engages on a
      // publication-REFUSAL outcome after the repair.
      // A refusal is the more fundamental incompleteness
      // (nothing was published at all), yet it never
      // produces the "incomplete" verdict — that verdict
      // requires a published artifact — so the refusal
      // shape cycle 121 was written for (unassembled
      // fragments) was unreachable whenever the fragments
      // tripped the publication gate first (battery
      // attempt 13 build 7: parts/ fragments, no entry
      // page, refusal at both reviews, no pass). Matching
      // on the refusal prefix rather than every "error:"
      // keeps genuine capture/transport errors (worker
      // unreachable, snapshot unavailable) out of an
      // assembly prompt that cannot help them; the
      // nothing-promoted precondition below is unchanged
      // and still separates "no deliverable" from
      // "deliverable exists but imperfect".
      const deliveryAfterRepair = projectDelivery(
        bridgeDbPath,
        identity.tenantId,
        identity.userId,
        bridgeConversationId,
      );
      if (
        (reviewOutcome === "incomplete" ||
          reviewOutcome.startsWith("error:Project publication refused")) &&
        // Cycle 126: a refusal that turned class S at the
        // re-review (the repair itself introduced a sensitive
        // reference) stops the recovery here too — no
        // completion pass against a security boundary.
        reviewRefusalCategory !== "S" &&
        stateAfterRepair !== null &&
        (deliveryAfterRepair?.currentPreview ?? null) === previewBefore &&
        !runAbort.signal.aborted
      ) {
        console.info(
          `[CHAT] run ${agentRunId} delivery still ${reviewOutcome === "incomplete" ? "incomplete" : "refused"} after the repair pass with nothing from this run published; asking the agent to assemble the complete site (final completion pass)`,
        );
        const originalRequest =
          [...history].reverse().find((entry) => entry.role === "user")?.text ?? "";
        const completion = await runLangdockPrimaryChat({
          profile: routeProfile,
          history: [
            ...history,
            ...(result.text ? [{ role: "assistant" as const, text: result.text }] : []),
            {
              role: "user",
              text:
                `The delivery check for the website you are building still did not pass after a repair pass (outcome: ${reviewOutcome === "incomplete" ? "incomplete" : (reviewReason ?? reviewOutcome)}), and nothing from this run has been published — the preview shows no finished site from this work.${reviewProblems.length ? ` Problems found: ${reviewProblems.slice(0, 5).join("; ")}.` : ""} This is the final completion pass. The delivery check reviews the page the preview serves — the site's entry page and everything it references — and work that exists only as unassembled fragments in the workspace does not count as delivered. Assemble the complete site FIRST: combine the fragments already in the workspace into the served pages, and write any part of the original request that is still missing directly into those pages. The original request was: "${originalRequest.slice(0, 2000)}" — every section and page it asks for must exist in the assembled site. Only after the complete site is assembled, verify with the tools that every local reference in the pages resolves to a real file and every script parses, make your last tool call a simple command that succeeds (exit code 0), and end with a concise summary of the finished site.` +
                toolResultsContext(result),
            },
          ],
          identity: { tenantId: identity.tenantId, userId: identity.userId },
          conversationId: bridgeConversationId,
          runId: agentRunId,
          signal: runAbort.signal,
          ...primaryCallbacks,
        });
        const beforeCompletion = result;
        result = {
          ...completion.result,
          text: beforeCompletion.text + completion.result.text,
          narration: completion.result.narration
            ? beforeCompletion.text + completion.result.narration
            : beforeCompletion.text,
          images: [...(beforeCompletion.images ?? []), ...(completion.result.images ?? [])],
          toolCalls: [...(beforeCompletion.toolCalls ?? []), ...(completion.result.toolCalls ?? [])],
          toolResults: [...(beforeCompletion.toolResults ?? []), ...(completion.result.toolResults ?? [])],
          skippedStreamLines:
            (beforeCompletion.skippedStreamLines ?? 0) + (completion.result.skippedStreamLines ?? 0) || undefined,
        };
        agent = completion.agent;
        finalAnswerSegment = closingSegmentOf(completion.result);
        if (ingestResultImages) await ingestResultImages(result);
        const stateAfterCompletion = bridgeProjectState(
          bridgeDbPath,
          identity.tenantId,
          identity.userId,
          bridgeConversationId,
        );
        const reviewAfterCompletion = await reviewBridgeProjectAfterRun({
          tenantId: identity.tenantId,
          userId: identity.userId,
          conversationId: bridgeConversationId,
          runId: agentRunId,
          before: stateAfterRepair,
          preferredDispatch: stateAfterCompletion?.publishable ?? null,
          signal: AbortSignal.timeout(150_000),
        });
        reviewOutcome = reviewAfterCompletion.outcome;
        reviewProblems = reviewAfterCompletion.problems;
        reviewReason = reviewAfterCompletion.reason ?? null;
        reviewRefusalCategory = reviewAfterCompletion.refusalCategory ?? null;
        console.info(
          `[CHAT] run ${agentRunId} bridge project review after final completion pass outcome=${reviewOutcome}`,
        );
      }
    } catch (repairError) {
      console.info(
        `[CHAT] run ${agentRunId} repair continuation failed: ${repairError instanceof Error ? repairError.message : String(repairError)}`,
      );
    }
  }
  // Cycle 112: the delivery check can PASS while the
  // agent's own closing summary declares the requested
  // work unfinished — battery restart build 2
  // (2026-12-09): the project keeps a src/ → site/
  // structure, the agent edited the source and the
  // served assets but never regenerated the served
  // page, so the requested section never reached the
  // preview. A new version was promoted anyway (the
  // pipeline had faithfully delivered the workspace)
  // and the run closed as a success behind a summary
  // that said the section "isn't in the preview yet"
  // and listed the steps still needed to finish. When
  // the closing summary declares incompleteness AND
  // this run actually went through the delivery review
  // (a real review outcome over work this run changed),
  // send the agent back ONCE through the same
  // continuation shape as the repair loop, quoting its
  // own declared remaining steps, and re-check. If it
  // still declares the work unfinished — or the
  // re-check does not pass — the close gets the
  // cycle-111 treatment: a recorded delivery failure
  // and the platform-written note below, so the
  // agent's partial-success framing is never the last
  // word. The detector is conservative by design (see
  // delivery-incompleteness.ts): advisory caveats about
  // sample content never fire it. (The variable itself is
  // declared with the review-outcome state above: the
  // unchanged-unattested honest close sits between the
  // repair loop and this judgment and writes it too.)
  // Cycle 129: the closing segment the wrap-up call produced,
  // captured when the wrap-up merge lands (null when no
  // wrap-up ran or it failed). The declared-incompleteness
  // judgment above runs BEFORE the wrap-up exists — on the
  // segment the run itself left — so a wrap-up that declares
  // the published work unfinished was never judged by it
  // (battery attempt 14 build 1). The block after the
  // wrap-up judges this segment; `publishedIncompleteReason`
  // is its honest-close record, worded for the case the
  // cycle-112 record does not cover: the version WAS
  // published and the preview shows it, unfinished.
  let wrapUpClosingSegment: string | null = null;
  let publishedIncompleteReason: string | null = null;
  // Cycle 120: a closing that ends on the agent's own
  // future plan ("Next I'll check that the fonts are
  // wired in, then render the page at three widths…")
  // declares outstanding work of the same kind — the
  // announced steps never ran — so it takes the SAME
  // finish continuation below, which sends the agent
  // back to do them (paul's directive: a plan-ending
  // is never resolved by requesting a nicer summary;
  // it is deliberately NOT routed to the wrap-up
  // block further down). The sentence-scanning
  // detector keeps precedence; the plan-ending
  // detector judges only the final sentence, and both
  // share this gate, the one-continuation budget and
  // the honest close.
  const declaredIncomplete =
    detectDeclaredIncompleteness(finalAnswerSegment) ??
    detectPlanEndingClosing(finalAnswerSegment) ??
    // Cycle 125: when the repair continuation ran, the
    // segment judged above is the REPAIR call's closing —
    // the original run's closing was overwritten before it
    // could ever be judged (pipeline line: the repair merge
    // reassigns finalAnswerSegment). Judge the pre-repair
    // segment too: a plan or declaration the original run
    // ended on is this run's own statement about its work,
    // and the honest-close record below must be able to
    // name it even when the repair's closing is clean.
    // With the shared budget spent and the delivery not
    // passed, a detection here feeds only the honest close
    // — the finish continuation's budget gate below is
    // deliberately unchanged.
    (repairContinuationUsed
      ? (detectDeclaredIncompleteness(segmentBeforeRepair) ??
        detectPlanEndingClosing(segmentBeforeRepair))
      : null) ??
    // Cycle 131: a lost-write admission in the run's WORKING
    // NARRATION. Every judgment above reads a closing segment;
    // the Costa Azul re-proof's agent stated mid-run that its
    // stylesheet patches were lost and one write had clobbered
    // the others, then produced a closing that never mentioned
    // it — while the delivered stylesheet proved the loss real
    // (zero @media rules where the run believed it had written
    // five). Narration before the closing segment is everything
    // the merged text carries ahead of finalAnswerSegment; only
    // the lost-write family is judged there (see
    // detectLostWriteDeclarations for why this one family is
    // narration-safe), and it takes the same finish
    // continuation and honest close as a closing declaration:
    // the agent is sent back to verify the content it reported
    // lost is in the served files and restore it where not.
    detectLostWriteDeclarations(
      finalAnswerSegment && result.text.endsWith(finalAnswerSegment)
        ? result.text.slice(0, result.text.length - finalAnswerSegment.length)
        : "",
    );
  if (
    bridgeDbPath &&
    /^session_[0-9]{13}$/.test(bridgeConversationId) &&
    !runAbort.signal.aborted &&
    reviewOutcome !== null &&
    reviewOutcome !== "skipped" &&
    reviewOutcome !== "unchanged" &&
    reviewOutcome !== "not-a-website" &&
    reviewOutcome !== "unavailable" &&
    // Cycle 126: same security boundary as the repair gate —
    // a class S refusal never earns a finish continuation.
    reviewRefusalCategory !== "S" &&
    declaredIncomplete &&
    stateAfterRun !== null &&
    deliveryEngaged &&
    (!deliveryContinuationUsed ||
      // Cycle 121: the repair pass spent the shared
      // budget FIXING the delivery, and the delivery
      // now passes — a closing that still declares
      // (or plans) outstanding work is a different
      // defect from the one the repair addressed, so
      // the finish continuation may still run, once.
      // (Battery attempt 9 build 2, Part B,
      // run_9661474b: repair → reviewed and
      // published, but the closing ended on an
      // announced verification step that never ran,
      // and the run closed with no summary at all.)
      // When the delivery has NOT passed, the budget
      // stands and the cycle-116 honest close below
      // owns the ending.
      (repairContinuationUsed &&
        (reviewOutcome === "reviewed" || reviewOutcome === "already-reviewed"))) &&
    (routeProfile === "light" || routeProfile === "pro" || routeProfile === "max")
  ) {
    deliveryContinuationUsed = true;
    finishContinuationUsed = true;
    console.info(
      `[CHAT] run ${agentRunId} agent declared the delivery incomplete ("${declaredIncomplete.phrase}"); asking the agent to finish its declared remaining steps`,
    );
    const recordIncompleteClose = (reason: string) => {
      incompleteDeliveryReason = reason;
      try {
        recordProjectDeliveryFailure(
          bridgeDbPath,
          identity.tenantId,
          identity.userId,
          bridgeConversationId,
          reason,
          agentRunId,
        );
      } catch { /* the record is a courtesy surface; the closing note still stands */ }
    };
    try {
      const stateBeforeFinish = bridgeProjectState(
        bridgeDbPath,
        identity.tenantId,
        identity.userId,
        bridgeConversationId,
      );
      const finish = await runLangdockPrimaryChat({
        profile: routeProfile,
        history: [
          ...history,
          ...(result.text ? [{ role: "assistant" as const, text: result.text }] : []),
          {
            role: "user",
            text: `Your closing summary states that the requested work is not finished yet: "${declaredIncomplete.sentences.join(" ")}" Complete those remaining steps now, with the tools. Verify with the tools that the finished result is actually in the served page the preview shows — if the project keeps a source file and a built or served page, check the served page's own content for the change, not only the source. Then end with a concise summary of the finished site.${toolResultsContext(result)}`,
          },
        ],
        identity: { tenantId: identity.tenantId, userId: identity.userId },
        conversationId: bridgeConversationId,
        runId: agentRunId,
        signal: runAbort.signal,
        ...primaryCallbacks,
      });
      const first = result;
      result = {
        ...finish.result,
        text: first.text + finish.result.text,
        narration: finish.result.narration
          ? first.text + finish.result.narration
          : first.text,
        images: [...(first.images ?? []), ...(finish.result.images ?? [])],
        toolCalls: [...(first.toolCalls ?? []), ...(finish.result.toolCalls ?? [])],
        toolResults: [...(first.toolResults ?? []), ...(finish.result.toolResults ?? [])],
        skippedStreamLines:
          (first.skippedStreamLines ?? 0) + (finish.result.skippedStreamLines ?? 0) || undefined,
      };
      agent = finish.agent;
      finalAnswerSegment = closingSegmentOf(finish.result);
      if (ingestResultImages) await ingestResultImages(result);
      const stateAfterFinish = bridgeProjectState(
        bridgeDbPath,
        identity.tenantId,
        identity.userId,
        bridgeConversationId,
      );
      const reviewAfterFinish = await reviewBridgeProjectAfterRun({
        tenantId: identity.tenantId,
        userId: identity.userId,
        conversationId: bridgeConversationId,
        runId: agentRunId,
        before: stateBeforeFinish,
        preferredDispatch: stateAfterFinish?.publishable ?? null,
        signal: AbortSignal.timeout(150_000),
      });
      reviewOutcome = reviewAfterFinish.outcome;
      reviewProblems = reviewAfterFinish.problems;
      reviewReason = reviewAfterFinish.reason ?? null;
      reviewRefusalCategory = reviewAfterFinish.refusalCategory ?? null;
      console.info(
        `[CHAT] run ${agentRunId} bridge project review after finish continuation outcome=${reviewOutcome}`,
      );
      const stillDeclared =
        detectDeclaredIncompleteness(finalAnswerSegment) ??
        detectPlanEndingClosing(finalAnswerSegment);
      if (stillDeclared)
        console.info(
          `[CHAT] run ${agentRunId} agent still declares the delivery incomplete after the finish continuation ("${stillDeclared.phrase}")`,
        );
      if (
        stillDeclared ||
        (reviewOutcome !== "reviewed" &&
          reviewOutcome !== "already-reviewed" &&
          // An unchanged-unattested re-check after the finish
          // pass is the expected state when this run already
          // promoted its deliverable: the pass was sent to
          // verify (or finish verifying) a published site, and
          // its commands legitimately leave the delivered site
          // unchanged (attempt 16 build 1). With nothing
          // promoted this run, the same verdict is the
          // non-delivery the honest close below owns.
          !(
            reviewOutcome === "unchanged-unattested" && promotedThisRun()
          ))
      ) {
        recordIncompleteClose(
          stillDeclared
            ? `the agent's own summary reports the requested work as unfinished ("${stillDeclared.phrase}")`
            : `the delivery check did not pass after the completion pass (outcome: ${reviewOutcome})`,
        );
      }
    } catch (finishError) {
      console.info(
        `[CHAT] run ${agentRunId} finish continuation failed: ${finishError instanceof Error ? finishError.message : String(finishError)}`,
      );
      recordIncompleteClose(
        `the agent's own summary reports the requested work as unfinished ("${declaredIncomplete.phrase}") and the completion pass could not run`,
      );
    }
  }
  // Cycle 116: the detector fired on the post-repair
  // segment and the run was delivery-engaged, but the
  // repair pass above already spent the run's one
  // continuation (shared budget), so the finish
  // continuation could not run. No second agent call;
  // the honest close is not part of the budget, so the
  // run still records the failure and closes with the
  // platform note below, and the agent's declaring
  // summary is never the last word.
  if (
    incompleteDeliveryReason === null &&
    repairContinuationUsed &&
    !finishContinuationUsed &&
    bridgeDbPath &&
    /^session_[0-9]{13}$/.test(bridgeConversationId) &&
    !runAbort.signal.aborted &&
    reviewOutcome !== null &&
    reviewOutcome !== "skipped" &&
    reviewOutcome !== "unchanged" &&
    reviewOutcome !== "not-a-website" &&
    reviewOutcome !== "unavailable" &&
    declaredIncomplete &&
    stateAfterRun !== null &&
    deliveryEngaged &&
    (routeProfile === "light" || routeProfile === "pro" || routeProfile === "max")
  ) {
    const reason = `the agent's own summary reports the requested work as unfinished ("${declaredIncomplete.phrase}")`;
    incompleteDeliveryReason = reason;
    try {
      recordProjectDeliveryFailure(
        bridgeDbPath,
        identity.tenantId,
        identity.userId,
        bridgeConversationId,
        reason,
        agentRunId,
      );
    } catch { /* the record is a courtesy surface; the closing note still stands */ }
    console.info(
      `[CHAT] run ${agentRunId} agent declared the delivery incomplete ("${declaredIncomplete.phrase}") with the continuation budget already spent; recording the honest close without a second continuation`,
    );
  }
  // The unchanged-unattested honest close: the run attempted a
  // change (mutation-capable project tools), the delivery check
  // judged the delivered site byte-identical to the reviewed
  // version, the repair pass above had its chance, and this run
  // promoted nothing — the published site does not contain the
  // requested change, whatever the agent's summary claims
  // (battery attempt 16 build 2, 2026-12-16: the modification
  // run closed on its summary as a success with the site
  // unchanged and no surface anywhere reporting it). The close
  // is the cycle-111/112 machinery and, like theirs, is not
  // part of the continuation budget: a recorded delivery
  // failure and the platform note at the end of the pipeline,
  // so the agent's summary is never the last word. Runs that
  // DID promote a version this run are exempt — their trailing
  // verification work legitimately leaves the delivered site
  // unchanged (attempt 16 build 1's finish continuation
  // re-checked a published site and changed nothing) — and a
  // turn that attempted no change never reaches this verdict's
  // machinery at all.
  if (
    incompleteDeliveryReason === null &&
    reviewOutcome === "unchanged-unattested" &&
    bridgeDbPath &&
    /^session_[0-9]{13}$/.test(bridgeConversationId) &&
    !runAbort.signal.aborted &&
    stateAfterRun !== null &&
    deliveryEngaged &&
    runAttemptedProjectChange() &&
    !promotedThisRun() &&
    (routeProfile === "light" || routeProfile === "pro" || routeProfile === "max")
  ) {
    const reason =
      "the run's commands did not change the delivered site, so the published site does not contain the requested change";
    incompleteDeliveryReason = reason;
    try {
      recordProjectDeliveryFailure(
        bridgeDbPath,
        identity.tenantId,
        identity.userId,
        bridgeConversationId,
        reason,
        agentRunId,
      );
    } catch { /* the record is a courtesy surface; the closing note still stands */ }
    console.info(
      `[CHAT] run ${agentRunId} delivery check found the delivered site unchanged after a change-attempting run (unchanged-unattested) with nothing from this run published; recording the honest close`,
    );
  }
  // Cycle 111: the delivery check still failed after the
  // repair pass AND this run left finished work that never
  // became a version. That state is recorded on the
  // project by the review itself (the panel shows it);
  // here it is computed for the closing note below, so
  // the run cannot end on the agent's unverified success
  // summary (battery build 4, 2026-12-09: a completed
  // modification was lost behind exactly that summary).
  let deliveryFailureReason: string | null = null;
  if (
    bridgeDbPath &&
    /^session_[0-9]{13}$/.test(bridgeConversationId) &&
    reviewOutcome !== null &&
    reviewOutcome.startsWith("error:")
  ) {
    const stateAtClose = bridgeProjectState(
      bridgeDbPath,
      identity.tenantId,
      identity.userId,
      bridgeConversationId,
    );
    if (
      stateAtClose !== null &&
      (stateAtClose.newestVersionId !== (bridgeBefore?.newestVersionId ?? null) ||
        stateAtClose.publishable !== (bridgeBefore?.publishable ?? null))
    ) {
      deliveryFailureReason = reviewOutcome.slice("error:".length);
    }
    if (deliveryFailureReason === null && stateAtClose !== null) {
      // Cycle 113: the state-change test above misses
      // the run whose work could not be published while
      // neither pointer moved — a trailing dispatch
      // that never completed holds publishable at null
      // on both sides of the run, and the newest
      // version is an earlier run's leftover (battery
      // restart build 2, 2026-12-10). The review
      // records that failure on the project, keyed to
      // this run; a record carrying this run's id is
      // sufficient evidence on its own, and a stale
      // record from an earlier run can never close
      // this one.
      const deliveryAtClose = projectDelivery(
        bridgeDbPath,
        identity.tenantId,
        identity.userId,
        bridgeConversationId,
      );
      if (deliveryAtClose?.deliveryFailure?.run === agentRunId)
        deliveryFailureReason = deliveryAtClose.deliveryFailure.reason;
    }
  }
  // Wrap-up (paul, 2026-12-08): a run that did the work
  // but left no closing answer gets ONE summary-only
  // call, so the turn ends with the agent's own account
  // of what it did instead of an error or a narration
  // fragment. The decision uses the tracked closing
  // segment (the text after the LAST call's last tool
  // step): when a worked run ends with no post-tool text
  // at all, that segment is empty and this check fires —
  // deriving it from the merged narration instead let a
  // whole narration blob pose as the answer twice
  // (benchmark runs 2 and 3).
  {
    const postToolSegment = finalAnswerSegment;
    // Also fire when a long working run "answers" with
    // only a short mid-work fragment after its last step.
    const fragmentAnswer =
      (result.toolCalls?.length ?? 0) >= 8 &&
      postToolSegment.trim().length > 0 &&
      postToolSegment.trim().length < 200;
    // Video runs ALWAYS take the wrap-up as their closing
    // (cycle 106, paul 2026-12-09): the agent's own closing
    // text keeps naming the rendering provider, video IDs
    // and raw URLs — the user is not interested in any of
    // that; the video itself, playing in the preview, is
    // the deliverable. The merge below demotes the agent's
    // raw text to the narration record and the wrap-up,
    // written under the presentation instruction, becomes
    // the answer.
    const videoAlwaysWrap = routeProfile === "video";
    // Cycle 119: a closing segment can be long,
    // delivered and still not be a closing at all —
    // the agent's stream can end mid-sentence while
    // the provider reports finishReason "stop"
    // (attempt 7 build 1: "…Now a real browser test
    // at desktop,"; attempt 6 build 2: "…That command
    // was over th"). The finish marker is trusted
    // verbatim and neither the empty check nor the
    // fragment check above looks at HOW the segment
    // ends, so those runs closed on a narration
    // fragment with no wrap-up ever requested. A
    // segment that ends abnormally — trailing off
    // mid-sentence, or produced by a stream that
    // ended without a normal finish — is treated as
    // MISSING its closing and takes the same wrap-up
    // (see closing-text.ts; the test is conservative
    // and never fires on list/link/code/emoji
    // endings).
    const truncatedClosing =
      !videoAlwaysWrap &&
      postToolSegment.trim().length > 0 &&
      closingTextEndsAbnormally(postToolSegment, result.finishReason);
    if (
      (videoAlwaysWrap || !postToolSegment.trim() || fragmentAnswer || truncatedClosing) &&
      (result.toolCalls?.length ?? 0) > 0 &&
      !runAbort.signal.aborted &&
      (routeProfile === "light" || routeProfile === "pro" || routeProfile === "max" || routeProfile === "video")
    ) {
      console.info(`[CHAT] run ${agentRunId} requesting wrap-up summary (work done, ${fragmentAnswer ? "fragment closing text" : truncatedClosing ? "truncated closing text" : "no closing answer"})`);
      try {
        // Cycle 117: the wrap-up is summary-only, so a
        // transient provider failure on it is retried
        // with bounded backoff before the run falls
        // back to the last-resort sentence below —
        // battery attempt 5 build 3 lost its whole
        // closing summary to a single
        // LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503.
        const wrap = await retryWrapUpCall(
          () =>
            runLangdockPrimaryChat({
              profile: routeProfile,
              history: [
                ...history,
                ...(result.text ? [{ role: "assistant" as const, text: result.text }] : []),
                {
                  role: "user",
                  text: (routeProfile === "video"
                    ? `The work for this task is now complete. Write a concise final summary based on your tool results. State the render's status plainly. Orba reads the finished video's address from your tool results and attaches the video to this conversation automatically, so do NOT include any video URL, video ID or the rendering provider's name in your summary — describe only the video itself: what it shows, its length and its format. If it is still rendering, check its status again with the get-video actions and wait for it to complete before summarizing; never promise that a player will appear or update later.`
                    : `The work for this task is now complete. Write a concise final summary of what was accomplished, based on the conversation and the current state of the workspace. You may verify the state with the tools, but do not start new work. If any part of the original request could not be delivered — for example a requested video, which needs a separate authorized rendering path — say so plainly in the summary and state what was delivered instead; never let a substitution pass silently.${reviewOutcome === "reviewed" ? " The platform's delivery check has passed, and this version is now the current preview in the user's project panel — describe it as delivered and previewable, not as unpublished." : reviewOutcome?.startsWith("error:") || reviewOutcome === "unchanged-unattested" ? ` The platform's delivery check FAILED (${reviewOutcome}), so the changes from this run are NOT published as a new version — say so plainly in the summary, name the reason, and do not describe the work as delivered or previewable.` : ""}`) + toolResultsContext(result),
                },
              ],
              identity: { tenantId: identity.tenantId, userId: identity.userId },
              conversationId: bridgeConversationId,
              runId: agentRunId,
              signal: runAbort.signal,
              ...primaryCallbacks,
            }),
          {
            signal: runAbort.signal,
            onRetry: (retryError, retryNumber) =>
              console.info(
                `[CHAT] run ${agentRunId} wrap-up attempt failed transiently (${retryError instanceof Error ? retryError.message : String(retryError)}); retry ${retryNumber}`,
              ),
          },
        );
        const first = result;
        result = {
          ...wrap.result,
          text: first.text + wrap.result.text,
          narration: wrap.result.narration
            ? first.text + wrap.result.narration
            : first.text,
          images: [...(first.images ?? []), ...(wrap.result.images ?? [])],
          toolCalls: [...(first.toolCalls ?? []), ...(wrap.result.toolCalls ?? [])],
          toolResults: [...(first.toolResults ?? []), ...(wrap.result.toolResults ?? [])],
          skippedStreamLines:
            (first.skippedStreamLines ?? 0) + (wrap.result.skippedStreamLines ?? 0) || undefined,
        };
        agent = wrap.agent;
        finalAnswerSegment = closingSegmentOf(wrap.result);
        // Cycle 129: remember that this segment came from the
        // wrap-up, so the judgment after this block can tell
        // the wrap-up's own words apart from a closing the run
        // produced itself (already judged above) and from the
        // platform note the truncated-closing handling below
        // may substitute for it.
        wrapUpClosingSegment = finalAnswerSegment;
        await deliverVideosFromRun(wrap.result);
      } catch (wrapError) {
        console.info(
          `[CHAT] run ${agentRunId} wrap-up failed: ${wrapError instanceof Error ? wrapError.message : String(wrapError)}`,
        );
      }
    }
    // Cycle 119: the wrap-up was requested BECAUSE the
    // closing was truncated, and it either failed or
    // came back truncated itself — the run must not
    // close on the fragment in silence. Close on the
    // platform note (the same sentences the last-resort
    // block below uses for a worked run with no usable
    // written summary): setting it as the closing
    // segment folds the fragment into the narration
    // record, and the note is the answer the user
    // reads. A wrap-up that produced a sound closing
    // (or an empty one, which the last-resort block
    // owns) never reaches this.
    if (
      truncatedClosing &&
      (result.toolCalls?.length ?? 0) > 0 &&
      !runAbort.signal.aborted &&
      (routeProfile === "light" || routeProfile === "pro" || routeProfile === "max") &&
      closingTextEndsAbnormally(finalAnswerSegment, result.finishReason)
    ) {
      const deliveredImages = result.images?.length ?? 0;
      const note = `${result.text ? "\n\n" : ""}${deliveredImages > 0
        ? `${deliveredImages === 1 ? "Your image is ready" : `Your ${deliveredImages} images are ready`} — generated above and saved in your Orba storage.`
        : "The agent completed the steps shown above but did not leave a written summary."}`;
      result = { ...result, text: result.text + note };
      finalAnswerSegment = note;
      emitNote?.(note);
      console.info(`[CHAT] run ${agentRunId} closing still truncated after the wrap-up; closed with the platform note`);
    }
  }
  // Cycle 129: judge the wrap-up's own closing. The
  // declared-incompleteness judgment above ran on the
  // segment the run itself left; when that segment was
  // empty, a fragment, or truncated, the wrap-up REPLACED
  // it — and the replacement was never judged. Battery
  // attempt 14 build 1 (run_d5ca3c65): the run left no
  // closing at all, the review passed and promoted the
  // site, and the wrap-up then stated plainly that the
  // site was unfinished (sections missing, stylesheet
  // truncated) — yet no repair, no finish continuation
  // and no completion pass engaged, because every one of
  // them keys on the pre-wrap-up segment, and the close
  // recorded nothing: the run ended as an unqualified
  // success behind a "Technical review passed". The
  // mid-stream continuation at the top of this pipeline
  // is NOT what blocked recovery — it never touches the
  // delivery budget; the budget was unspent and the
  // review's "reviewed" outcome kept the repair loop out
  // by design. The gap was purely ordering.
  //
  // So: when the closing came from the wrap-up and the
  // wrap-up declares incompleteness (the SAME detectors —
  // no second classifier), and this run promoted the
  // version the wrap-up is describing, grant ONE
  // completion pass under its own single allowance. The
  // shared delivery budget cannot be the gate here: the
  // machinery that spends it ran before the wrap-up
  // existed, so this declaration could never have been
  // judged by any of it — the same reasoning as the
  // cycle-121 budget exception, applied to the one
  // closing that is produced last. The pass is bounded
  // (exactly one), its result is re-reviewed like any
  // other pass, and publication is never forced: if the
  // work still stands declared unfinished afterwards —
  // or the pass cannot run — the close records it and
  // the note below states plainly that the published
  // version is unfinished. A run whose honest close is
  // already recorded (incompleteDeliveryReason set)
  // keeps that close and takes no second pass.
  if (
    wrapUpClosingSegment !== null &&
    finalAnswerSegment === wrapUpClosingSegment &&
    incompleteDeliveryReason === null &&
    bridgeDbPath &&
    /^session_[0-9]{13}$/.test(bridgeConversationId) &&
    !runAbort.signal.aborted &&
    reviewOutcome !== null &&
    reviewOutcome !== "skipped" &&
    reviewOutcome !== "unchanged" &&
    reviewOutcome !== "not-a-website" &&
    reviewOutcome !== "unavailable" &&
    // Same security boundary as every other recovery
    // gate: a class S refusal is never recovered through.
    reviewRefusalCategory !== "S" &&
    (routeProfile === "light" || routeProfile === "pro" || routeProfile === "max")
  ) {
    const wrapUpDeclared =
      detectDeclaredIncompleteness(finalAnswerSegment) ??
      detectPlanEndingClosing(finalAnswerSegment);
    if (wrapUpDeclared) {
      // The brief's precondition: the wrap-up must be
      // describing a version THIS run promoted — the
      // current preview moved across the run. A wrap-up
      // declaring an older version's state, or a run
      // that promoted nothing, is not this case (the
      // error-outcome close below owns unpublished work).
      const deliveryNow = projectDelivery(
        bridgeDbPath,
        identity.tenantId,
        identity.userId,
        bridgeConversationId,
      );
      const promotedThisRun =
        deliveryNow !== null &&
        deliveryNow !== undefined &&
        deliveryNow.currentPreview !== null &&
        deliveryNow.currentPreview !== previewBefore;
      if (promotedThisRun) {
        const recordPublishedIncomplete = () => {
          publishedIncompleteReason = `the agent's own summary reports the published site as unfinished ("${wrapUpDeclared.phrase}")`;
          try {
            recordProjectDeliveryFailure(
              bridgeDbPath,
              identity.tenantId,
              identity.userId,
              bridgeConversationId,
              publishedIncompleteReason,
              agentRunId,
            );
          } catch { /* the record is a courtesy surface; the closing note still stands */ }
        };
        console.info(
          `[CHAT] run ${agentRunId} wrap-up summary declares the published delivery incomplete ("${wrapUpDeclared.phrase}"); asking the agent to finish the published site (wrap-up completion pass)`,
        );
        try {
          const stateBeforeWrapUpPass = bridgeProjectState(
            bridgeDbPath,
            identity.tenantId,
            identity.userId,
            bridgeConversationId,
          );
          const pass = await runLangdockPrimaryChat({
            profile: routeProfile,
            history: [
              ...history,
              ...(result.text ? [{ role: "assistant" as const, text: result.text }] : []),
              {
                role: "user",
                text: `Your closing summary states that the site now in the preview is not finished: "${wrapUpDeclared.sentences.join(" ")}" That summary describes the version that is ALREADY published as the current preview — the user is looking at the unfinished state you named. Complete the remaining work now, with the tools, so the published site matches the original request in full: add or finish everything your summary names as missing or incomplete, in the served pages themselves, not only in source or fragment files. Verify with the tools that the finished result is actually in the served page the preview shows, make your last tool call a simple command that succeeds (exit code 0), and end with a concise summary of the finished site.${toolResultsContext(result)}`,
              },
            ],
            identity: { tenantId: identity.tenantId, userId: identity.userId },
            conversationId: bridgeConversationId,
            runId: agentRunId,
            signal: runAbort.signal,
            ...primaryCallbacks,
          });
          const first = result;
          result = {
            ...pass.result,
            text: first.text + pass.result.text,
            narration: pass.result.narration
              ? first.text + pass.result.narration
              : first.text,
            images: [...(first.images ?? []), ...(pass.result.images ?? [])],
            toolCalls: [...(first.toolCalls ?? []), ...(pass.result.toolCalls ?? [])],
            toolResults: [...(first.toolResults ?? []), ...(pass.result.toolResults ?? [])],
            skippedStreamLines:
              (first.skippedStreamLines ?? 0) + (pass.result.skippedStreamLines ?? 0) || undefined,
          };
          agent = pass.agent;
          finalAnswerSegment = closingSegmentOf(pass.result);
          if (ingestResultImages) await ingestResultImages(result);
          const stateAfterWrapUpPass = bridgeProjectState(
            bridgeDbPath,
            identity.tenantId,
            identity.userId,
            bridgeConversationId,
          );
          const reviewAfterWrapUpPass = await reviewBridgeProjectAfterRun({
            tenantId: identity.tenantId,
            userId: identity.userId,
            conversationId: bridgeConversationId,
            runId: agentRunId,
            before: stateBeforeWrapUpPass,
            preferredDispatch: stateAfterWrapUpPass?.publishable ?? null,
            signal: AbortSignal.timeout(150_000),
          });
          reviewOutcome = reviewAfterWrapUpPass.outcome;
          reviewProblems = reviewAfterWrapUpPass.problems;
          reviewReason = reviewAfterWrapUpPass.reason ?? null;
          reviewRefusalCategory = reviewAfterWrapUpPass.refusalCategory ?? null;
          console.info(
            `[CHAT] run ${agentRunId} bridge project review after wrap-up completion pass outcome=${reviewOutcome}`,
          );
          const stillDeclared =
            detectDeclaredIncompleteness(finalAnswerSegment) ??
            detectPlanEndingClosing(finalAnswerSegment);
          if (stillDeclared)
            console.info(
              `[CHAT] run ${agentRunId} agent still declares the published delivery incomplete after the wrap-up completion pass ("${stillDeclared.phrase}")`,
            );
          if (
            stillDeclared ||
            (reviewOutcome !== "reviewed" && reviewOutcome !== "already-reviewed")
          ) {
            recordPublishedIncomplete();
          }
        } catch (passError) {
          console.info(
            `[CHAT] run ${agentRunId} wrap-up completion pass failed: ${passError instanceof Error ? passError.message : String(passError)}`,
          );
          recordPublishedIncomplete();
        }
      }
    }
  }
  // Last resort: never end a worked turn blank or as an
  // error. A plain platform sentence, clearly not a
  // fabricated agent summary.
  {
    if (!finalAnswerSegment.trim() && (result.toolCalls?.length ?? 0) > 0) {
      // A run that delivered images has a concrete,
      // factual closing: name the delivery instead of
      // the generic no-summary sentence (observed live
      // 2026-12-09: a clean Orba Image generation ended
      // with "did not leave a written summary" under a
      // perfectly delivered photograph).
      const deliveredImages = result.images?.length ?? 0;
      const note = `${result.text ? "\n\n" : ""}${deliveredImages > 0
        ? `${deliveredImages === 1 ? "Your image is ready" : `Your ${deliveredImages} images are ready`} — generated above and saved in your Orba storage.`
        : "The agent completed the steps shown above but did not leave a written summary."}`;
      result = { ...result, text: result.text + note };
      finalAnswerSegment = note;
      emitNote?.(note);
    }
  }
  // Cycle 111: a run whose work could not be published
  // closes with a platform-written delivery note AFTER
  // any agent summary — the agent's success claim is
  // never the last word on a failed delivery. The note
  // joins the closing segment so the client's answer
  // split keeps it visible (not folded into narration).
  // Cycle 112: the same treatment when the work WAS
  // published but the agent's own summary declares the
  // requested change unfinished — the note then states
  // the change could not be completed, and it takes
  // precedence when both apply (one closing note,
  // never two).
  const closingDeliveryNote = incompleteDeliveryReason
    ? `Delivery note from Orba: the requested change could not be completed in this run — ${incompleteDeliveryReason}. The work is saved in the project workspace, but the preview does not yet show the completed change.`
    : publishedIncompleteReason
      ? // Cycle 129: the mirror image of the cycle-112 note —
        // the version WAS published and the preview shows it;
        // what the note must not do is let that read as a
        // finished delivery when the agent's own summary says
        // otherwise (attempt 14 build 1 closed with no note
        // at all in this state).
        `Delivery note from Orba: this run's version was published and is the current preview, but ${publishedIncompleteReason}. The preview shows the site in that unfinished state, so it does not yet reflect the completed work.`
      : deliveryFailureReason
        ? `Delivery note from Orba: this run's changes are saved in the project workspace, but they could not be published as a new version (${deliveryFailureReason}). The preview still shows the previous published version, so it does not reflect the latest work.`
        : null;
  if (closingDeliveryNote) {
    const note = `${result.text ? "\n\n" : ""}${closingDeliveryNote}`;
    const endsWithSegment = !!finalAnswerSegment && result.text.endsWith(finalAnswerSegment);
    result = { ...result, text: result.text + note };
    finalAnswerSegment = endsWithSegment ? finalAnswerSegment + note : note;
    emitNote?.(note);
    console.info(`[CHAT] run ${agentRunId} delivery failure noted at close: ${incompleteDeliveryReason ?? publishedIncompleteReason ?? deliveryFailureReason}`);
  }
  // Re-derive the merged narration from the tracked
  // closing segment, so the client's fold (and the
  // journaled record) split answer from narration
  // exactly as the server judged it — the merged
  // per-call narration prefixes do not compose.
  if (
    finalAnswerSegment &&
    result.text.endsWith(finalAnswerSegment) &&
    result.text.length > finalAnswerSegment.length
  ) {
    result = {
      ...result,
      narration: result.text.slice(0, result.text.length - finalAnswerSegment.length),
    };
  }
  return { agent, result };
}

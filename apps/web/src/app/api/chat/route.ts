import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { containedArtifactPath } from "@/lib/artifact-path";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { connectedAppTool } from "@/lib/managed-apps";
import { PROFILE_DEFINITIONS, resolveIntelligenceRoute } from "@/lib/intelligence/profiles";
import { langdockPrimaryEnabled, runLangdockPrimaryChat } from "@/lib/langdock-primary";
import { callMcpExecutionTool } from "@/lib/mcp-execution";
import { bridgeProjectState, reviewBridgeProjectAfterRun } from "@/lib/bridge-project-review";
import {
  detectDeclaredIncompleteness,
  detectPlanEndingClosing,
} from "@/lib/delivery-incompleteness";
import { retryWrapUpCall } from "@/lib/wrap-up-retry";
import { closingTextEndsAbnormally } from "@/lib/closing-text";
import {
  projectDelivery,
  projectLatestCompletedDispatch,
  recordProjectDeliveryFailure,
} from "@/lib/project-worker-artifacts";
import { chatPluginGrants, parsePluginIds, selectChatPluginGrants } from "@/lib/chat-plugins";
import { externalMcpJobTool } from "@/lib/mcp-hub/jobs";
import { formFoldSpecialistTool } from "@/lib/mcp-hub/form-fold-specialist";
import { specialistExecutionTools } from "@/lib/mcp-hub/specialist-execution";
import { acceptanceGitHubTools } from "@/lib/github-acceptance-tools";
import {projectUsesReviewGuest} from "@/lib/project-worker-state";
import { managedProjectTools, projectConversationExists } from "@/lib/managed-project-task";
import { projectPatchTool, projectWorkerTool } from "@/lib/project-worker-tool";
import { getChatRunStore, registerRunController, unregisterRunController } from "@/lib/chat-runs";
import { chatAssetUrl, persistChatImage, persistChatMedia } from "@/lib/chat-assets";
import { videoUrlsInRunOutput } from "@/lib/delegation";
import { getWorkerCapabilities, summarizeWorkerCapabilities } from "@/lib/project-worker-capabilities";
import { loadChatSkills } from "@/lib/load-chat-skills";
import { recordSkillActivation, skillsDatabasePath } from "@/lib/personal-skills";
import { privateWorkspaceTools } from "@/lib/private-workspace";
import { getMediaJobStore } from "@/lib/media-jobs/store";
import { getTaskPlanStore } from "@/lib/plans/store";
import { getBackgroundJobStore } from "@/lib/jobs/store";
import {
  MEDIA_TOOL_NAMES,
  openImageJournal,
  persistVerifiedImageOutcome,
} from "@/lib/projects/image-journal";
import { JobManager, ToolRegistry } from "@orbaagent/agent-runtime";
import { AgentOrchestrator, explicitlyRequiresPremiumReview, explicitlyRequiresProjectPhotography, projectTaskIntent, routeUserIntent } from "@orbaagent/orchestrator";
import type { ChatCompletionRequest, NormalizedEvent } from "@orbaagent/shared";

// Mutable tool discovery state is request-scoped, not shared across callers.

export const maxDuration = 600;

const chatStreamHeaders = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  // Keep proxies from buffering or compressing streamed Chat responses.
  "X-Accel-Buffering": "no",
  "Content-Encoding": "identity",
};

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as ChatCompletionRequest & { pluginIds?: unknown; approvalMode?: unknown; intelligence?: unknown };

    if (!body.messages || !Array.isArray(body.messages)) {
      return Response.json({ error: "Missing messages array" }, { status: 400 });
    }

    const traceId = `trace_${randomUUID()}`;
    // Client-chosen request id (the browser's own trace id). It is only a
    // recovery/idempotency key for durable media jobs, never an identity input.
    const clientRequestId =
      typeof body.trace?.traceId === "string" && /^[A-Za-z0-9_.:-]{6,128}$/.test(body.trace.traceId)
        ? body.trace.traceId
        : null;

    // Server-resolved caller identity. The tenant is derived ONLY from a
    // server-validated credential or deployment configuration, never from
    // client input (see @orbaagent/shared and docs/adr/004-auth-and-identity.md).
    const { identity, mode } = await resolveRequestIdentity(request);
    const unauthenticated = authorize(identity, mode, request);
    if (unauthenticated) return unauthenticated;
    const verifiedTenantId = identity.tenantId;
    const verifiedUserId = identity.userId;

    // Do not accept account credentials from client trace/header or an unbound
    // legacy cookie. The scoped credential store is not integrated yet. Held
    // orchestrator environment fallback is a separate, still-open M0 gate.
    const executionSessionId = `exec_${randomUUID()}`;

    // Server-side multimodal hydration: if attachments contain images and user message hasn't embedded image_url, hydrate it from storage
    const rawAttachments = Array.isArray((body as any).attachments)
      ? (body as any).attachments
      : [];
    for (const attachment of rawAttachments) {
      if (!attachment || typeof attachment.artifactId !== "string")
        return Response.json({ error: "Invalid attachment" }, { status: 400 });
      try {
        const reference = JSON.parse(
          Buffer.from(attachment.artifactId, "base64url").toString("utf8"),
        );
        if (reference.w !== verifiedTenantId)
          return Response.json({ error: "Forbidden attachment" }, { status: 403 });
        if (typeof reference.b !== "string" || typeof reference.p !== "string")
          throw new Error("Invalid reference");
        await containedArtifactPath(
          process.env.ORBA_UPLOAD_DIR || path.join(process.cwd(), ".uploads"),
          verifiedTenantId,
          [reference.b, ...reference.p.split("/")],
        );
      } catch {
        return Response.json({ error: "Invalid or unavailable attachment" }, { status: 400 });
      }
    }
    // Deterministic follow-up: a progress question about a video this
    // conversation already owns is answered from the durable journal, never
    // by the model, never by resubmitting, and never refused by the pilot
    // gates below. Scoped to the caller's own jobs in this conversation.
    const followUpConversationId =
      typeof body.trace?.conversationId === "string" ? body.trace.conversationId : null;
    if (identity.authenticated && followUpConversationId) {
      const latestMessage = body.messages.at(-1);
      const latestText =
        latestMessage?.role === "user" && typeof latestMessage.content === "string"
          ? latestMessage.content
          : null;
      if (latestText) {
        try {
          const { isVideoProgressQuestion, answerVideoProgressQuestion } = await import(
            "@/lib/media-jobs/langdock-video-followup"
          );
          if (isVideoProgressQuestion(latestText)) {
            const store = getMediaJobStore();
            const answer = store
              ? await answerVideoProgressQuestion(
                  store,
                  { tenantId: verifiedTenantId, userId: verifiedUserId },
                  followUpConversationId,
                )
              : undefined;
            if (answer) {
              const event: NormalizedEvent = { type: "text_delta", traceId, textDelta: answer };
              return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
                headers: chatStreamHeaders,
              });
            }
          }
        } catch {
          // Journal unavailable: fall through to the normal chat path.
        }
      }
    }
    // The HTTP app has no verified per-caller computer worker yet. Do not expose
    // host shell/filesystem/browser/database/Git execution through this surface.
    // Preserve the existing media backend and authenticated artifact workflows.
    // A website/project request that mentions a video is project work,
    // not a standalone render: the one-render pilot below must not
    // hijack it (staging, 2026-12-08: a surf-school site brief whose
    // hero needed a generated video was refused with the pilot's
    // reservation sentence and nothing was built). Project intent is
    // evaluated with hasProject=true so both new builds and changes
    // to an existing project stay on the project path; plain video
    // requests still reach the pilot unchanged.
    const projectBound = projectTaskIntent(body.messages, true) === "execute";
    // A turn on the Orba Video profile belongs to the Video Studio
    // agent on the Langdock-primary path below; the media pilot gate
    // must not intercept it with a provider error.
    const selectedProfile = resolveIntelligenceRoute(body.intelligence).selection.profile;
    if (routeUserIntent(body.messages).intent === "media_video" && !projectBound && selectedProfile !== "video") {
      if (process.env.ORBA_LANGDOCK_VIDEO_PILOT === "single-render" && identity.authenticated &&
          verifiedTenantId === process.env.ORBA_PRIVATE_WORKSPACE_TENANT &&
          verifiedUserId === process.env.ORBA_PRIVATE_WORKSPACE_USER) {
        const { approvedVideoRequest, submitApprovedVideo } = await import("@/lib/media-jobs/langdock-video-dispatch");
        const latest = body.messages.at(-1);
        let detail = "The one-render pilot is reserved for the approved Orba promotional prompt.";
        const prompt = typeof latest?.content === "string" ? latest.content : undefined;
        if (latest?.role === "user" && prompt?.trim() === approvedVideoRequest &&
            rawAttachments.length === 0 && body.approvalMode !== "read-only") {
          detail = await submitApprovedVideo(
            { tenantId: verifiedTenantId, userId: verifiedUserId }, clientRequestId,
            typeof body.trace?.conversationId === "string" ? body.trace.conversationId : null,
          );
        }
        const event: NormalizedEvent = { type: "text_delta", traceId, textDelta: detail };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: chatStreamHeaders });
      }
      if (process.env.ORBA_LANGDOCK_VIDEO_PILOT === "discovery" && identity.authenticated &&
          verifiedTenantId === process.env.ORBA_PRIVATE_WORKSPACE_TENANT &&
          verifiedUserId === process.env.ORBA_PRIVATE_WORKSPACE_USER) {
        let detail: string;
        try {
          const { checkLangdockVideoPilot } = await import("@/lib/media-jobs/langdock-video-preflight");
          await checkLangdockVideoPilot();
          detail = "Orba Video Studio is available to staging. Rendering is paused until the HeyGen connection and spending limit are verified.";
        } catch {
          detail = "Orba Video Studio could not be verified with the staging workspace key. No render was submitted.";
        }
        const event: NormalizedEvent = {
          type: "text_delta",
          traceId,
          textDelta: "Video provider setup incomplete.\n\n" + detail,
        };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
          headers: chatStreamHeaders,
        });
      }
      if (process.env.ORBA_LANGDOCK_VIDEO_PILOT === "general" && identity.authenticated) {
        const {
          langdockGeneralEnabledForTenant,
          parseVideoRequest,
          referenceImageFromAttachments,
          submitGeneralVideo,
        } = await import("@/lib/media-jobs/langdock-video-general");
        const latest = body.messages.at(-1);
        const promptText =
          latest?.role === "user" && typeof latest.content === "string" ? latest.content : undefined;
        let detail: string;
        if (!promptText) {
          detail = "Describe the video you want, and Orba will submit it to Video Studio.";
        } else if (body.approvalMode === "read-only") {
          detail = "This chat is in read-only mode, so Orba cannot submit a video render.";
        } else if (!langdockGeneralEnabledForTenant(verifiedTenantId)) {
          detail = "Video generation is not enabled for this workspace.";
        } else {
          const reference = referenceImageFromAttachments(rawAttachments, verifiedTenantId);
          if (reference.unusable) {
            detail =
              "The attached file could not be used as a reference image, so Orba did not submit the video. Attach a PNG, JPEG or WebP image and try again.";
          } else {
            const store = getMediaJobStore();
            detail = store
              ? await submitGeneralVideo(
                  store,
                  { tenantId: verifiedTenantId, userId: verifiedUserId },
                  {
                    requestId: clientRequestId,
                    conversationId:
                      typeof body.trace?.conversationId === "string"
                        ? body.trace.conversationId
                        : null,
                    traceId,
                    params: parseVideoRequest(promptText, reference.url),
                  },
                )
              : "The video job journal is unavailable. Orba did not submit a render.";
          }
        }
        const event: NormalizedEvent = { type: "text_delta", traceId, textDelta: detail };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
          headers: chatStreamHeaders,
        });
      }
      return Response.json({
        error: "No video provider is enabled for this chat. Open Orba Connectors to manage video provider access.",
      }, { status: 409 });
    }
    const agentRunId = `run_${randomUUID()}`;
    // Run lifecycle (2026-12-07): runs are DETACHED from the browser
    // connection. Refreshing or closing the tab must not kill a
    // long-running task; the run completes server-side, its result is
    // journaled (lib/chat-runs) and folded back into the conversation
    // when the user returns. Cancellation is explicit and authorized
    // via POST /api/chat/runs. The request signal is deliberately NOT
    // wired to the run: a dead socket only stops publishing.
    const runAbort = new AbortController();
    const chatRunStore = getChatRunStore();
    try {
      chatRunStore?.start({
        runId: agentRunId,
        traceId,
        conversationId: followUpConversationId ?? traceId,
        tenantId: verifiedTenantId,
        userId: verifiedUserId,
      });
      registerRunController(agentRunId, runAbort);
    } catch (journalErr: unknown) {
      console.warn(`[CHAT] run not journaled: ${journalErr instanceof Error ? journalErr.message : String(journalErr)}`);
    }
    // Langdock-primary intelligence (paul, 2026-12-08): every turn
    // for a Langdock profile is handled by the selected profile's
    // configured Langdock agent — its premium model, skills, web
    // search and actions — streamed into this conversation and
    // journaled like any other run. Since the platform MCP bridge
    // connected, execution and project turns go to the agent too:
    // it drives Orba's execution engine through the bridge tools
    // (per-run token bound to this user and conversation) instead
    // of the IONOS orchestrator below, which now serves only
    // non-Langdock contexts. The run trace names the engine that
    // actually served the turn, and an agent failure is reported
    // as itself — IONOS is never silently substituted.
    if (identity.authenticated && langdockPrimaryEnabled()) {
      const history = body.messages
        .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
        .map((m) => ({ role: m.role as "user" | "assistant", text: m.content as string }))
        .slice(-40);
      if (history.some((m) => m.role === "user")) {
        const routeProfile = resolveIntelligenceRoute(body.intelligence).selection.profile;
        // Cycle 103: journal the profile NOW, not at finalize — a
        // run killed mid-flight never finalizes, and the resume
        // driver needs the profile to re-drive it.
        try { chatRunStore?.recordProfile(agentRunId, routeProfile); } catch {}
        // Publishing must never kill the run (paul's failed 21:05 run,
        // 2026-12-08): when the browser disconnects, the runtime
        // closes the stream controller and a bare enqueue throws
        // "Invalid state: Controller is already closed" — which
        // propagated through the agent callbacks and failed the
        // whole assignment. send() is therefore fail-safe: once the
        // client is gone, publishing silently stops and the detached
        // run completes into the journal for recovery.
        let streamClosed = false;
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            streamClosed = true;
            console.info(`[CHAT] run ${agentRunId} client disconnected; run continues in background`);
          },
          async start(controller) {
            const encoder = new TextEncoder();
            const send = (value: unknown) => {
              if (streamClosed) return;
              try {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
              } catch {
                streamClosed = true;
              }
            };
            const primaryStartedAt = Date.now();
            const toolNamesById = new Map<string, string>();
            const toolSuccessById = new Map<string, boolean>();
            // The agent's reasoning phase is a real runtime phase,
            // shown as one "Considering options" step (paul,
            // 2026-12-08): it opens when the stream's first
            // reasoning chunk arrives and closes when real tool work
            // begins or the run ends. No reasoning content is shown.
            const reasoningCallId = `${agentRunId}-reasoning`;
            let reasoningStepOpen = false;
            const closeReasoningStep = () => {
              if (!reasoningStepOpen) return;
              reasoningStepOpen = false;
              send({
                type: "tool_call_result", traceId,
                toolResult: { toolCallId: reasoningCallId, name: "reasoning", success: true, output: "" },
              } satisfies NormalizedEvent);
            };
            // Snapshot the conversation's project state so the
            // post-run technical review (below) can tell whether this
            // run produced a new version.
            const bridgeConversationId = followUpConversationId ?? traceId;
            const bridgeDbPath = process.env.ORBA_PROJECT_WORKER_STATE_DB;
            const bridgeBefore =
              bridgeDbPath && /^session_[0-9]{13}$/.test(bridgeConversationId)
                ? bridgeProjectState(
                    bridgeDbPath,
                    identity.tenantId,
                    identity.userId,
                    bridgeConversationId,
                  )
                : null;
            // Cycle 121: the promoted preview before the run.
            // The final-completion-pass gate below compares it
            // against the post-repair delivery to tell "this
            // run published nothing the user can see" apart
            // from a version merely being recorded — an
            // incomplete review still records its artifact, so
            // the version list alone cannot make the call.
            const previewBefore =
              bridgeDbPath && /^session_[0-9]{13}$/.test(bridgeConversationId)
                ? (projectDelivery(
                    bridgeDbPath,
                    identity.tenantId,
                    identity.userId,
                    bridgeConversationId,
                  )?.currentPreview ?? null)
                : null;
            // Cycle 116: the newest VERIFIED dispatch before the
            // run, captured alongside the delivery pointers. The
            // publishable pointer keys on the newest dispatch row
            // of ANY state, so a run whose last commands never
            // completed holds it at null on both sides of the run
            // — the pointer comparison below then reads "nothing
            // changed" for a run that in fact left finished,
            // unpublished work behind (battery attempt 4 build 2,
            // 2026-12-10). The verified-dispatch comparison is the
            // run-scoped signal that sees that work.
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
            const bridgeBeforeLatestCompleted = latestCompletedDispatchOf();
            try {
              // Generated-image ingest: copy each image into the
              // conversation workspace (assets/generated/) the
              // moment it is generated, while its signed URL is
              // fresh. The end-of-run pass below remains as a
              // backstop for anything missed. (The 2026-12-08
              // benchmark lost all six photos when ingest waited
              // ~9 minutes for the end of the run.)
              const ingestedImages = new Set<string>();
              const ingestAttempt = async (image: { url: string; name?: string }): Promise<boolean> => {
                const ingestConversation = followUpConversationId ?? traceId;
                if (!/^session_[0-9]{13}$/.test(ingestConversation)) return false;
                const rawName = (image.name ?? "generated.png").split("/").pop() ?? "generated.png";
                const safeName = rawName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "generated.png";
                if (ingestedImages.has(safeName)) return true;
                // One retry after a short wait: the observed failure
                // mode is a transient dispatch clash while the agent
                // is running its own commands against the same
                // workspace ("Project command outcome unavailable").
                for (let attempt = 0; attempt < 2; attempt++) {
                  if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 5_000));
                  if (ingestedImages.has(safeName)) return true;
                  try {
                    const script = `mkdir -p assets/generated && curl -fsSL --max-time 120 '${image.url.replace(/'/g, "'\\\\''")}' -o 'assets/generated/${safeName}'`;
                    const outcome = await callMcpExecutionTool(
                      { tenantId: identity.tenantId, userId: identity.userId },
                      "project_run_command",
                      { conversation_id: ingestConversation, argv: ["bash", "-lc", script] },
                    ) as { isError?: boolean; content?: Array<{ text?: string }> };
                    const ok = !outcome.isError;
                    if (ok) {
                      ingestedImages.add(safeName);
                      return true;
                    }
                    console.warn(`[CHAT] run ${agentRunId} image ingest ${safeName} failed (attempt ${attempt + 1}): ${(outcome.content?.[0]?.text ?? "no detail").slice(0, 160)}`);
                  } catch (error) {
                    console.warn(`[CHAT] run ${agentRunId} image ingest ${safeName} failed (attempt ${attempt + 1}): ${error instanceof Error ? error.message.slice(0, 160) : "unknown"}`);
                  }
                }
                return false;
              };
              // Ingests are serialized per run: firing them the
              // moment each image is generated (while the agent is
              // dispatching its own commands into the same
              // workspace) produced the transient failures above.
              let ingestChain: Promise<unknown> = Promise.resolve();
              const ingestGeneratedImage = (image: { url: string; name?: string }): Promise<boolean> => {
                const run = ingestChain.then(() => ingestAttempt(image));
                ingestChain = run.then(
                  () => undefined,
                  () => undefined,
                );
                return run;
              };
              // Durable chat storage (paul, 2026-12-09): in
              // parallel with the workspace ingest, download each
              // generated image into Orba's own chat-assets store
              // while its signed URL is fresh, so the image shown
              // in the conversation is served by Orba forever —
              // never by an expiring provider link. The markdown
              // appended at the end of the run prefers the stored
              // URL; a persist failure falls back to the signed
              // URL, so storage trouble never loses the image.
              const persistedChatImages = new Map<string, string>();
              const persistPromises: Array<Promise<void>> = [];
              const persistChatImageForRun = async (image: { url: string; name?: string; mimeType?: string }): Promise<void> => {
                const persistConversation = followUpConversationId ?? traceId;
                if (!/^session_[0-9]{13}$/.test(persistConversation)) return;
                for (let attempt = 0; attempt < 2; attempt++) {
                  if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 5_000));
                  if (persistedChatImages.has(image.url)) return;
                  const stored = await persistChatImage({
                    identity: { tenantId: identity.tenantId, userId: identity.userId },
                    conversationId: persistConversation,
                    name: image.name,
                    mimeType: image.mimeType,
                    url: image.url,
                  });
                  if (stored) {
                    persistedChatImages.set(image.url, chatAssetUrl(persistConversation, stored));
                    return;
                  }
                }
                console.warn(`[CHAT] run ${agentRunId} durable chat persist failed for ${image.name ?? "image"}; falling back to the provider URL`);
              };
              const primaryCallbacks = {
                onText: (delta: string) => {
                  try { chatRunStore?.appendText(agentRunId, delta); } catch {}
                  send({ type: "text_delta", traceId, textDelta: delta } satisfies NormalizedEvent);
                },
                // Live execution activity (paul, 2026-12-08): the
                // agent's real tool steps stream to the chat UI as
                // they happen, so the "Working" timeline shows what
                // the agent is actually doing, and the completed
                // record persists on the message.
                onReasoning: () => {
                  reasoningStepOpen = true;
                  send({
                    type: "tool_call_start", traceId,
                    toolCall: { id: reasoningCallId, name: "reasoning", arguments: {}, activity: { category: "planning" } },
                  } satisfies NormalizedEvent);
                },
                onToolCall: (toolCall: { id: string; name: string; arguments: Record<string, unknown> }) => {
                  closeReasoningStep();
                  toolNamesById.set(toolCall.id, toolCall.name);
                  send({ type: "tool_call_start", traceId, toolCall } satisfies NormalizedEvent);
                },
                onImage: (image: { url: string; name?: string; mimeType?: string }) => {
                  void ingestGeneratedImage(image);
                  persistPromises.push(persistChatImageForRun(image));
                },
                onToolResult: ({ toolCallId, success }: { toolCallId: string; success: boolean }) => {
                  toolSuccessById.set(toolCallId, success);
                  send({
                    type: "tool_call_result", traceId,
                    toolResult: {
                      toolCallId,
                      name: toolNamesById.get(toolCallId) ?? "tool",
                      success,
                      output: "",
                    },
                  } satisfies NormalizedEvent);
                },
              };
              let { agent, result } = await runLangdockPrimaryChat({
                profile: routeProfile,
                history,
                identity: { tenantId: identity.tenantId, userId: identity.userId },
                conversationId: followUpConversationId ?? traceId,
                runId: agentRunId,
                signal: runAbort.signal,
                ...primaryCallbacks,
              });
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
                    conversationId: followUpConversationId ?? traceId,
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
              // Agent-generated images ride the same text channel as
              // markdown images: the chat UI renders ![alt](url) in
              // assistant text, and the journal keeps the text, so
              // the image shows live and after a reload. The URL is
              // Orba's own durable asset URL whenever the
              // generation-time persist landed (paul, 2026-12-09);
              // the signed provider URL is only the fallback.
              if (result.images?.length) {
                if (persistPromises.length) {
                  await Promise.race([
                    Promise.allSettled(persistPromises),
                    new Promise((resolve) => setTimeout(resolve, 20_000)),
                  ]);
                }
                const markdown = result.images
                  .map((image) => `\n\n![${(image.name ?? "Generated image").replace(/[\][\n\r]/g, " ").trim() || "Generated image"}](${persistedChatImages.get(image.url) ?? image.url})`)
                  .join("");
                try { chatRunStore?.appendText(agentRunId, markdown); } catch {}
                send({ type: "text_delta", traceId, textDelta: markdown } satisfies NormalizedEvent);
              }
              // Orba-side ingest (paul, 2026-12-08): copy each
              // generated image into the conversation's workspace
              // (assets/generated/) server-side, so later turns use
              // the local file. The signed provider URL must never
              // travel through a model — the Bean & Leaf build lost
              // its pastry photo because an agent could not reproduce
              // the URL character-for-character ("Signature did not
              // match"). Ingest failures never fail the answer.
              if (result.images?.length) {
                for (const image of result.images) {
                  await ingestGeneratedImage(image);
                }
              }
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
                  signal: AbortSignal.timeout(120_000),
                });
                reviewOutcome = review.outcome;
                reviewProblems = review.problems;
                if (reviewOutcome !== "unchanged" && reviewOutcome !== "skipped")
                  console.info(
                    `[CHAT] run ${agentRunId} bridge project review outcome=${reviewOutcome}`,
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
                        text: `The delivery check for the website you are building did not pass yet (outcome: ${reviewOutcome}).${reviewProblems.length ? ` Problems found: ${reviewProblems.slice(0, 5).join("; ")}.` : ""}${reviewOutcome.includes("too large") ? " The failure is a snapshot size failure: the workspace snapshot exceeds the platform's size budget. Remove scratch material that is not part of the site — the qa/ folder's screenshots and test scripts, and any unreferenced original-resolution images (keep the web-sized files the page actually references) — so the finished site fits the budget, then verify again." : ""}${reviewOutcome.startsWith("error:") ? ` The check could not capture the workspace at all (${reviewOutcome.slice("error:".length)}), so nothing from this run could be published. When the site is finished, make your last tool call a simple command that succeeds (exit code 0 — for example, listing the finished site's files): the platform can only publish the workspace state that a successful final command leaves behind.` : ""} Inspect the current state of the workspace, finish everything that is incomplete — missing files, unfinished sections, unresolved references, scripts that do not parse — and verify with the tools that every local reference in the page resolves to a real file and every script parses. Then end with a concise summary of the finished site.` + toolResultsContext(result),
                      },
                    ],
                    identity: { tenantId: identity.tenantId, userId: identity.userId },
                    conversationId: followUpConversationId ?? traceId,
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
                  if (result.images?.length) {
                    for (const image of result.images) {
                      await ingestGeneratedImage(image);
                    }
                  }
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
                    signal: AbortSignal.timeout(120_000),
                  });
                  reviewOutcome = reviewAfterRepair.outcome;
                  reviewProblems = reviewAfterRepair.problems;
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
                  const deliveryAfterRepair = projectDelivery(
                    bridgeDbPath,
                    identity.tenantId,
                    identity.userId,
                    bridgeConversationId,
                  );
                  if (
                    reviewOutcome === "incomplete" &&
                    stateAfterRepair !== null &&
                    (deliveryAfterRepair?.currentPreview ?? null) === previewBefore &&
                    !runAbort.signal.aborted
                  ) {
                    console.info(
                      `[CHAT] run ${agentRunId} delivery still incomplete after the repair pass with nothing from this run published; asking the agent to assemble the complete site (final completion pass)`,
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
                            `The delivery check for the website you are building still did not pass after a repair pass (outcome: incomplete), and nothing from this run has been published — the preview shows no finished site from this work.${reviewProblems.length ? ` Problems found: ${reviewProblems.slice(0, 5).join("; ")}.` : ""} This is the final completion pass. The delivery check reviews the page the preview serves — the site's entry page and everything it references — and work that exists only as unassembled fragments in the workspace does not count as delivered. Assemble the complete site FIRST: combine the fragments already in the workspace into the served pages, and write any part of the original request that is still missing directly into those pages. The original request was: "${originalRequest.slice(0, 2000)}" — every section and page it asks for must exist in the assembled site. Only after the complete site is assembled, verify with the tools that every local reference in the pages resolves to a real file and every script parses, make your last tool call a simple command that succeeds (exit code 0), and end with a concise summary of the finished site.` +
                            toolResultsContext(result),
                        },
                      ],
                      identity: { tenantId: identity.tenantId, userId: identity.userId },
                      conversationId: followUpConversationId ?? traceId,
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
                    if (result.images?.length) {
                      for (const image of result.images) {
                        await ingestGeneratedImage(image);
                      }
                    }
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
                      signal: AbortSignal.timeout(120_000),
                    });
                    reviewOutcome = reviewAfterCompletion.outcome;
                    reviewProblems = reviewAfterCompletion.problems;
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
              // sample content never fire it.
              let incompleteDeliveryReason: string | null = null;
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
                detectPlanEndingClosing(finalAnswerSegment);
              if (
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
                    conversationId: followUpConversationId ?? traceId,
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
                  if (result.images?.length) {
                    for (const image of result.images) {
                      await ingestGeneratedImage(image);
                    }
                  }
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
                    signal: AbortSignal.timeout(120_000),
                  });
                  reviewOutcome = reviewAfterFinish.outcome;
                  reviewProblems = reviewAfterFinish.problems;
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
                    (reviewOutcome !== "reviewed" && reviewOutcome !== "already-reviewed")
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
                                : `The work for this task is now complete. Write a concise final summary of what was accomplished, based on the conversation and the current state of the workspace. You may verify the state with the tools, but do not start new work. If any part of the original request could not be delivered — for example a requested video, which needs a separate authorized rendering path — say so plainly in the summary and state what was delivered instead; never let a substitution pass silently.${reviewOutcome === "reviewed" ? " The platform's delivery check has passed, and this version is now the current preview in the user's project panel — describe it as delivered and previewable, not as unpublished." : reviewOutcome?.startsWith("error:") ? ` The platform's delivery check FAILED (${reviewOutcome}), so the changes from this run are NOT published as a new version — say so plainly in the summary, name the reason, and do not describe the work as delivered or previewable.` : ""}`) + toolResultsContext(result),
                            },
                          ],
                          identity: { tenantId: identity.tenantId, userId: identity.userId },
                          conversationId: followUpConversationId ?? traceId,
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
                  try { chatRunStore?.appendText(agentRunId, note); } catch {}
                  send({ type: "text_delta", traceId, textDelta: note } satisfies NormalizedEvent);
                  console.info(`[CHAT] run ${agentRunId} closing still truncated after the wrap-up; closed with the platform note`);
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
                  try { chatRunStore?.appendText(agentRunId, note); } catch {}
                  send({ type: "text_delta", traceId, textDelta: note } satisfies NormalizedEvent);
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
                : deliveryFailureReason
                  ? `Delivery note from Orba: this run's changes are saved in the project workspace, but they could not be published as a new version (${deliveryFailureReason}). The preview still shows the previous published version, so it does not reflect the latest work.`
                  : null;
              if (closingDeliveryNote) {
                const note = `${result.text ? "\n\n" : ""}${closingDeliveryNote}`;
                const endsWithSegment = !!finalAnswerSegment && result.text.endsWith(finalAnswerSegment);
                result = { ...result, text: result.text + note };
                finalAnswerSegment = endsWithSegment ? finalAnswerSegment + note : note;
                try { chatRunStore?.appendText(agentRunId, note); } catch {}
                send({ type: "text_delta", traceId, textDelta: note } satisfies NormalizedEvent);
                console.info(`[CHAT] run ${agentRunId} delivery failure noted at close: ${incompleteDeliveryReason ?? deliveryFailureReason}`);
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
              // Finalize the run's presentation (paul, 2026-12-08):
              // the client folds the agent's working narration into a
              // collapsible "Worked for Ns" record — with the MEASURED
              // duration of this run — and keeps only the final answer
              // as the message body.
              closeReasoningStep();
              send({
                type: "agent_activity", traceId,
                activity: { step: "Completed", status: "completed" },
                durationMs: Date.now() - primaryStartedAt,
                ...(result.narration ? { narration: result.narration } : {}),
                // Server-attested attribution for the contextual
                // panel's Agents section: the profile the user picked
                // and the Langdock agent that actually ran.
                agentLabel: `${PROFILE_DEFINITIONS[routeProfile].label} · ${agent.agentName}`,
              } satisfies NormalizedEvent);
              try {
                // Journal the full finalize payload + the real tool
                // trace, so a client that lost the stream (or returns
                // later) rebuilds the identical message: answer split
                // from narration, measured duration, attribution and
                // the activity record.
                chatRunStore?.recordResult(agentRunId, {
                  durationMs: Date.now() - primaryStartedAt,
                  ...(result.narration ? { narration: result.narration } : {}),
                  agentLabel: `${PROFILE_DEFINITIONS[routeProfile].label} · ${agent.agentName}`,
                });
                chatRunStore?.finish(agentRunId, runAbort.signal.aborted ? "cancelled" : "completed");
                chatRunStore?.recordTrace(agentRunId, {
                  profile: routeProfile,
                  model: agent.model,
                  reasoning: resolveIntelligenceRoute(body.intelligence).selection.reasoning,
                  tools: (result.toolCalls ?? []).map((call) => ({
                    name: call.name,
                    success: toolSuccessById.get(call.id) ?? true,
                  })),
                });
              } catch {}
              console.info(`[CHAT] run ${agentRunId} engine=langdock agent=${agent.agentId} (${agent.agentName}) model=${agent.model} textChars=${result.text.length} images=${result.images?.length ?? 0} inputTokens=${result.inputTokens ?? "?"} outputTokens=${result.outputTokens ?? "?"}${result.inputTokens === undefined && result.usageChunkKeys ? ` usageChunkKeys=[${result.usageChunkKeys.join(",")}]` : ""}${result.chunkTypes ? ` chunkTypes=[${result.chunkTypes.join(",")}]` : ""}${result.toolOutputShapes?.length ? ` toolOutputShapes=[${result.toolOutputShapes.join(",")}]` : ""}${result.toolCalls?.length ? ` tools=[${result.toolCalls.map((entry) => entry.name).join(",")}]` : ""}${result.skippedStreamLines ? ` skippedSse=${result.skippedStreamLines}` : ""} finishReason=${result.finishReason ?? "?"}`);
            } catch (error) {
              const code = error instanceof Error ? error.message : "LANGDOCK_AGENT_FAILED";
              try { chatRunStore?.finish(agentRunId, runAbort.signal.aborted ? "cancelled" : "failed"); } catch {}
              console.warn(`[CHAT] run ${agentRunId} engine=langdock failed: ${code}`);
              if (!runAbort.signal.aborted)
                send({
                  type: "text_delta", traceId,
                  textDelta: `The ${routeProfile === "light" ? "Orba Light" : routeProfile === "max" ? "Orba Max" : routeProfile === "image" ? "Orba Image" : routeProfile === "video" ? "Orba Video" : "Orba Pro"} agent could not be reached (${code}). No fallback model was used. Please try again.`,
                } satisfies NormalizedEvent);
            }
            if (!streamClosed) {
              try { controller.enqueue(encoder.encode("data: [DONE]\n\n")); } catch {}
              try { controller.close(); } catch {}
            }
          },
        });
        return new Response(stream, { headers: chatStreamHeaders });
      }
    }
    if (body.approvalMode !== undefined && body.approvalMode !== "standard" && body.approvalMode !== "read-only")
      return Response.json({ error: "Invalid tool permissions mode." }, { status: 400 });
    const selectedPluginIds = parsePluginIds(body.pluginIds);
    if (!selectedPluginIds)
      return Response.json({ error: "Invalid plugin selection." }, { status: 400 });
    const grants = await chatPluginGrants(identity, agentRunId).catch(() => undefined);
    const selection = selectChatPluginGrants(grants ?? { apps: [], servers: [] }, selectedPluginIds);
    if (!selection) {
      return Response.json({
        error: grants
          ? "A selected plugin is disconnected or no longer permitted in Chat."
          : "Could not verify the selected plugins. Try again.",
      }, { status: grants ? 403 : 503 });
    }
    const hubTools = selection.servers.flatMap(({ tools }) => tools);
    const allowedAccounts = new Map(selection.apps.map(({ app, connectionId }) => [app, connectionId]));
    const readOnly = body.approvalMode === "read-only";
    const appTool = allowedAccounts.size ? connectedAppTool(identity, selectedPluginIds.length > 0 || readOnly ? allowedAccounts : undefined) : undefined;
    const backgroundMcpTool = identity.authenticated && !readOnly && selectedPluginIds.length === 0
      ? externalMcpJobTool(identity)
      : undefined;
    const connectionTools = [...hubTools, ...privateWorkspaceTools(identity), ...acceptanceGitHubTools(identity)];
    const baseCommand = projectWorkerTool(identity, agentRunId, body.trace?.conversationId, runAbort.signal);
    const basePatch = projectPatchTool(identity, agentRunId, body.trace?.conversationId, runAbort.signal);
    const conversation = body.trace?.conversationId;
    const existingProject = projectConversationExists(identity, conversation);
    const projectIntent = projectTaskIntent(body.messages, existingProject);
    const wantsReview = explicitlyRequiresPremiumReview(body.messages);
    const reviewConfig = process.env.ORBA_PROJECT_REVIEW_SSH_CONFIG_FILE;
    const reviewGuest = baseCommand && !readOnly && typeof conversation === "string" &&
      projectUsesReviewGuest(process.env.ORBA_PROJECT_WORKER_STATE_DB!,{
        tenant:identity.tenantId,owner:identity.userId,conversation,
      },Boolean(wantsReview && projectIntent==="execute" && reviewConfig &&
        process.env.ORBA_PROJECT_VISUAL_REVIEW_ENABLED==="true"));
    const isolatedCommand = reviewGuest
      ? reviewConfig ? projectWorkerTool(identity,agentRunId,conversation,request.signal,{
          ...process.env,ORBA_PROJECT_WORKER_SSH_CONFIG_FILE:reviewConfig,
        }) : undefined
      : baseCommand;
    const projectTask = projectIntent === "execute" && (!isolatedCommand || readOnly) ? "unavailable" : projectIntent;
    const projectTools = projectTask === "execute" && isolatedCommand && typeof conversation === "string"
      ? managedProjectTools(isolatedCommand, identity, conversation, agentRunId, request.signal, {
        required:wantsReview || Boolean(reviewGuest),
        sshConfig:reviewGuest ? reviewConfig : undefined,
        photography:explicitlyRequiresProjectPhotography(body.messages),
      }) : [];
    if (projectTools.length && !readOnly) {
      const specialistTool = formFoldSpecialistTool(identity, body.messages.at(-1),
        agentRunId, request.signal);
      if (specialistTool) projectTools.push(specialistTool);
      // General specialist execution, beside the benchmark hook above: the
      // factory returns no tools unless execution is enabled, the caller is
      // the configured specialist owner, and the runtime has the service.
      const writeFile = projectTools.find((tool) => tool.definition.name === "project_write_file");
      if (writeFile) {
        projectTools.push(...specialistExecutionTools({
          identity, conversation, run: agentRunId, signal: request.signal,
          writeFile, dbPath: process.env.ORBA_PROJECT_WORKER_STATE_DB!,
          photographyRequired: explicitlyRequiresProjectPhotography(body.messages),
          sshConfig: reviewGuest ? reviewConfig : undefined,
          budget: { maxSpecialistCalls: resolveIntelligenceRoute(body.intelligence).budgets.maxSpecialistCalls },
        }));
      }
    }
    if (projectTools.length && !readOnly) {
      // The native patch tool belongs in managed projects as much as in
      // plain workspaces: the workflow gate and the execution policy
      // both direct the model to it for edits, but it was only added
      // on the non-project branch, so project runs met "not
      // registered" (staging, 2026-12-08).
      const projectPatch = projectPatchTool(identity, agentRunId, conversation, runAbort.signal,
        reviewGuest && reviewConfig
          ? { ...process.env, ORBA_PROJECT_WORKER_SSH_CONFIG_FILE: reviewConfig }
          : process.env);
      if (projectPatch) projectTools.push(projectPatch);
    }
    if (projectTools.length) connectionTools.push(...projectTools);
    else if (isolatedCommand && !projectTask) {
      connectionTools.push(isolatedCommand);
      if (basePatch) connectionTools.push(basePatch);
    }
    if (appTool) connectionTools.push(appTool);
    if (backgroundMcpTool) connectionTools.push(backgroundMcpTool);
    const registry = new ToolRegistry({
      managedConnections: grants?.apps.map(({ app }) => app) ?? [],
      allowedToolNames: [
        "task_plan",
        "task_step",
        "task_complete",
        "tools_search",
        "capabilities_inspect",
        "artifact_list",
        "artifact_read",
        "media_image_generate",
        "job_manager",
        ...connectionTools.map((tool) => tool.definition.name),
      ],
    });
    for (const tool of connectionTools) registry.registerTool(tool);
    const skillFile = skillsDatabasePath();
    const installedSkills = loadChatSkills(identity,body.messages);
    // Durable task plan journal. When configured it must be available:
    // without it an accepted plan could not be restored after a restart.
    let planStore: ReturnType<typeof getTaskPlanStore>;
    try {
      planStore = getTaskPlanStore();
    } catch {
      return Response.json({ error: "Task plan journal unavailable" }, { status: 503 });
    }
    // Surface the worker's measured executable inventory in the run
    // context so the model plans commands from what the worker actually
    // has. A failed lookup only loses the summary: the command tool still
    // fails visibly at execution time rather than guessing.
    let workerCapabilitySummary: string | undefined;
    if (projectTask === "execute" && isolatedCommand) {
      const workerEnv = reviewGuest && reviewConfig
        ? { ...process.env, ORBA_PROJECT_WORKER_SSH_CONFIG_FILE: reviewConfig }
        : process.env;
      workerCapabilitySummary = await getWorkerCapabilities(workerEnv, identity.tenantId, request.signal)
        .then(summarizeWorkerCapabilities)
        .catch(() => undefined);
    }
    const orchestrator = new AgentOrchestrator({ registry, readOnly, projectTask, existingProject, installedSkills,
      // The intelligence profile's step budget IS the run's iteration
      // budget (Light 12, Pro 40, Max 120). Until 2026-12-07 the route
      // never passed it, so every run silently inherited the
      // orchestrator's default of 12 and multi-step engineering runs
      // died mid-task with no message once the model spent its turns.
      maxIterations: resolveIntelligenceRoute(body.intelligence).budgets.maxSteps,
      signal: runAbort.signal,
      planStore,
      workerCapabilitySummary,
      onSkillActivation: skillFile ? (skill,phase) => recordSkillActivation(skillFile,{tenant:verifiedTenantId,user:verifiedUserId},
        {id:skill.id,name:skill.name,version:skill.version,ownership:skill.ownership,sha256:skill.sha256,traceId,runId:agentRunId,phase}) : undefined,
      scopedToolNames: (projectTask === "execute" ? projectTools : connectionTools).map(tool => tool.definition.name) });
    const hydratedMessages = [...body.messages];
    const lastUserIdx = hydratedMessages.map((m) => m.role).lastIndexOf("user");

    if (lastUserIdx >= 0 && rawAttachments.length > 0) {
      const lastUser = hydratedMessages[lastUserIdx];
      const hasImagePart =
        Array.isArray(lastUser.content) &&
        lastUser.content.some((p: any) => p.type === "image_url");

      // If client sent base64 data: URIs, sanitize them by replacing with compact server artifact URLs
      if (Array.isArray(lastUser.content)) {
        hydratedMessages[lastUserIdx] = {
          ...lastUser,
          content: lastUser.content.map((part: any, pIdx: number) => {
            if (
              part?.type === "image_url" &&
              typeof part?.image_url?.url === "string" &&
              part.image_url.url.startsWith("data:")
            ) {
              const matchedAtt = rawAttachments[pIdx - 1] || rawAttachments[0];
              if (matchedAtt?.artifactId) {
                try {
                  const decoded = JSON.parse(
                    Buffer.from(matchedAtt.artifactId, "base64url").toString("utf-8"),
                  );
                  const appUrl = (
                    process.env.NEXT_PUBLIC_API_URL ||
                    process.env.ORBA_WEB_URL ||
                    "https://orbaagent.dev"
                  ).replace(/\/+$/, "");
                  const artifactUrl = `${appUrl}/api/artifacts/${encodeURIComponent(decoded.w)}/${encodeURIComponent(decoded.b)}/${encodeURIComponent(decoded.p)}`;
                  return { type: "image_url", image_url: { url: artifactUrl } };
                } catch {}
              }
            }
            return part;
          }),
        };
      }

      if (!hasImagePart) {
        const imageParts: any[] = [];
        const baseDir = process.env.ORBA_UPLOAD_DIR || path.join(process.cwd(), ".uploads");

        for (const att of rawAttachments) {
          const isImage =
            att.type?.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(att.name || "");

          if (isImage && att.artifactId) {
            try {
              const decoded = JSON.parse(
                Buffer.from(att.artifactId, "base64url").toString("utf-8"),
              );
              const appUrl = (
                process.env.NEXT_PUBLIC_API_URL ||
                process.env.ORBA_WEB_URL ||
                "https://orbaagent.dev"
              ).replace(/\/+$/, "");
              const artifactUrl = `${appUrl}/api/artifacts/${encodeURIComponent(decoded.w)}/${encodeURIComponent(decoded.b)}/${encodeURIComponent(decoded.p)}`;
              imageParts.push({
                type: "image_url",
                image_url: { url: artifactUrl },
              });
            } catch (err) {
              console.warn("[CHAT API] Failed to hydrate server image attachment:", err);
            }
          }
        }

        if (imageParts.length > 0) {
          const existingText =
            typeof lastUser.content === "string"
              ? lastUser.content
              : Array.isArray(lastUser.content)
                ? lastUser.content.map((p: any) => (p.type === "text" ? p.text : "")).join(" ")
                : "";
          hydratedMessages[lastUserIdx] = {
            ...lastUser,
            content: [{ type: "text", text: existingText }, ...imageParts],
          };
        }
      }
    }

    // Orba Intelligence Family: resolve the client's Light/Pro/Max
    // selection server-side into an actual route (model, reasoning
    // effort, context budget, execution budgets, delegation policy).
    // Untrusted input is normalized; invalid values fall back safely.
    const intelligenceRoute = (() => {
      const r = resolveIntelligenceRoute(body.intelligence);
      return {
        profile: r.selection.profile,
        reasoning: r.selection.reasoning,
        context: r.selection.context,
        modelId: r.diagnostics.modelId,
        reasoningEffort: r.reasoningEffort,
        contextTokenBudget: r.contextTokenBudget,
        maxSteps: r.budgets.maxSteps,
        maxSpecialistCalls: r.budgets.maxSpecialistCalls,
        maxToolCalls: r.budgets.maxToolCalls,
        delegation: r.delegation,
        multiAgent: r.multiAgent,
      };
    })();

    const fullRequest: ChatCompletionRequest = {
      ...body,
      messages: hydratedMessages,
      // Orba Intelligence Family: on IONOS-only deployments the resolved
      // profile pins its IONOS model (the gateway honors a pinned IONOS
      // model as the sole eligible model for the request). On mixed
      // deployments automatic routing stays in charge and the profile
      // governs budgets, delegation and diagnostics via trace.
      modelId: process.env.ORBA_IONOS_ONLY === "true" ? intelligenceRoute.modelId : "auto",
      trace: {
        traceId,
        tenantId: verifiedTenantId,
        userId: verifiedUserId,
        conversationId: body.trace?.conversationId || "default-conversation",
        agentRunId,
        intelligence: intelligenceRoute,
        githubToken: undefined,
        executionSessionId,
        // Entitlements come from the server-resolved identity only; whatever
        // the client sent under trace.entitlements is discarded above.
        entitlements: identity.entitlements
          ? { ...identity.entitlements, features: [...identity.entitlements.features] }
          : undefined,
      },
      attachments: rawAttachments.length > 0 ? rawAttachments : undefined,
    };

    let journal: ReturnType<typeof openImageJournal>;
    try {
      if (process.env.ORBA_PROJECT_PERSISTENCE_ENABLED === "true" && !identity.authenticated)
        return Response.json(
          { error: "Authentication required for persistent projects" },
          { status: 401 },
        );
      journal = openImageJournal({ tenantId: verifiedTenantId, userId: verifiedUserId });
    } catch {
      return Response.json({ error: "Project persistence unavailable" }, { status: 503 });
    }

    // Durable media job journal (separate SQLite file, see lib/media-jobs). When
    // configured it must be available: without it an accepted generation could
    // not be recovered after a disconnect, which is the failure this guards.
    let jobStore: ReturnType<typeof getMediaJobStore>;
    try {
      jobStore = getMediaJobStore();
    } catch {
      journal?.close();
      return Response.json({ error: "Media job journal unavailable" }, { status: 503 });
    }
    // Durable background job journal (separate SQLite file, see lib/jobs).
    // Attaching it to the process-wide JobManager is what makes the
    // job_manager tool report real state instead of EXECUTOR_UNAVAILABLE.
    try {
      const backgroundJobStore = getBackgroundJobStore();
      if (backgroundJobStore) JobManager.getInstance().attachJobStore(backgroundJobStore);
    } catch {
      journal?.close();
      return Response.json({ error: "Background job journal unavailable" }, { status: 503 });
    }
    const scope = { tenantId: verifiedTenantId, userId: verifiedUserId };

    // ------------------------------------------------------------------
    // Streaming is decoupled from the run: publishing stops when the
    // client goes away, but the run itself continues server-side to
    // completion (see the run lifecycle note at runAbort). Its result
    // is journaled and recovered through GET /api/chat/runs. A media
    // job already accepted stays journaled and its result can still be
    // recovered through GET /api/media/jobs.
    // ------------------------------------------------------------------
    const encoder = new TextEncoder();
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
    let clientGone = false;
    const publish = (chunk: string): boolean => {
      if (clientGone || !controllerRef) return false;
      try {
        controllerRef.enqueue(encoder.encode(chunk));
        return true;
      } catch {
        clientGone = true;
        return false;
      }
    };
    const jobIdsByToolCall = new Map<string, string>();
    const toolTrace: { name: string; success: boolean; exitCode?: number | null }[] = [];

    const drain = async () => {
      // Keepalive comment lines every 3 seconds so proxies/browsers keep the stream open.
      const heartbeat = setInterval(() => publish(": keepalive\n\n"), 3000);
      try {
        for await (const event of orchestrator.executeAgentLoop(fullRequest)) {
          if (event.type === "thinking_delta") continue;
          if (event.type === "tool_call_result" && event.toolResult?.name) {
            const exitCode = (event.toolResult.metadata as { exitCode?: unknown } | undefined)?.exitCode;
            toolTrace.push({
              name: event.toolResult.name,
              success: event.toolResult.success === true,
              ...(typeof exitCode === "number" || exitCode === null ? { exitCode } : {}),
            });
          }
          let published: NormalizedEvent = event;
          if (
            jobStore &&
            event.type === "tool_call_start" &&
            event.toolCall &&
            MEDIA_TOOL_NAMES.has(event.toolCall.name) &&
            !jobIdsByToolCall.has(event.toolCall.id)
          ) {
            // Durable job record at tool-call start, before any provider submission.
            try {
              const job = jobStore.create({
                ...scope,
                traceId,
                requestId: clientRequestId,
                toolCallId: event.toolCall.id,
                conversationId: fullRequest.trace.conversationId,
                agentRunId,
                executionSessionId,
                toolName: event.toolCall.name,
                provider: "orba-media-worker",
                arguments: event.toolCall.arguments ?? {},
              });
              jobIdsByToolCall.set(event.toolCall.id, job.jobId);
              if (clientGone) jobStore.markClientDisconnected(traceId);
            } catch (jobErr: unknown) {
              console.warn(
                `[CHAT] media job not journaled: ${jobErr instanceof Error ? jobErr.message : String(jobErr)}`,
              );
            }
          }
          if (
            event.type === "tool_call_result" &&
            event.toolResult?.name !== undefined &&
            MEDIA_TOOL_NAMES.has(event.toolResult.name)
          ) {
            const result = event.toolResult;
            let provenance: Record<string, string> | undefined;
            let retained = false;
            let retainError: string | undefined;
            if (journal && result.success) {
              // Retain the verified media bytes as a project artifact. A result that
              // cannot be retained (e.g. the verifier rejected it) is still reported to
              // the user, flagged as not retained, instead of aborting the whole stream.
              try {
                provenance = await persistVerifiedImageOutcome(journal, scope, result);
                retained = true;
                published = {
                  ...event,
                  toolResult: {
                    ...result,
                    metadata: { ...result.metadata, ...provenance, retained: true },
                  },
                };
              } catch (retainErr: unknown) {
                retainError = retainErr instanceof Error ? retainErr.message : String(retainErr);
                console.warn(`[CHAT] media artifact not retained (${result.name}): ${retainError}`);
                published = {
                  ...event,
                  toolResult: {
                    ...result,
                    metadata: { ...result.metadata, retained: false, retainError },
                  },
                };
              }
            }
            const jobId = jobIdsByToolCall.get(result.toolCallId);
            if (jobStore && jobId) {
              try {
                const finalResult = published.toolResult ?? result;
                let output: Record<string, unknown> = {};
                try {
                  output = JSON.parse(result.output || "{}");
                } catch {}
                const metadata = (result.metadata ?? {}) as Record<string, unknown>;
                const verification = metadata.verification as Record<string, unknown> | undefined;
                const artifactUrl =
                  typeof output.artifactUrl === "string"
                    ? (output.artifactUrl as string)
                    : undefined;
                if (result.success && artifactUrl) {
                  jobStore.complete(jobId, {
                    artifact: {
                      url: artifactUrl,
                      sha256:
                        typeof verification?.sha256 === "string"
                          ? (verification.sha256 as string)
                          : undefined,
                      mediaType: result.name === "media_video_generate" ? "video/mp4" : "image/png",
                    },
                    verified: verification?.verified === true,
                    retained,
                    // Video results report whether the audiovisual pipeline ran; images are
                    // delivered in their final form by the worker.
                    finalized:
                      typeof metadata.finalized === "boolean"
                        ? (metadata.finalized as boolean)
                        : result.name !== "media_video_generate",
                    provider:
                      typeof metadata.provider === "string" ? (metadata.provider as string) : null,
                    model: typeof metadata.model === "string" ? (metadata.model as string) : null,
                    workerJobId: typeof output.jobId === "string" ? (output.jobId as string) : null,
                    provenance,
                    result: finalResult as unknown as Record<string, unknown>,
                  });
                } else {
                  jobStore.fail(jobId, {
                    code: String(metadata.status ?? (result.success ? "NO_ARTIFACT" : "FAILED")),
                    message:
                      result.error || retainError || "Media generation did not deliver an artifact",
                  });
                }
              } catch (jobErr: unknown) {
                console.warn(
                  `[CHAT] media job not updated: ${jobErr instanceof Error ? jobErr.message : String(jobErr)}`,
                );
              }
            }
          }
          if (event.type === "text_delta" && typeof (event as { textDelta?: unknown }).textDelta === "string") {
            try {
              chatRunStore?.appendText(agentRunId, (event as { textDelta: string }).textDelta);
            } catch {}
          }
          publish(`data: ${JSON.stringify(published)}\n\n`);
        }
        try {
          chatRunStore?.finish(agentRunId, runAbort.signal.aborted ? "cancelled" : "completed");
          try {
            chatRunStore?.recordTrace(agentRunId, {
              profile: intelligenceRoute.profile,
              model: intelligenceRoute.modelId,
              reasoning: intelligenceRoute.reasoning,
              tools: toolTrace,
            });
          } catch {}
          const record = chatRunStore?.listForConversation(followUpConversationId ?? traceId, verifiedTenantId, verifiedUserId).find((r) => r.runId === agentRunId);
          console.info(`[CHAT] run ${agentRunId} finished status=${record?.status ?? "unjournaled"} textChars=${record?.text.length ?? 0} tools=[${toolTrace.map((t) => `${t.name}:${t.success ? "ok" : "FAIL"}`).join(" ")}]`);
        } catch {}
        publish("data: [DONE]\n\n");
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        try {
          chatRunStore?.finish(agentRunId, runAbort.signal.aborted ? "cancelled" : "failed");
          try {
            chatRunStore?.recordTrace(agentRunId, {
              profile: intelligenceRoute.profile,
              model: intelligenceRoute.modelId,
              reasoning: intelligenceRoute.reasoning,
              tools: toolTrace,
            });
          } catch {}
        } catch {}
        publish(
          `data: ${JSON.stringify({
            type: "error",
            traceId,
            error: { code: "stream_error", message: msg, retryable: true },
          })}\n\n`,
        );
        if (jobStore) {
          for (const jobId of jobIdsByToolCall.values()) {
            try {
              const job = jobStore.get(jobId);
              if (job && job.status === "running")
                jobStore.fail(jobId, { code: "stream_error", message: msg });
            } catch {}
          }
        }
      } finally {
        unregisterRunController(agentRunId);
        journal?.close();
        clearInterval(heartbeat);
        if (!clientGone && controllerRef) {
          try {
            controllerRef.close();
          } catch {}
        }
      }
    };

    // Establish Server-Sent Events stream with buffering disabled for proxies
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;
        void drain();
      },
      cancel() {
        // Browser closed the connection (e.g. iOS idle timeout on a weak
        // link, a refresh, or the tab was closed). Publishing stops; the
        // run CONTINUES server-side and its result is journaled for
        // recovery when the user returns. Cancellation is explicit via
        // POST /api/chat/runs.
        clientGone = true;
        try {
          jobStore?.markClientDisconnected(traceId);
        } catch {}
        console.info(`[CHAT] client disconnected during ${traceId}; run continues in background`);
      },
    });

    return new Response(stream, {
      headers: chatStreamHeaders,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return Response.json({ error: msg }, { status: 500 });
  }
}

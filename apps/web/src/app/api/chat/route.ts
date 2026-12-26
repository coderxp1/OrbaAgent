import { MUSE_MODEL, pilotGateway, pilotSelected } from "@/lib/muse-pilot";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { containedArtifactPath } from "@/lib/artifact-path";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { chatAssetUrl, persistChatImage } from "@/lib/chat-assets";
import {
  chatPluginGrants,
  parsePluginIds,
  routeChatPluginSelection,
  selectChatPluginGrants,
} from "@/lib/chat-plugins";
import {
  type ChatRunStore,
  admitRun,
  registerRunController,
  resolveChatRunStore,
  unregisterRunController,
} from "@/lib/chat-runs";
import { desktopBridgeTool } from "@/lib/desktop-bridge-tool";
import { acceptanceGitHubTools } from "@/lib/github-acceptance-tools";
import { PROFILE_DEFINITIONS, resolveIntelligenceRoute } from "@/lib/intelligence/profiles";
import { getBackgroundJobStore } from "@/lib/jobs/store";
import { langdockPrimaryEnabled, runLangdockPrimaryChat } from "@/lib/langdock-primary";
import { loadChatSkills } from "@/lib/load-chat-skills";
import { connectedAppTool } from "@/lib/managed-apps";
import { managedProjectTools, projectConversationExists } from "@/lib/managed-project-task";
import { callMcpExecutionTool } from "@/lib/mcp-execution";
import { formFoldSpecialistTool } from "@/lib/mcp-hub/form-fold-specialist";
import { externalMcpJobTool } from "@/lib/mcp-hub/jobs";
import { specialistExecutionTools } from "@/lib/mcp-hub/specialist-execution";
import { retainLangdockImageOutcome } from "@/lib/media-jobs/langdock-image-ingest";
import { getMediaJobStore } from "@/lib/media-jobs/store";
import { recordSkillActivation, skillsDatabasePath } from "@/lib/personal-skills";
import { getTaskPlanStore } from "@/lib/plans/store";
import { privateWorkspaceTools } from "@/lib/private-workspace";
import {
  getWorkerCapabilities,
  summarizeWorkerCapabilities,
} from "@/lib/project-worker-capabilities";
import { projectUsesReviewGuest } from "@/lib/project-worker-state";
import { projectPatchTool, projectWorkerTool, projectWriteTool } from "@/lib/project-worker-tool";
import {
  MEDIA_TOOL_NAMES,
  openImageJournal,
  persistVerifiedImageOutcome,
} from "@/lib/projects/image-journal";
import { captureRunDeliveryBaseline, runPostStreamDelivery } from "@/lib/run-delivery-pipeline";
import { socialPublishTool } from "@/lib/social-publish-tool";
import { JobManager, ToolRegistry } from "@orbaagent/agent-runtime";
import {
  AgentOrchestrator,
  explicitlyRequiresPremiumReview,
  explicitlyRequiresProjectPhotography,
  projectTaskIntent,
  routeUserIntent,
} from "@orbaagent/orchestrator";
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

/**
 * Run-concurrency guard, attach outcome: this POST is a turn that
 * is already recorded under its clientRequestId (a client retry
 * or a double submit). Nothing starts; the response streams the
 * recorded run's journal in the same event shapes a live run
 * produces, so the client folds the identical message. A run that
 * already reached a terminal state closes with [DONE]. A run
 * still in flight — or interrupted, with the resume driver owning
 * its continuation — closes WITHOUT [DONE], which hands the
 * client to its existing journal-recovery polling (the exact
 * mechanism pollRunUntilDone consumes) instead of pretending the
 * turn finished.
 */
function attachedRunResponse(
  store: ChatRunStore,
  scope: { tenantId: string; userId: string },
  conversationId: string,
  runId: string,
  traceId: string,
): Response {
  const record = store
    .listForConversation(conversationId, scope.tenantId, scope.userId)
    .find((run) => run.runId === runId);
  const runTraceId = record?.traceId ?? traceId;
  let payload = "";
  if (record?.text) {
    payload += `data: ${JSON.stringify({ type: "text_delta", traceId: runTraceId, textDelta: record.text })}\n\n`;
  }
  if (
    record?.status === "completed" &&
    record.result &&
    typeof record.result.durationMs === "number"
  ) {
    payload += `data: ${JSON.stringify({
      type: "agent_activity",
      traceId: runTraceId,
      durationMs: record.result.durationMs,
      ...(record.result.narration ? { narration: record.result.narration } : {}),
      ...(record.result.agentLabel ? { agentLabel: record.result.agentLabel } : {}),
    })}\n\n`;
  }
  const terminal =
    !record ||
    record.status === "completed" ||
    record.status === "failed" ||
    record.status === "cancelled";
  if (terminal) payload += "data: [DONE]\n\n";
  return new Response(payload, { headers: chatStreamHeaders });
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as ChatCompletionRequest & {
      pluginIds?: unknown;
      approvalMode?: unknown;
      intelligence?: unknown;
    };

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
    const internal = process.env.NODE_ENV === "development" && process.env.ORBA_INTERNAL_MUSE_CODE === "true";
    const selector = internal && process.env.ORBA_MUSE_SELECTOR === "true";
    if (selector) {
      const { internalOperator } = await import("@/lib/muse-internal");
      if (!internalOperator(request, identity)) return new Response(null, { status: 403 });
      const { selection } = resolveIntelligenceRoute(body.intelligence);
      const raw = body.intelligence as Record<string, unknown> | undefined;
      if (raw?.profile !== selection.profile || raw?.reasoning !== selection.reasoning ||
          !["light", "pro", "max"].includes(selection.profile)) {
        return Response.json({ error: "Unsupported internal Muse selection" }, { status: 400 });
      }
    } else if (internal) {
      const message = body.messages.at(-1);
      if (message?.role !== "user" || typeof message.content !== "string" || body.approvalMode === "read-only") return new Response(null, { status: 400 });
      const { internalSite } = await import("@/lib/muse-internal");
      return internalSite(request, identity, body.trace?.conversationId ?? "", message.content);
    }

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
    if (
      !selector && routeUserIntent(body.messages).intent === "media_video" &&
      !projectBound &&
      selectedProfile !== "video"
    ) {
      if (
        process.env.ORBA_LANGDOCK_VIDEO_PILOT === "single-render" &&
        identity.authenticated &&
        verifiedTenantId === process.env.ORBA_PRIVATE_WORKSPACE_TENANT &&
        verifiedUserId === process.env.ORBA_PRIVATE_WORKSPACE_USER
      ) {
        const { approvedVideoRequest, submitApprovedVideo } = await import(
          "@/lib/media-jobs/langdock-video-dispatch"
        );
        const latest = body.messages.at(-1);
        let detail = "The one-render pilot is reserved for the approved Orba promotional prompt.";
        const prompt = typeof latest?.content === "string" ? latest.content : undefined;
        if (
          latest?.role === "user" &&
          prompt?.trim() === approvedVideoRequest &&
          rawAttachments.length === 0 &&
          body.approvalMode !== "read-only"
        ) {
          detail = await submitApprovedVideo(
            { tenantId: verifiedTenantId, userId: verifiedUserId },
            clientRequestId,
            typeof body.trace?.conversationId === "string" ? body.trace.conversationId : null,
          );
        }
        const event: NormalizedEvent = { type: "text_delta", traceId, textDelta: detail };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
          headers: chatStreamHeaders,
        });
      }
      if (
        process.env.ORBA_LANGDOCK_VIDEO_PILOT === "discovery" &&
        identity.authenticated &&
        verifiedTenantId === process.env.ORBA_PRIVATE_WORKSPACE_TENANT &&
        verifiedUserId === process.env.ORBA_PRIVATE_WORKSPACE_USER
      ) {
        let detail: string;
        try {
          const { checkLangdockVideoPilot } = await import(
            "@/lib/media-jobs/langdock-video-preflight"
          );
          await checkLangdockVideoPilot();
          detail =
            "Orba Video Studio is available to staging. Rendering is paused until the HeyGen connection and spending limit are verified.";
        } catch {
          detail =
            "Orba Video Studio could not be verified with the staging workspace key. No render was submitted.";
        }
        const event: NormalizedEvent = {
          type: "text_delta",
          traceId,
          textDelta: `Video provider setup incomplete.\n\n${detail}`,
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
          latest?.role === "user" && typeof latest.content === "string"
            ? latest.content
            : undefined;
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
      return Response.json(
        {
          error:
            "No video provider is enabled for this chat. Open Orba Connectors to manage video provider access.",
        },
        { status: 409 },
      );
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
    // Run-journal state (security register GUARD-JOURNAL-DEGRADE,
    // verdict CHANGE): a journal that is CONFIGURED but broken
    // fails closed — a mandated duplicate-submission control that
    // is configured and failing is an integrity failure, and a
    // loud retryable 503 is safer than silent unguarded execution
    // with paid side effects. A journal that is deliberately
    // UNCONFIGURED (no journal file in env) keeps the pre-guard
    // contract: the turn executes unguarded, and that state is
    // announced at startup and on the workspace overview.
    const journalResolution = resolveChatRunStore();
    if (journalResolution.state === "unavailable") {
      console.error(
        `[CHAT] run journal unavailable; refusing turn ${traceId}: ${journalResolution.error instanceof Error ? journalResolution.error.message : String(journalResolution.error)}`,
      );
      return Response.json(
        {
          code: "RUN_JOURNAL_UNAVAILABLE",
          error:
            "The run journal is unavailable, so Orba cannot safely start this turn. Please retry in a moment.",
          traceId,
        },
        { status: 503 },
      );
    }
    const chatRunStore: ChatRunStore | undefined =
      journalResolution.state === "ready" ? journalResolution.store : undefined;
    const runConversationId = followUpConversationId ?? traceId;
    let museGateway: ReturnType<typeof pilotGateway> | undefined;
    let selectedMuseModel = MUSE_MODEL;
    let allowanceReached: (()=>boolean)|undefined;
    if (selector || pilotSelected(identity, followUpConversationId)) {
      if (!chatRunStore) return Response.json({ error: "Muse requires a run journal" }, { status: 503 });
      if (rawAttachments.length || body.messages.some(m =>
        !m || !["user", "assistant"].includes(m.role) || typeof m.content !== "string" ||
        m.toolCalls?.length || m.toolResults?.length || m.attachments?.length)) {
        return Response.json({ error: "Muse pilot accepts text conversations only" }, { status: 400 });
      }
      try {
        if (selector) {
          const { operatorGateway } = await import("@/lib/muse-internal");
          const result = operatorGateway(request, identity, runConversationId, agentRunId,
            runAbort.signal, resolveIntelligenceRoute(body.intelligence).selection);
          selectedMuseModel = result.modelId;
          allowanceReached = result.allowanceReached;
          museGateway = result.gateway;
        } else {
          museGateway = pilotGateway(identity, runConversationId, agentRunId, runAbort.signal);
        }
      } catch {
        return Response.json({ error: "Muse pilot unavailable" }, { status: 503 });
      }
    }
    try {
      if (chatRunStore) {
        // Run-concurrency guard (security program; spec:
        // run-concurrency-guard-SPEC.md): admission decides —
        // transactionally, inside the journal — whether this turn
        // starts, attaches to the run its clientRequestId already
        // owns, or conflicts with a different turn's active run.
        // This is the only admission path for client turns; the
        // resume driver and the permission-dispatch records write
        // to the store directly and never pass through here.
        const admission = admitRun(chatRunStore, {
          runId: agentRunId,
          traceId,
          conversationId: runConversationId,
          tenantId: verifiedTenantId,
          userId: verifiedUserId,
          clientRequestId,
        });
        if (admission.action === "conflict") {
          return Response.json(
            {
              code: "RUN_ALREADY_ACTIVE",
              runId: admission.runId,
              traceId: admission.traceId,
              startedAt: admission.startedAt,
            },
            { status: 409 },
          );
        }
        if (admission.action === "attach") {
          return attachedRunResponse(
            chatRunStore,
            { tenantId: verifiedTenantId, userId: verifiedUserId },
            runConversationId,
            admission.runId,
            admission.traceId,
          );
        }
        // "start": admitRun already inserted the run record.
      }
    } catch (journalErr: unknown) {
      // The store resolved "ready" but admission itself failed:
      // the configured journal is broken at decision time, which
      // is the same integrity failure as a construction failure
      // (GUARD-JOURNAL-DEGRADE path 2). Fail closed with the same
      // 503 instead of the pre-verdict best-effort unjournaled
      // execution. This branch is unreachable when the journal is
      // unconfigured (no store, no admission attempt).
      console.error(
        `[CHAT] run journal admission failed; refusing turn ${traceId}: ${journalErr instanceof Error ? journalErr.message : String(journalErr)}`,
      );
      return Response.json(
        {
          code: "RUN_JOURNAL_UNAVAILABLE",
          error:
            "The run journal is unavailable, so Orba cannot safely start this turn. Please retry in a moment.",
          traceId,
        },
        { status: 503 },
      );
    }
    registerRunController(agentRunId, runAbort);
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
    if (!museGateway && identity.authenticated && langdockPrimaryEnabled()) {
      const history = body.messages
        .filter(
          (m) =>
            (m.role === "user" || m.role === "assistant") &&
            typeof m.content === "string" &&
            m.content.trim(),
        )
        .map((m) => ({ role: m.role as "user" | "assistant", text: m.content as string }))
        .slice(-40);
      if (history.some((m) => m.role === "user")) {
        // Opt-in durable outcome capture (WS19 gap 57): parity with
        // the gateway path below. When the operator has enabled
        // project persistence, the image journal must open BEFORE
        // the agent or any worker executes; if the opted-in store
        // cannot be opened, the turn refuses 503 instead of running
        // without the capture the opt-in promises. The primary
        // branch never consulted the flag, so the gate silently did
        // not exist on the default path. With the flag off,
        // openImageJournal returns undefined and this branch behaves
        // exactly as before. The journal is held for the turn so
        // generated images can be retained as verified project
        // artifacts (retainPrimaryImage below) and is closed when
        // the run settles.
        let primaryJournal: ReturnType<typeof openImageJournal>;
        try {
          primaryJournal = openImageJournal({
            tenantId: verifiedTenantId,
            userId: verifiedUserId,
          });
        } catch {
          return Response.json({ error: "Project persistence unavailable" }, { status: 503 });
        }
        const routeProfile = resolveIntelligenceRoute(body.intelligence).selection.profile;
        // Cycle 103: journal the profile NOW, not at finalize — a
        // run killed mid-flight never finalizes, and the resume
        // driver needs the profile to re-drive it.
        try {
          chatRunStore?.recordProfile(agentRunId, routeProfile);
        } catch {}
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
            console.info(
              `[CHAT] run ${agentRunId} client disconnected; run continues in background`,
            );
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
                type: "tool_call_result",
                traceId,
                toolResult: {
                  toolCallId: reasoningCallId,
                  name: "reasoning",
                  success: true,
                  output: "",
                },
              } satisfies NormalizedEvent);
            };
            // Snapshot the conversation's project state so the
            // post-run technical review (in the shared delivery
            // pipeline) can tell whether this run produced a new
            // version: the pre-run delivery baseline (bridge
            // state, promoted preview, newest verified dispatch).
            const bridgeConversationId = followUpConversationId ?? traceId;
            const deliveryBaseline = captureRunDeliveryBaseline(
              { tenantId: identity.tenantId, userId: identity.userId },
              bridgeConversationId,
            );
            try {
              // Generated-image ingest: copy each image into the
              // conversation workspace (assets/generated/) the
              // moment it is generated, while its signed URL is
              // fresh. The end-of-run pass below remains as a
              // backstop for anything missed. (The 2026-12-08
              // benchmark lost all six photos when ingest waited
              // ~9 minutes for the end of the run.)
              const ingestedImages = new Set<string>();
              const ingestAttempt = async (image: {
                url: string;
                name?: string;
              }): Promise<boolean> => {
                const ingestConversation = followUpConversationId ?? traceId;
                if (!/^session_[0-9]{13}$/.test(ingestConversation)) return false;
                const rawName = (image.name ?? "generated.png").split("/").pop() ?? "generated.png";
                const safeName =
                  rawName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "generated.png";
                if (ingestedImages.has(safeName)) return true;
                // One retry after a short wait: the observed failure
                // mode is a transient dispatch clash while the agent
                // is running its own commands against the same
                // workspace (the command call fails in transport and
                // its outcome could not be confirmed).
                for (let attempt = 0; attempt < 2; attempt++) {
                  if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 5_000));
                  if (ingestedImages.has(safeName)) return true;
                  try {
                    const script = `mkdir -p assets/generated && curl -fsSL --max-time 120 '${image.url.replace(/'/g, "'\\\\''")}' -o 'assets/generated/${safeName}'`;
                    const outcome = (await callMcpExecutionTool(
                      { tenantId: identity.tenantId, userId: identity.userId },
                      "project_run_command",
                      { conversation_id: ingestConversation, argv: ["bash", "-lc", script] },
                    )) as { isError?: boolean; content?: Array<{ text?: string }> };
                    const ok = !outcome.isError;
                    if (ok) {
                      ingestedImages.add(safeName);
                      return true;
                    }
                    console.warn(
                      `[CHAT] run ${agentRunId} image ingest ${safeName} failed (attempt ${attempt + 1}): ${(outcome.content?.[0]?.text ?? "no detail").slice(0, 160)}`,
                    );
                  } catch (error) {
                    console.warn(
                      `[CHAT] run ${agentRunId} image ingest ${safeName} failed (attempt ${attempt + 1}): ${error instanceof Error ? error.message.slice(0, 160) : "unknown"}`,
                    );
                  }
                }
                return false;
              };
              // Ingests are serialized per run: firing them the
              // moment each image is generated (while the agent is
              // dispatching its own commands into the same
              // workspace) produced the transient failures above.
              let ingestChain: Promise<unknown> = Promise.resolve();
              const ingestGeneratedImage = (image: {
                url: string;
                name?: string;
              }): Promise<boolean> => {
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
              const persistChatImageForRun = async (image: {
                url: string;
                name?: string;
                mimeType?: string;
              }): Promise<void> => {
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
                console.warn(
                  `[CHAT] run ${agentRunId} durable chat persist failed for ${image.name ?? "image"}; falling back to the provider URL`,
                );
              };
              // Durable outcome capture on the primary path (WS19
              // gap 57): with project persistence opted in
              // (primaryJournal set), each generated image is also
              // retained as a verified project artifact in the
              // operator's project store — the same capture the
              // gateway path performs for its media tool results.
              // Retention is best-effort: a failure is logged, and
              // the chat-assets copy above remains the durable chat
              // record, so retention trouble never loses an image
              // and never fails the answer.
              const retainedPrimaryImages = new Set<string>();
              const retentionPromises: Array<Promise<void>> = [];
              const retainPrimaryImage = (image: {
                url: string;
                name?: string;
                mimeType?: string;
              }) => {
                if (!primaryJournal || retainedPrimaryImages.has(image.url)) return;
                retainedPrimaryImages.add(image.url);
                retentionPromises.push(
                  retainLangdockImageOutcome(
                    primaryJournal,
                    { tenantId: verifiedTenantId, userId: verifiedUserId },
                    image,
                  ).then(
                    () => undefined,
                    (error) => {
                      console.warn(
                        `[CHAT] run ${agentRunId} durable image retention failed for ${image.name ?? "image"}: ${error instanceof Error ? error.message.slice(0, 160) : "unknown"}`,
                      );
                    },
                  ),
                );
              };
              const primaryCallbacks = {
                onText: (delta: string) => {
                  try {
                    chatRunStore?.appendText(agentRunId, delta);
                  } catch {}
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
                    type: "tool_call_start",
                    traceId,
                    toolCall: {
                      id: reasoningCallId,
                      name: "reasoning",
                      arguments: {},
                      activity: { category: "planning" },
                    },
                  } satisfies NormalizedEvent);
                },
                onToolCall: (toolCall: {
                  id: string;
                  name: string;
                  arguments: Record<string, unknown>;
                }) => {
                  closeReasoningStep();
                  toolNamesById.set(toolCall.id, toolCall.name);
                  send({ type: "tool_call_start", traceId, toolCall } satisfies NormalizedEvent);
                },
                onImage: (image: { url: string; name?: string; mimeType?: string }) => {
                  void ingestGeneratedImage(image);
                  persistPromises.push(persistChatImageForRun(image));
                  retainPrimaryImage(image);
                },
                onToolResult: ({
                  toolCallId,
                  success,
                }: { toolCallId: string; success: boolean }) => {
                  toolSuccessById.set(toolCallId, success);
                  send({
                    type: "tool_call_result",
                    traceId,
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
              // Post-stream delivery pipeline (cycle 124: shared
              // with the interrupted-run resume driver, in
              // run-delivery-pipeline.ts): autonomous continuation,
              // video delivery, the bridge review, the repair /
              // final-completion / finish continuations under the
              // shared one-continuation budget, the closing
              // judgment, the wrap-up and the platform closing
              // notes. This route contributes the live presentation
              // hooks (SSE + journal notes, image markdown and
              // workspace ingest).
              const delivered = await runPostStreamDelivery({
                profile: routeProfile,
                history,
                identity: { tenantId: identity.tenantId, userId: identity.userId },
                conversationId: bridgeConversationId,
                runId: agentRunId,
                signal: runAbort.signal,
                agent,
                result,
                baseline: deliveryBaseline,
                callbacks: primaryCallbacks,
                emitNote: (note) => {
                  try {
                    chatRunStore?.appendText(agentRunId, note);
                  } catch {}
                  send({ type: "text_delta", traceId, textDelta: note } satisfies NormalizedEvent);
                },
                presentPrimaryImages: async (current) => {
                  // Agent-generated images ride the same text channel as
                  // markdown images: the chat UI renders ![alt](url) in
                  // assistant text, and the journal keeps the text, so
                  // the image shows live and after a reload. The URL is
                  // Orba's own durable asset URL whenever the
                  // generation-time persist landed (paul, 2026-12-09);
                  // the signed provider URL is only the fallback.
                  if (current.images?.length) {
                    for (const image of current.images) retainPrimaryImage(image);
                    if (persistPromises.length || retentionPromises.length) {
                      await Promise.race([
                        Promise.allSettled([...persistPromises, ...retentionPromises]),
                        new Promise((resolve) => setTimeout(resolve, 20_000)),
                      ]);
                    }
                    const markdown = current.images
                      .map(
                        (image) =>
                          `\n\n![${(image.name ?? "Generated image").replace(/[\][\n\r]/g, " ").trim() || "Generated image"}](${persistedChatImages.get(image.url) ?? image.url})`,
                      )
                      .join("");
                    try {
                      chatRunStore?.appendText(agentRunId, markdown);
                    } catch {}
                    send({
                      type: "text_delta",
                      traceId,
                      textDelta: markdown,
                    } satisfies NormalizedEvent);
                  }
                  // Orba-side ingest (paul, 2026-12-08): copy each
                  // generated image into the conversation's workspace
                  // (assets/generated/) server-side, so later turns use
                  // the local file. The signed provider URL must never
                  // travel through a model — the Bean & Leaf build lost
                  // its pastry photo because an agent could not reproduce
                  // the URL character-for-character ("Signature did not
                  // match"). Ingest failures never fail the answer.
                  if (current.images?.length) {
                    for (const image of current.images) {
                      await ingestGeneratedImage(image);
                    }
                  }
                },
                ingestResultImages: async (current) => {
                  if (current.images?.length) {
                    for (const image of current.images) {
                      retainPrimaryImage(image);
                      await ingestGeneratedImage(image);
                    }
                  }
                },
              });
              agent = delivered.agent;
              result = delivered.result;
              // Finalize the run's presentation (paul, 2026-12-08):
              // the client folds the agent's working narration into a
              // collapsible "Worked for Ns" record — with the MEASURED
              // duration of this run — and keeps only the final answer
              // as the message body.
              closeReasoningStep();
              send({
                type: "agent_activity",
                traceId,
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
                chatRunStore?.finish(
                  agentRunId,
                  runAbort.signal.aborted ? "cancelled" : "completed",
                );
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
              console.info(
                `[CHAT] run ${agentRunId} engine=langdock agent=${agent.agentId} (${agent.agentName}) model=${agent.model} textChars=${result.text.length} images=${result.images?.length ?? 0} inputTokens=${result.inputTokens ?? "?"} outputTokens=${result.outputTokens ?? "?"}${result.inputTokens === undefined && result.usageChunkKeys ? ` usageChunkKeys=[${result.usageChunkKeys.join(",")}]` : ""}${result.chunkTypes ? ` chunkTypes=[${result.chunkTypes.join(",")}]` : ""}${result.toolOutputShapes?.length ? ` toolOutputShapes=[${result.toolOutputShapes.join(",")}]` : ""}${result.toolCalls?.length ? ` tools=[${result.toolCalls.map((entry) => entry.name).join(",")}]` : ""}${result.skippedStreamLines ? ` skippedSse=${result.skippedStreamLines}` : ""} finishReason=${result.finishReason ?? "?"}`,
              );
            } catch (error) {
              const code = error instanceof Error ? error.message : "LANGDOCK_AGENT_FAILED";
              try {
                chatRunStore?.finish(agentRunId, runAbort.signal.aborted ? "cancelled" : "failed");
              } catch {}
              console.warn(`[CHAT] run ${agentRunId} engine=langdock failed: ${code}`);
              if (!runAbort.signal.aborted)
                send({
                  type: "text_delta",
                  traceId,
                  textDelta: `The ${routeProfile === "light" ? "Orba Light" : routeProfile === "max" ? "Orba Max" : routeProfile === "image" ? "Orba Image" : routeProfile === "video" ? "Orba Video" : "Orba Pro"} agent could not be reached (${code}). No fallback model was used. Please try again.`,
                } satisfies NormalizedEvent);
            }
            try {
              primaryJournal?.close();
            } catch {}
            if (!streamClosed) {
              try {
                controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              } catch {}
              try {
                controller.close();
              } catch {}
            }
          },
        });
        return new Response(stream, { headers: chatStreamHeaders });
      }
    }
    if (
      body.approvalMode !== undefined &&
      body.approvalMode !== "standard" &&
      body.approvalMode !== "read-only"
    )
      return Response.json({ error: "Invalid tool permissions mode." }, { status: 400 });
    const selectedPluginIds = parsePluginIds(body.pluginIds);
    if (!selectedPluginIds)
      return Response.json({ error: "Invalid plugin selection." }, { status: 400 });
    const grants = await chatPluginGrants(identity, agentRunId).catch(() => undefined);
    const selection = selectChatPluginGrants(
      grants ?? { apps: [], servers: [] },
      selectedPluginIds,
    );
    if (!selection) {
      return Response.json(
        {
          error: grants
            ? "A selected plugin is disconnected or no longer permitted in Chat."
            : "Could not verify the selected plugins. Try again.",
        },
        { status: grants ? 403 : 503 },
      );
    }
    // Core engine F1 caller wiring: the selected grants pass
    // through the capability router before any tool is attached.
    // A router denial removes the grant (the tool is never
    // attached and no card is issued at selection time); every
    // other outcome keeps the grant and the existing flow —
    // including this route's own selection-failure shapes above —
    // is unchanged. A routing failure falls back to the
    // unrouted selection exactly.
    const routedSelection = await routeChatPluginSelection(identity, selection, {
      conversationId: body.trace?.conversationId ?? agentRunId,
      runId: agentRunId,
      profile: selectedProfile,
    }).catch(() => selection);
    const hubTools = routedSelection.servers.flatMap(({ tools }) => tools);
    const allowedAccounts = new Map(
      routedSelection.apps.map(({ app, connectionId }) => [app, connectionId]),
    );
    const readOnly = body.approvalMode === "read-only";
    const appTool = allowedAccounts.size
      ? connectedAppTool(
          identity,
          selectedPluginIds.length > 0 || readOnly ? allowedAccounts : undefined,
        )
      : undefined;
    const backgroundMcpTool =
      identity.authenticated && !readOnly && selectedPluginIds.length === 0
        ? externalMcpJobTool(identity)
        : undefined;
    const connectionTools = [
      ...hubTools,
      ...privateWorkspaceTools(identity),
      ...acceptanceGitHubTools(identity),
    ];
    const baseCommand = projectWorkerTool(
      identity,
      agentRunId,
      body.trace?.conversationId,
      runAbort.signal,
    );
    const basePatch = projectPatchTool(
      identity,
      agentRunId,
      body.trace?.conversationId,
      runAbort.signal,
    );
    const baseWrite = projectWriteTool(
      identity,
      agentRunId,
      body.trace?.conversationId,
      runAbort.signal,
    );
    const conversation = body.trace?.conversationId;
    const existingProject = projectConversationExists(identity, conversation);
    const projectIntent = projectTaskIntent(body.messages, existingProject);
    const wantsReview = explicitlyRequiresPremiumReview(body.messages);
    const reviewConfig = process.env.ORBA_PROJECT_REVIEW_SSH_CONFIG_FILE;
    const reviewGuest =
      baseCommand &&
      !readOnly &&
      typeof conversation === "string" &&
      projectUsesReviewGuest(
        process.env.ORBA_PROJECT_WORKER_STATE_DB!,
        {
          tenant: identity.tenantId,
          owner: identity.userId,
          conversation,
        },
        Boolean(
          wantsReview &&
            projectIntent === "execute" &&
            reviewConfig &&
            process.env.ORBA_PROJECT_VISUAL_REVIEW_ENABLED === "true",
        ),
      );
    const projectSignal = museGateway ? runAbort.signal : request.signal;
    const isolatedCommand = reviewGuest
      ? reviewConfig
        ? projectWorkerTool(identity, agentRunId, conversation, projectSignal, {
            ...process.env,
            ORBA_PROJECT_WORKER_SSH_CONFIG_FILE: reviewConfig,
          })
        : undefined
      : baseCommand;
    const projectTask =
      projectIntent === "execute" && (!isolatedCommand || readOnly) ? "unavailable" : projectIntent;
    const projectTools =
      projectTask === "execute" && isolatedCommand && typeof conversation === "string"
        ? managedProjectTools(isolatedCommand, identity, conversation, agentRunId, projectSignal, {
            required: wantsReview || Boolean(reviewGuest),
            sshConfig: reviewGuest ? reviewConfig : undefined,
            photography: explicitlyRequiresProjectPhotography(body.messages),
          })
        : [];
    if (projectTools.length && !readOnly) {
      const specialistTool = formFoldSpecialistTool(
        identity,
        body.messages.at(-1),
        agentRunId,
        request.signal,
      );
      if (specialistTool) projectTools.push(specialistTool);
      // General specialist execution, beside the benchmark hook above: the
      // factory returns no tools unless execution is enabled, the caller is
      // the configured specialist owner, and the runtime has the service.
      const writeFile = projectTools.find((tool) => tool.definition.name === "project_write_file");
      if (writeFile) {
        projectTools.push(
          ...specialistExecutionTools({
            identity,
            conversation,
            run: agentRunId,
            signal: request.signal,
            writeFile,
            dbPath: process.env.ORBA_PROJECT_WORKER_STATE_DB!,
            photographyRequired: explicitlyRequiresProjectPhotography(body.messages),
            sshConfig: reviewGuest ? reviewConfig : undefined,
            budget: {
              maxSpecialistCalls: resolveIntelligenceRoute(body.intelligence).budgets
                .maxSpecialistCalls,
            },
          }),
        );
      }
    }
    if (projectTools.length && !readOnly) {
      // The native patch tool belongs in managed projects as much as in
      // plain workspaces: the workflow gate and the execution policy
      // both direct the model to it for edits, but it was only added
      // on the non-project branch, so project runs met "not
      // registered" (staging, 2026-12-08).
      const projectPatch = projectPatchTool(
        identity,
        agentRunId,
        conversation,
        runAbort.signal,
        reviewGuest && reviewConfig
          ? { ...process.env, ORBA_PROJECT_WORKER_SSH_CONFIG_FILE: reviewConfig }
          : process.env,
      );
      if (projectPatch) projectTools.push(projectPatch);
    }
    if (projectTools.length) connectionTools.push(...projectTools);
    else if (isolatedCommand && !projectTask) {
      connectionTools.push(isolatedCommand);
      if (basePatch) connectionTools.push(basePatch);
      // Cycle 144: the whole-file write tool rides beside the
      // patch tool on this branch. The managed-project branch
      // above is NOT given this one: managedProjectTools
      // already registers its own project_write_file, and two
      // tools under one name would collide.
      if (baseWrite) connectionTools.push(baseWrite);
    }
    if (appTool) connectionTools.push(appTool);
    // Social publishing (TIER_2_PUBLISH, SOCIAL-DESIGN §3):
    // a sibling of the read tool, never part of it. Social
    // accounts are not read-app accounts, so this is gated on
    // authentication + connector configuration inside the
    // factory, not on allowedAccounts — and never offered in
    // read-only mode.
    const publishTool =
      identity.authenticated && !readOnly ? socialPublishTool(identity) : undefined;
    if (publishTool) connectionTools.push(publishTool);
    // Desktop computer-use bridge (core engine slice 5): the
    // run path onto /api/desktop/bridge/*. Creation is a
    // capability-router decision inside the tool — a denial or
    // an unregistered/unconnected desktop creates nothing and
    // is reported as such. Same assembly gate as the publish
    // tool: authenticated, never in read-only mode.
    const bridgeTool =
      identity.authenticated && !readOnly
        ? desktopBridgeTool(identity, {
            conversationId: body.trace?.conversationId ?? agentRunId,
            runId: agentRunId,
            profile: selectedProfile,
          })
        : undefined;
    if (bridgeTool) connectionTools.push(bridgeTool);
    if (backgroundMcpTool) connectionTools.push(backgroundMcpTool);
    // The isolated pilot exposes only native project operations and private
    // snapshot delivery. Never attach social publishing, paid media or connectors.
    if (museGateway) {
      const allowed = new Set(["project_list_files", "project_read_file", "project_write_file",
        "project_patch_file", "project_run_command", "project_validate", "project_visual_review", "project_publish"]);
      for (const list of [connectionTools, projectTools]) {
        for (let i = list.length - 1; i >= 0; i--) {
          if (!allowed.has(list[i].definition.name) ||
              (selector && (readOnly || !projectTools.includes(list[i])))) {
            list.splice(i, 1);
          }
        }
      }
    }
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
        ...(museGateway ? [] : ["media_image_generate", "job_manager"]),
        ...connectionTools.map((tool) => tool.definition.name),
      ],
    });
    for (const tool of connectionTools) registry.registerTool(tool);
    const skillFile = skillsDatabasePath();
    const installedSkills = loadChatSkills(identity, body.messages);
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
      const workerEnv =
        reviewGuest && reviewConfig
          ? { ...process.env, ORBA_PROJECT_WORKER_SSH_CONFIG_FILE: reviewConfig }
          : process.env;
      workerCapabilitySummary = await getWorkerCapabilities(
        workerEnv,
        identity.tenantId,
        request.signal,
      )
        .then(summarizeWorkerCapabilities)
        .catch(() => undefined);
    }
    const orchestrator = new AgentOrchestrator({
      ...(museGateway ? { gateway: museGateway } : {}),
      registry,
      readOnly,
      projectTask,
      existingProject,
      inspectInlineSite: Boolean(selector && museGateway),
      installedSkills,
      // The intelligence profile's step budget IS the run's iteration
      // budget (Light 12, Pro 40, Max 120). Until 2026-12-07 the route
      // never passed it, so every run silently inherited the
      // orchestrator's default of 12 and multi-step engineering runs
      // died mid-task with no message once the model spent its turns.
      maxIterations: resolveIntelligenceRoute(body.intelligence).budgets.maxSteps,
      signal: runAbort.signal,
      planStore,
      workerCapabilitySummary,
      onSkillActivation: skillFile
        ? (skill, phase) =>
            recordSkillActivation(
              skillFile,
              { tenant: verifiedTenantId, user: verifiedUserId },
              {
                id: skill.id,
                name: skill.name,
                version: skill.version,
                ownership: skill.ownership,
                sha256: skill.sha256,
                traceId,
                runId: agentRunId,
                phase,
              },
            )
        : undefined,
      scopedToolNames: (projectTask === "execute" ? projectTools : connectionTools).map(
        (tool) => tool.definition.name,
      ),
    });
    const hydratedMessages: ChatCompletionRequest["messages"] = museGateway
      ? body.messages.map(({ role, content }) => ({ role, content }))
      : [...body.messages];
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
        modelId: museGateway ? selectedMuseModel : r.diagnostics.modelId,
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
      ...(museGateway ? { stream: true } : body),
      messages: hydratedMessages,
      // Orba Intelligence Family: on IONOS-only deployments the resolved
      // profile pins its IONOS model (the gateway honors a pinned IONOS
      // model as the sole eligible model for the request). On mixed
      // deployments automatic routing stays in charge and the profile
      // governs budgets, delegation and diagnostics via trace.
      modelId: museGateway || process.env.ORBA_IONOS_ONLY === "true" ? intelligenceRoute.modelId : "auto",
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
        let museFailed = false;
        for await (const event of orchestrator.executeAgentLoop(fullRequest)) {
          if (museGateway && event.type === "error") museFailed = true;
          if (event.type === "thinking_delta") continue;
          if (event.type === "tool_call_result" && event.toolResult?.name) {
            const exitCode = (event.toolResult.metadata as { exitCode?: unknown } | undefined)
              ?.exitCode;
            toolTrace.push({
              name: event.toolResult.name,
              success: event.toolResult.success === true,
              ...(typeof exitCode === "number" || exitCode === null ? { exitCode } : {}),
            });
          }
          let published: NormalizedEvent = event;
          if (event.type==="error" && event.error && allowanceReached?.()) {
            published={...event,error:{...event.error,message:"Muse usage or capacity limit reached. Try again later. Your selected model has not changed."}};
          }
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
          if (
            event.type === "text_delta" &&
            typeof (event as { textDelta?: unknown }).textDelta === "string"
          ) {
            try {
              chatRunStore?.appendText(agentRunId, (event as { textDelta: string }).textDelta);
            } catch {}
          }
          publish(`data: ${JSON.stringify(published)}\n\n`);
        }
        try {
          chatRunStore?.finish(agentRunId, runAbort.signal.aborted ? "cancelled" : museFailed ? "failed" : "completed");
          try {
            chatRunStore?.recordTrace(agentRunId, {
              profile: intelligenceRoute.profile,
              model: intelligenceRoute.modelId,
              reasoning: intelligenceRoute.reasoning,
              tools: toolTrace,
            });
          } catch {}
          const record = chatRunStore
            ?.listForConversation(
              followUpConversationId ?? traceId,
              verifiedTenantId,
              verifiedUserId,
            )
            .find((r) => r.runId === agentRunId);
          console.info(
            `[CHAT] run ${agentRunId} finished status=${record?.status ?? "unjournaled"} textChars=${record?.text.length ?? 0} tools=[${toolTrace.map((t) => `${t.name}:${t.success ? "ok" : "FAIL"}`).join(" ")}]`,
          );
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

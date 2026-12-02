import { connectedAppTool } from "@/lib/managed-apps";
import { officeFileTool } from "@/lib/office-file";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { containedArtifactPath } from "@/lib/artifact-path";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { accountUsage } from "@/lib/billing/usage";
import { getWebHubRuntime } from "@/lib/mcp-hub/runtime";
import { getMediaJobStore } from "@/lib/media-jobs/store";
import {
  MEDIA_TOOL_NAMES,
  openImageJournal,
  persistVerifiedImageOutcome,
} from "@/lib/projects/image-journal";
import { ToolRegistry, ToolRouter } from "@orbaagent/agent-runtime";
import { AgentOrchestrator } from "@orbaagent/orchestrator";
import type { ChatCompletionRequest, NormalizedEvent } from "@orbaagent/shared";

// Mutable tool discovery state is request-scoped, not shared across callers.

export const maxDuration = 600;

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as ChatCompletionRequest;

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
    const metered = identity.billingAccess === "allowed";
    if (metered && JSON.stringify(body.messages).length > 96_000)
      return Response.json({ code: "INPUT_TOO_LARGE" }, { status: 413 });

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
    // The HTTP app has no verified per-caller computer worker yet. Do not expose
    // host shell/filesystem/browser/database/Git execution through this surface.
    // Preserve the existing media backend and authenticated artifact workflows.
    const agentRunId = `run_${randomUUID()}`;
    // Fixed server-owned agent identity. Never accept an agent ID or grants from the request.
    const hubTools =
      identity.authenticated && process.env.ORBA_MCP_HUB_ENABLED === "true"
        ? getWebHubRuntime().hub.toolsForAgent({
            tenantId: verifiedTenantId,
            userId: verifiedUserId,
            agentId: "orba-web-chat",
            agentRunId,
          })
        : [];
    const appTool = identity.authenticated ? connectedAppTool(identity) : undefined;
    const webTools = [
      ...hubTools,
      ...(appTool ? [appTool] : []),
      ...(identity.authenticated ? [officeFileTool] : []),
    ];
    const registry = new ToolRegistry({
      allowedToolNames: [
        "task_plan",
        "task_step",
        "task_complete",
        "tools_search",
        "capabilities_inspect",
        "artifact_list",
        "artifact_read",
        "media_image_generate",
        ...(metered ? [] : ["media_video_generate"]),
        ...webTools.map((tool) => tool.definition.name),
      ],
    });
    for (const tool of webTools) registry.registerTool(tool);
    const orchestrator = metered
      ? new AgentOrchestrator({
          registry,
          maxIterations: identity.entitlements?.plan === "pro" ? 6 : 4,
          router: new ToolRouter({
            registry,
            authorizeExecution: async (name) => {
              if (name !== "media_image_generate") return null;
              try {
                const usage = await accountUsage(verifiedUserId, "image");
                return usage.allowed ? null : "Image allowance or access has ended.";
              } catch {
                return "Image usage is temporarily unavailable.";
              }
            },
          }),
        })
      : new AgentOrchestrator({ registry });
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

    const fullRequest: ChatCompletionRequest = {
      ...body,
      messages: hydratedMessages,
      modelId: "auto", // Always enforce automatic intelligence routing
      ...(metered ? { maxTokens: 2000 } : {}),
      trace: {
        traceId,
        tenantId: verifiedTenantId,
        userId: verifiedUserId,
        conversationId: body.trace?.conversationId || "default-conversation",
        agentRunId,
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
    const scope = { tenantId: verifiedTenantId, userId: verifiedUserId };
    if (metered) {
      try {
        const usage = await accountUsage(verifiedUserId, "run");
        if (!usage.allowed) {
          journal?.close();
          const code = usage.resetsAt ? "USAGE_LIMIT_REACHED" : "SUBSCRIPTION_REQUIRED";
          return Response.json(
            { code, resetsAt: usage.resetsAt },
            { status: usage.resetsAt ? 429 : 402 },
          );
        }
      } catch {
        journal?.close();
        return Response.json({ code: "BILLING_UNAVAILABLE" }, { status: 503 });
      }
    }

    // ------------------------------------------------------------------
    // Streaming is decoupled from processing. The orchestrator loop below
    // runs to completion even if the browser goes away: a client disconnect
    // only stops *publishing* events. Accepted media jobs keep being
    // consumed, verified, retained in Projects and journaled, so the result
    // can be recovered through GET /api/media/jobs.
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

    const drain = async () => {
      // Keepalive comment lines every 3 seconds so proxies/browsers keep the stream open.
      const heartbeat = setInterval(() => publish(": keepalive\n\n"), 3000);
      try {
        for await (const event of orchestrator.executeAgentLoop(fullRequest)) {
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
          publish(`data: ${JSON.stringify(published)}\n\n`);
        }
        publish("data: [DONE]\n\n");
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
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
        // Browser closed the connection (e.g. iOS idle timeout on a weak link).
        // Do NOT cancel generation: mark the trace as disconnected so the
        // journal reflects why no client consumed the result.
        clientGone = true;
        try {
          jobStore?.markClientDisconnected(traceId);
        } catch {}
        console.info(`[CHAT] client disconnected during ${traceId}; processing continues detached`);
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        // Disable proxy buffering for SSE (Nginx/Traefik)
        "X-Accel-Buffering": "no",
        // Prevent Next/edge runtimes from attempting compression on streamed body
        "Content-Encoding": "identity",
      },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return Response.json({ error: msg }, { status: 500 });
  }
}

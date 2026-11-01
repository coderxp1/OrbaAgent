import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { containedArtifactPath } from "@/lib/artifact-path";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { getWebHubRuntime } from "@/lib/mcp-hub/runtime";
import {
  MEDIA_TOOL_NAMES,
  openImageJournal,
  persistVerifiedImageOutcome,
} from "@/lib/projects/image-journal";
import { ToolRegistry } from "@orbaagent/agent-runtime";
import { AgentOrchestrator } from "@orbaagent/orchestrator";
import type { ChatCompletionRequest } from "@orbaagent/shared";

// Mutable tool discovery state is request-scoped, not shared across callers.

export const maxDuration = 600;

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as ChatCompletionRequest;

    if (!body.messages || !Array.isArray(body.messages)) {
      return Response.json({ error: "Missing messages array" }, { status: 400 });
    }

    const traceId = `trace_${randomUUID()}`;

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
        "media_video_generate",
        ...hubTools.map((tool) => tool.definition.name),
      ],
    });
    for (const tool of hubTools) registry.registerTool(tool);
    const orchestrator = new AgentOrchestrator({ registry });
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

    // Establish Server-Sent Events stream with buffering disabled for proxies
    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        // Send keepalive comment lines every 3 seconds to prevent proxy / browser timeout on long generations
        const heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {}
        }, 3000);

        try {
          for await (const event of orchestrator.executeAgentLoop(fullRequest)) {
            let published = event;
            if (
              journal &&
              event.type === "tool_call_result" &&
              event.toolResult?.name !== undefined &&
              MEDIA_TOOL_NAMES.has(event.toolResult.name) &&
              event.toolResult.success
            ) {
              // Retain the verified media bytes as a project artifact. A result that
              // cannot be retained (e.g. the verifier rejected it) is still reported to
              // the user, flagged as not retained, instead of aborting the whole stream.
              try {
                const provenance = await persistVerifiedImageOutcome(
                  journal,
                  { tenantId: verifiedTenantId, userId: verifiedUserId },
                  event.toolResult,
                );
                published = {
                  ...event,
                  toolResult: {
                    ...event.toolResult,
                    metadata: { ...event.toolResult.metadata, ...provenance, retained: true },
                  },
                };
              } catch (retainErr: unknown) {
                const reason = retainErr instanceof Error ? retainErr.message : String(retainErr);
                console.warn(
                  `[CHAT] media artifact not retained (${event.toolResult.name}): ${reason}`,
                );
                published = {
                  ...event,
                  toolResult: {
                    ...event.toolResult,
                    metadata: {
                      ...event.toolResult.metadata,
                      retained: false,
                      retainError: reason,
                    },
                  },
                };
              }
            }
            const payload = `data: ${JSON.stringify(published)}\n\n`;
            controller.enqueue(encoder.encode(payload));
          }
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const errPayload = `data: ${JSON.stringify({
            type: "error",
            traceId,
            error: { code: "stream_error", message: msg, retryable: true },
          })}\n\n`;
          controller.enqueue(encoder.encode(errPayload));
        } finally {
          journal?.close();
          clearInterval(heartbeat);
          controller.close();
        }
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

import { createPublicHttpsPost, HubError, StreamableMcpClient } from "@orbaagent/agent-runtime";
import type { MediaJobScope } from "@orbaagent/agent-runtime/durable-media-jobs";
import { getMediaJobStore } from "./store";
import { langdockVideoAuthorization } from "./langdock-video-preflight";
import { prepareLangdockVideo } from "./langdock-video";

const endpoint = "https://api.langdock.com/mcp";
const specialistId = "d0c7c080-ca1e-4dbe-b51e-752431462aaa";
const approvalId = "orba-video-studio-acceptance-render";
export const approvedVideoRequest = "Generate a professional 30-second vertical promotional video introducing Orba, an autonomous AI workspace for building software, creating content and automating tasks. Include professional narration, background music and cinematic visuals.";

const brief = [
  "Submit exactly one render using the HeyGen Create video agent action in Video Agent Standard mode.",
  "Create a premium 30-second, 9:16 commercial for Orba, targeting 1080 × 1920.",
  "Use professional English narration, cinematic background music, and the website www.orbaagent.dev.",
  "Introduce Orba as an autonomous AI workspace for building software, creating content, and automating tasks.",
  "Do not upload assets, use Seedance, retry submission, or poll for status.",
  "Return immediately with one JSON object: {session_id, video_id}. Use null for an unavailable ID.",
  "If the action fails, return one JSON object with the actual provider error_code and error_message.",
].join("\n");

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

export async function submitApprovedVideo(scope: MediaJobScope, requestId: string | null, conversationId: string | null) {
  const store = getMediaJobStore();
  if (!store) return "The video job journal is unavailable. Orba did not submit a render.";
  const [existing] = store.findForOwner(scope, { traceId: approvalId });
  if (existing) return `This one-render approval has already been used. Video job: ${existing.jobId}.`;

  const authorization = await langdockVideoAuthorization();
  const client = new StreamableMcpClient(
    endpoint, createPublicHttpsPost([endpoint], 100_000, 256_000),
    async () => ({ Authorization: authorization }),
  );
  try {
    await client.connect();
    // The journal's unique tenant/trace/tool-call index consumes this approval
    // atomically before transmission, including across workers and restarts.
    let job;
    try {
      job = prepareLangdockVideo(store, {
        ...scope, requestId, conversationId, traceId: approvalId, toolCallId: approvalId,
        arguments: { prompt: approvedVideoRequest },
      });
    } catch (error) {
      if (store.findForOwner(scope, { traceId: approvalId }).length)
        return "This one-render approval has already been used.";
      throw error;
    }

    try {
      const response = await client.callTool("ask_agent", { agentId: specialistId, prompt: brief });
      const reply = response.content.filter(item => item.type === "text").map(item => item.text).join("\n");
      let receipt: Record<string, unknown> | undefined;
      try { receipt = JSON.parse(reply.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, "")); } catch {}
      const sessionId = !response.isError && identifier(receipt?.session_id);
      const videoId = !response.isError && identifier(receipt?.video_id);
      if (sessionId) store.recordLangdockVideoSession(scope, job.jobId, sessionId);
      if (videoId) store.recordLangdockVideoReceipt(scope, job.jobId, videoId);
      if (sessionId || videoId)
        return `Video Studio returned a HeyGen receipt. Orba saved video job ${job.jobId} and is awaiting a verified provider status.`;

      const providerDetail = (typeof receipt?.error_message === "string" ? receipt.error_message : reply)
        .slice(0, 1600)
        .replace(/https?:\/\/\S+|(?:bearer|api[_ -]?key|token)\s*[:=]?\s*\S+/gi, "[redacted]");
      const message = providerDetail || "Langdock returned no verifiable HeyGen receipt.";
      store.fail(job.jobId, { code: "LANGDOCK_VIDEO_UNVERIFIED", message });
      return `Orba could not verify a render receipt. Job ${job.jobId} requires reconciliation. No retry was sent. Provider response: ${message}`;
    } catch (error) {
      const code = error instanceof HubError ? error.code : "UNCONFIRMED_SUBMISSION";
      return `Video Studio submission outcome is unknown (${code}). Job ${job.jobId} requires reconciliation. No retry was sent.`;
    }
  } finally {
    await client.disconnect();
  }
}

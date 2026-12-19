import { StreamableMcpClient, createPublicHttpsPost } from "@orbaagent/agent-runtime";
import type {
  CompleteMediaJobInput,
  MediaJob,
  MediaJobScope,
  MediaJobStore,
} from "@orbaagent/agent-runtime/durable-media-jobs";
import {
  type VerifiedSession,
  type VerifiedStatus,
  reconcileLangdockVideo,
} from "./langdock-video";
import { type LangdockVideoIngestDeps, ingestLangdockVideo } from "./langdock-video-ingest";
import {
  langdockVideoAuthorization,
  langdockVideoStatusAgentPinnedId,
} from "./langdock-video-preflight";

export { langdockVideoStatusAgentPinnedId } from "./langdock-video-preflight";

/**
 * Read-only provider status for Langdock/HeyGen video jobs.
 *
 * The Langdock MCP surface has no standalone polling tool, so status is read
 * through ask_agent — the same transport as the submission — but addressed
 * to a SEPARATE, dedicated read-only status agent, never to the Video Studio
 * submission agent. The enforcement is platform-level, not prompt wording:
 * the status agent's Langdock toolset contains only the HeyGen "Get video
 * agent session" and "Get video" actions. The create and upload actions do
 * not exist in that agent's configuration, so no status turn can create,
 * resubmit, retry a submission, or upload an asset. The brief below asks for
 * one JSON object; it is the reply contract, not the guarantee.
 *
 * The status agent is PINNED in code to the one approved agent
 * (langdockVideoStatusAgentPinnedId below), whose Langdock toolset was
 * verified in the Langdock UI on 2026-12-06 to contain only the two read
 * actions (the other 151 HeyGen tools disabled). The environment variable
 * ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID must name exactly that pinned agent:
 * it is a deployment confirmation, not a free choice. The readers fail
 * closed — unset, the submission agent, or ANY other ID all throw
 * LANGDOCK_VIDEO_STATUS_AGENT_NOT_CONFIGURED before any MCP call is made,
 * which leaves the durable job open for a later reconciliation. There is
 * no fallback to the submission agent.
 *
 * The agent's reply is untrusted evidence: it is parsed as one JSON object,
 * its identifiers are validated, provider failures surface with their
 * provider code, and anything ambiguous throws — which likewise leaves the
 * durable job open.
 */

const endpoint = "https://api.langdock.com/mcp";
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The Video Studio submission agent (see langdock-video-dispatch.ts). The
 * status readers must never address it: its toolset includes the paid
 * Create video agent action.
 */
export const langdockVideoSubmissionAgentId = "d0c7c080-ca1e-4dbe-b51e-752431462aaa";

/**
 * The one approved read-only status agent ("Orba Video Studio Status"),
 * pinned 2026-12-06. Its published toolset — verified in the Langdock UI,
 * because the API does not expose agent toolsets — enables only the HeyGen
 * "Get video agent session" and "Get video" actions; the other 151 HeyGen
 * tools are disabled. Status reads may address this agent and no other.
 * The constant itself lives in langdock-video-preflight.ts (which also
 * verifies the agent is discoverable through the workspace credential).
 */

export class LangdockVideoStatusError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "LangdockVideoStatusError";
  }
}

/**
 * Resolve the dedicated read-only status agent ID. An explicit value (tests)
 * wins over the environment; both are validated identically against the
 * pinned approved agent. Throws a configuration error when the configured
 * ID is unset or is anything other than the pinned agent — including the
 * submission agent — before any MCP call exists.
 */
export function langdockVideoStatusAgentId(explicit?: string): string {
  const configured = (explicit ?? process.env.ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID)?.trim();
  if (!configured)
    throw new LangdockVideoStatusError(
      "LANGDOCK_VIDEO_STATUS_AGENT_NOT_CONFIGURED",
      "ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID is not set. Video status reads require the dedicated read-only status agent and never fall back to the Video Studio submission agent.",
    );
  if (configured === langdockVideoSubmissionAgentId)
    throw new LangdockVideoStatusError(
      "LANGDOCK_VIDEO_STATUS_AGENT_NOT_CONFIGURED",
      "ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID names the Video Studio submission agent. Video status reads require the separate read-only status agent, whose toolset contains no creation actions.",
    );
  if (configured !== langdockVideoStatusAgentPinnedId)
    throw new LangdockVideoStatusError(
      "LANGDOCK_VIDEO_STATUS_AGENT_NOT_CONFIGURED",
      "ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID does not name the pinned approved read-only status agent. Status reads are pinned to that one agent; any other ID fails closed.",
    );
  return configured;
}

/** One ask_agent round trip against the configured status agent. Injectable for tests. */
export type AskVideoStatusAgent = (
  agentId: string,
  prompt: string,
) => Promise<{ isError: boolean; text: string }>;

export const askVideoStatusAgent: AskVideoStatusAgent = async (agentId, prompt) => {
  const authorization = await langdockVideoAuthorization();
  const client = new StreamableMcpClient(
    endpoint,
    createPublicHttpsPost([endpoint], 100_000, 256_000),
    async () => ({ Authorization: authorization }),
  );
  try {
    await client.connect();
    const response = await client.callTool("ask_agent", { agentId, prompt });
    return {
      isError: Boolean(response.isError),
      text: response.content
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("\n"),
    };
  } finally {
    await client.disconnect();
  }
};

export interface LangdockVideoReaderDeps {
  ask?: AskVideoStatusAgent;
  /** Explicit status agent ID; defaults to ORBA_LANGDOCK_VIDEO_STATUS_AGENT_ID. */
  agentId?: string;
  ingest?: (
    scope: MediaJobScope,
    job: MediaJob,
    videoId: string,
    sourceUrl: string,
  ) => Promise<CompleteMediaJobInput>;
  ingestDeps?: LangdockVideoIngestDeps;
}

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && idPattern.test(value) ? value : undefined;
}

/**
 * Provider-reported progress, when the reply carries it: a finite number
 * (or numeric string) in 0-100. Anything else is treated as absent so older
 * or partial replies keep working unchanged.
 */
function progressValue(value: unknown): number | undefined {
  const numeric =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(numeric)) return undefined;
  return Math.max(0, Math.min(100, Math.round(numeric)));
}

function redact(text: string): string {
  return text
    .slice(0, 1600)
    .replace(/https?:\/\/\S+|(?:bearer|api[_ -]?key|token)\s*[:=]?\s*\S+/gi, "[redacted]");
}

function parseAgentReply(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(
      text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ""),
    );
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Throw the provider's own failure, with its code, when the agent reports one. */
function providerFailure(receipt: Record<string, unknown> | undefined, replyText: string): void {
  const code = typeof receipt?.error_code === "string" ? receipt.error_code : undefined;
  const message = typeof receipt?.error_message === "string" ? receipt.error_message : undefined;
  if (!code && !message) return;
  throw new LangdockVideoStatusError(
    code && /^[A-Za-z0-9_.:-]{1,64}$/.test(code) ? code : "PROVIDER_ERROR",
    redact(message ?? replyText) || "The video provider reported an error.",
  );
}

async function askReceipt(
  ask: AskVideoStatusAgent,
  agentId: string,
  prompt: string,
  failureCode: string,
): Promise<Record<string, unknown>> {
  const response = await ask(agentId, prompt);
  const receipt = parseAgentReply(response.text);
  if (response.isError)
    throw new LangdockVideoStatusError(
      failureCode,
      redact(response.text) || "The video status agent returned an error.",
    );
  providerFailure(receipt, response.text);
  if (!receipt)
    throw new LangdockVideoStatusError(
      "LANGDOCK_VIDEO_STATUS_UNVERIFIED",
      "The video status agent returned no verifiable status object.",
    );
  return receipt;
}

const sessionBrief = (sessionId: string) =>
  [
    "Read-only status lookup. Do not create, submit, retry or upload anything, and do not call any action other than the one named here.",
    `Call only the HeyGen "Get video agent session" action for session ID "${sessionId}".`,
    "Return exactly one JSON object and nothing else:",
    `{"session_id":"${sessionId}","state":"pending" | "failed" | "waiting_for_input" | "video_assigned","video_id":<the assigned video ID, or null>,"progress":<render progress 0-100 if the provider reports it, or null>}`,
    'Use "video_assigned" only when the session has produced a video ID, and then include that ID as video_id.',
    'If the action fails, return exactly {"error_code":"<provider error code>","error_message":"<provider error message>"}.',
  ].join("\n");

export function createLangdockSessionReader(
  deps: LangdockVideoReaderDeps = {},
): (sessionId: string) => Promise<VerifiedSession> {
  const ask = deps.ask ?? askVideoStatusAgent;
  return async (sessionId) => {
    const agentId = langdockVideoStatusAgentId(deps.agentId);
    const receipt = await askReceipt(
      ask,
      agentId,
      sessionBrief(sessionId),
      "LANGDOCK_SESSION_LOOKUP_FAILED",
    );
    const reported = receipt.session_id;
    if (reported !== undefined && typeof reported !== "string")
      throw new LangdockVideoStatusError(
        "LANGDOCK_VIDEO_STATUS_UNVERIFIED",
        "The video status agent returned an unusable session ID.",
      );
    const session = identifier(reported) ?? sessionId;
    const videoId = identifier(receipt.video_id);
    switch (
      String(receipt.state ?? "")
        .trim()
        .toLowerCase()
    ) {
      case "pending":
      case "processing":
      case "running":
      case "queued":
      case "in_progress":
        return { sessionId: session, state: "pending", progress: progressValue(receipt.progress) };
      case "failed":
      case "error":
        return { sessionId: session, state: "failed" };
      case "waiting_for_input":
      case "waiting":
      case "paused":
        return { sessionId: session, state: "waiting_for_input" };
      case "video_assigned":
      case "completed":
      case "complete":
      case "succeeded":
        if (!videoId)
          throw new LangdockVideoStatusError(
            "LANGDOCK_VIDEO_STATUS_UNVERIFIED",
            "The video status agent reported an assigned video without a video ID.",
          );
        return { sessionId: session, state: "video_assigned", videoId };
      default:
        throw new LangdockVideoStatusError(
          "LANGDOCK_VIDEO_STATUS_UNVERIFIED",
          "The video status agent returned an unknown session state.",
        );
    }
  };
}

const statusBrief = (videoId: string) =>
  [
    "Read-only status lookup. Do not create, submit, retry or upload anything, and do not call any action other than the one named here.",
    `Call only the HeyGen "Get video" action for video ID "${videoId}".`,
    "Return exactly one JSON object and nothing else:",
    `{"video_id":"${videoId}","status":"<the provider status, verbatim>","video_url":<the completed MP4 URL, or null>,"progress":<render progress 0-100 if the provider reports it, or null>}`,
    "Include video_url only when the provider reports the video as completed.",
    'If the action fails, return exactly {"error_code":"<provider error code>","error_message":"<provider error message>"}.',
  ].join("\n");

export function createLangdockStatusReader(
  scope: MediaJobScope,
  job: MediaJob,
  deps: LangdockVideoReaderDeps = {},
): (providerJobId: string) => Promise<VerifiedStatus> {
  const ask = deps.ask ?? askVideoStatusAgent;
  const ingest =
    deps.ingest ??
    ((s: MediaJobScope, j: MediaJob, videoId: string, sourceUrl: string) =>
      ingestLangdockVideo(s, j, videoId, sourceUrl, deps.ingestDeps));
  return async (videoId) => {
    const agentId = langdockVideoStatusAgentId(deps.agentId);
    const receipt = await askReceipt(
      ask,
      agentId,
      statusBrief(videoId),
      "LANGDOCK_VIDEO_LOOKUP_FAILED",
    );
    const reported = receipt.video_id;
    if (reported !== undefined && typeof reported !== "string")
      throw new LangdockVideoStatusError(
        "LANGDOCK_VIDEO_STATUS_UNVERIFIED",
        "The video status agent returned an unusable video ID.",
      );
    const statusId = identifier(reported) ?? videoId;
    switch (
      String(receipt.status ?? "")
        .trim()
        .toLowerCase()
    ) {
      case "failed":
      case "failure":
      case "error":
      case "errored":
      case "rejected":
        return { jobId: statusId, state: "failed" };
      case "queued":
      case "pending":
      case "waiting":
      case "draft":
      case "created":
        return { jobId: statusId, state: "queued", progress: progressValue(receipt.progress) };
      case "processing":
      case "running":
      case "generating":
      case "in_progress":
      case "in-progress":
      case "rendering":
        return { jobId: statusId, state: "running", progress: progressValue(receipt.progress) };
      case "completed":
      case "complete":
      case "succeeded":
      case "success":
      case "done":
      case "finished": {
        const sourceUrl = typeof receipt.video_url === "string" ? receipt.video_url : "";
        if (!sourceUrl.startsWith("https://"))
          throw new LangdockVideoStatusError(
            "LANGDOCK_VIDEO_STATUS_UNVERIFIED",
            "The video status agent reported a completed video without an MP4 URL.",
          );
        const delivery = await ingest(scope, job, videoId, sourceUrl);
        return { jobId: statusId, state: "completed", delivery };
      }
      default:
        throw new LangdockVideoStatusError(
          "LANGDOCK_VIDEO_STATUS_UNVERIFIED",
          "The video status agent returned an unknown video status.",
        );
    }
  };
}

/** Reconcile one Langdock video job through the production readers. */
export async function reconcileLangdockVideoJob(
  store: MediaJobStore,
  scope: MediaJobScope,
  job: MediaJob,
  deps: LangdockVideoReaderDeps = {},
) {
  return reconcileLangdockVideo(
    store,
    scope,
    job.jobId,
    createLangdockStatusReader(scope, job, deps),
    createLangdockSessionReader(deps),
  );
}

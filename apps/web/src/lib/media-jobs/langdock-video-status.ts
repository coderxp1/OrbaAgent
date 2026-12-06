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
import { langdockVideoAuthorization } from "./langdock-video-preflight";

/**
 * Read-only provider status for Langdock/HeyGen video jobs.
 *
 * The Langdock MCP surface has no standalone polling tool, so status is read
 * through the same published Video Studio agent as the submission, with a
 * brief that names exactly one read-only HeyGen action and forbids every
 * other. The agent's reply is untrusted evidence: it is parsed as one JSON
 * object, its identifiers are validated, and provider failures surface with
 * their provider code. Anything ambiguous throws, which leaves the durable
 * job open for a later reconciliation — a status read never resubmits,
 * retries a submission, or uploads an asset.
 */

const endpoint = "https://api.langdock.com/mcp";
const specialistId = "d0c7c080-ca1e-4dbe-b51e-752431462aaa";
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;

export class LangdockVideoStatusError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "LangdockVideoStatusError";
  }
}

/** One ask_agent round trip against the Video Studio agent. Injectable for tests. */
export type AskVideoStudio = (prompt: string) => Promise<{ isError: boolean; text: string }>;

export const askVideoStudio: AskVideoStudio = async (prompt) => {
  const authorization = await langdockVideoAuthorization();
  const client = new StreamableMcpClient(
    endpoint,
    createPublicHttpsPost([endpoint], 100_000, 256_000),
    async () => ({ Authorization: authorization }),
  );
  try {
    await client.connect();
    const response = await client.callTool("ask_agent", { agentId: specialistId, prompt });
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
  ask?: AskVideoStudio;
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
  ask: AskVideoStudio,
  prompt: string,
  failureCode: string,
): Promise<Record<string, unknown>> {
  const response = await ask(prompt);
  const receipt = parseAgentReply(response.text);
  if (response.isError)
    throw new LangdockVideoStatusError(
      failureCode,
      redact(response.text) || "The Video Studio agent returned an error.",
    );
  providerFailure(receipt, response.text);
  if (!receipt)
    throw new LangdockVideoStatusError(
      "LANGDOCK_VIDEO_STATUS_UNVERIFIED",
      "The Video Studio agent returned no verifiable status object.",
    );
  return receipt;
}

const sessionBrief = (sessionId: string) =>
  [
    "Read-only status lookup. Do not create, submit, retry or upload anything, and do not call any action other than the one named here.",
    `Call only the HeyGen "Get video agent session" action for session ID "${sessionId}".`,
    "Return exactly one JSON object and nothing else:",
    `{"session_id":"${sessionId}","state":"pending" | "failed" | "waiting_for_input" | "video_assigned","video_id":<the assigned video ID, or null>}`,
    'Use "video_assigned" only when the session has produced a video ID, and then include that ID as video_id.',
    'If the action fails, return exactly {"error_code":"<provider error code>","error_message":"<provider error message>"}.',
  ].join("\n");

export function createLangdockSessionReader(
  ask: AskVideoStudio = askVideoStudio,
): (sessionId: string) => Promise<VerifiedSession> {
  return async (sessionId) => {
    const receipt = await askReceipt(
      ask,
      sessionBrief(sessionId),
      "LANGDOCK_SESSION_LOOKUP_FAILED",
    );
    const reported = receipt.session_id;
    if (reported !== undefined && typeof reported !== "string")
      throw new LangdockVideoStatusError(
        "LANGDOCK_VIDEO_STATUS_UNVERIFIED",
        "The Video Studio agent returned an unusable session ID.",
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
        return { sessionId: session, state: "pending" };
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
            "The Video Studio agent reported an assigned video without a video ID.",
          );
        return { sessionId: session, state: "video_assigned", videoId };
      default:
        throw new LangdockVideoStatusError(
          "LANGDOCK_VIDEO_STATUS_UNVERIFIED",
          "The Video Studio agent returned an unknown session state.",
        );
    }
  };
}

const statusBrief = (videoId: string) =>
  [
    "Read-only status lookup. Do not create, submit, retry or upload anything, and do not call any action other than the one named here.",
    `Call only the HeyGen "Get video" action for video ID "${videoId}".`,
    "Return exactly one JSON object and nothing else:",
    `{"video_id":"${videoId}","status":"<the provider status, verbatim>","video_url":<the completed MP4 URL, or null>}`,
    "Include video_url only when the provider reports the video as completed.",
    'If the action fails, return exactly {"error_code":"<provider error code>","error_message":"<provider error message>"}.',
  ].join("\n");

export function createLangdockStatusReader(
  scope: MediaJobScope,
  job: MediaJob,
  deps: LangdockVideoReaderDeps = {},
): (providerJobId: string) => Promise<VerifiedStatus> {
  const ask = deps.ask ?? askVideoStudio;
  const ingest =
    deps.ingest ??
    ((s: MediaJobScope, j: MediaJob, videoId: string, sourceUrl: string) =>
      ingestLangdockVideo(s, j, videoId, sourceUrl, deps.ingestDeps));
  return async (videoId) => {
    const receipt = await askReceipt(ask, statusBrief(videoId), "LANGDOCK_VIDEO_LOOKUP_FAILED");
    const reported = receipt.video_id;
    if (reported !== undefined && typeof reported !== "string")
      throw new LangdockVideoStatusError(
        "LANGDOCK_VIDEO_STATUS_UNVERIFIED",
        "The Video Studio agent returned an unusable video ID.",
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
        return { jobId: statusId, state: "queued" };
      case "processing":
      case "running":
      case "generating":
      case "in_progress":
      case "in-progress":
      case "rendering":
        return { jobId: statusId, state: "running" };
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
            "The Video Studio agent reported a completed video without an MP4 URL.",
          );
        const delivery = await ingest(scope, job, videoId, sourceUrl);
        return { jobId: statusId, state: "completed", delivery };
      }
      default:
        throw new LangdockVideoStatusError(
          "LANGDOCK_VIDEO_STATUS_UNVERIFIED",
          "The Video Studio agent returned an unknown video status.",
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
    createLangdockSessionReader(deps.ask),
  );
}

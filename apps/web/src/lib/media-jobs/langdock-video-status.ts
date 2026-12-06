import type {
  CompleteMediaJobInput,
  MediaJob,
  MediaJobScope,
  MediaJobStore,
} from "@orbaagent/agent-runtime/durable-media-jobs";
import {
  type HeyGenStatusClient,
  HeyGenStatusError,
  heyGenStatusClient,
} from "./heygen-status-client";
import {
  type VerifiedSession,
  type VerifiedStatus,
  reconcileLangdockVideo,
} from "./langdock-video";
import { type LangdockVideoIngestDeps, ingestLangdockVideo } from "./langdock-video-ingest";

/**
 * Read-only provider status for Langdock/HeyGen video jobs.
 *
 * Status is read directly from HeyGen's MCP through the dedicated client in
 * heygen-status-client.ts, whose callable tool set is a hard-coded allowlist
 * of exactly two read tools (`get_video_agent_session`, `get_video`) enforced
 * before any network call. No agent turn, no prompt, and no model chooses
 * tools on this path, and creation tools are unreachable from it, so a status
 * read cannot create, resubmit, retry a submission, or upload an asset. The
 * provider's reply is untrusted evidence: identifiers are validated, state
 * vocabulary is mapped defensively, provider failures surface with their
 * provider code, and anything ambiguous throws — which leaves the durable
 * job open for a later reconciliation.
 */

const idPattern = /^[A-Za-z0-9_-]{1,128}$/;

/** Status-path failures carry a stable machine-readable code. */
export { HeyGenStatusError as LangdockVideoStatusError };

export interface LangdockVideoReaderDeps {
  heygen?: HeyGenStatusClient;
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

function unverified(message: string): HeyGenStatusError {
  return new HeyGenStatusError("LANGDOCK_VIDEO_STATUS_UNVERIFIED", message);
}

/** The video ID a session record reports, across the provider's field shapes. */
function assignedVideoId(record: Record<string, unknown>): string | undefined {
  const direct = identifier(record.video_id) ?? identifier(record.videoId);
  if (direct) return direct;
  for (const list of [record.video_ids, record.videos]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const found =
        identifier(entry) ??
        (entry && typeof entry === "object"
          ? (identifier((entry as Record<string, unknown>).video_id) ??
            identifier((entry as Record<string, unknown>).id))
          : undefined);
      if (found) return found;
    }
  }
  return undefined;
}

export function createLangdockSessionReader(
  heygen: HeyGenStatusClient = heyGenStatusClient,
): (sessionId: string) => Promise<VerifiedSession> {
  return async (sessionId) => {
    const record = await heygen.readSession(sessionId);
    const reported = record.session_id ?? record.id;
    if (reported !== undefined && typeof reported !== "string")
      throw unverified("HeyGen returned an unusable session ID.");
    const session = identifier(reported) ?? sessionId;
    switch (
      String(record.status ?? record.state ?? "")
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
      case "succeeded": {
        const videoId = assignedVideoId(record);
        if (!videoId) throw unverified("HeyGen reported an assigned video without a video ID.");
        return { sessionId: session, state: "video_assigned", videoId };
      }
      default:
        throw unverified("HeyGen returned an unknown session state.");
    }
  };
}

/** The completed MP4 URL a video record reports, or undefined. */
function completedVideoUrl(record: Record<string, unknown>): string | undefined {
  for (const field of [record.video_url, record.download_url]) {
    if (typeof field === "string" && field.startsWith("https://")) return field;
  }
  const generic = record.url;
  if (
    typeof generic === "string" &&
    generic.startsWith("https://") &&
    /\.mp4(?:[?#]|$)/i.test(generic)
  )
    return generic;
  return undefined;
}

export function createLangdockStatusReader(
  scope: MediaJobScope,
  job: MediaJob,
  deps: LangdockVideoReaderDeps = {},
): (providerJobId: string) => Promise<VerifiedStatus> {
  const heygen = deps.heygen ?? heyGenStatusClient;
  const ingest =
    deps.ingest ??
    ((s: MediaJobScope, j: MediaJob, videoId: string, sourceUrl: string) =>
      ingestLangdockVideo(s, j, videoId, sourceUrl, deps.ingestDeps));
  return async (videoId) => {
    const record = await heygen.readVideo(videoId);
    const reported = record.video_id ?? record.id;
    if (reported !== undefined && typeof reported !== "string")
      throw unverified("HeyGen returned an unusable video ID.");
    const statusId = identifier(reported) ?? videoId;
    switch (
      String(record.status ?? record.state ?? "")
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
        const sourceUrl = completedVideoUrl(record);
        if (!sourceUrl) throw unverified("HeyGen reported a completed video without an MP4 URL.");
        const delivery = await ingest(scope, job, videoId, sourceUrl);
        return { jobId: statusId, state: "completed", delivery };
      }
      default:
        throw unverified("HeyGen returned an unknown video status.");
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
    createLangdockSessionReader(deps.heygen),
  );
}

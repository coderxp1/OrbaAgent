import {
  type CompleteMediaJobInput,
  type CreateMediaJobInput,
  LANGDOCK_VIDEO_PROVIDER,
  type MediaJobScope,
  type MediaJobStore,
} from "@orbaagent/agent-runtime/durable-media-jobs";

const recoveryLeaseMs = 2 * 60_000;
const heyGenStatusIntervalMs = 30_000;
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * A Langdock submission that produced no provider session or video ID
 * within this window can never be reconciled: the submission round trip
 * is bounded by the MCP transport (100s per POST), so once the window
 * passes no receipt can still arrive, and without an ID no status read
 * is possible. Past it the job is closed truthfully as unconfirmed
 * instead of reporting as rendering forever.
 */
export const UNCONFIRMED_SUBMISSION_EXPIRY_MS = 15 * 60_000;

export function prepareLangdockVideo(
  store: MediaJobStore,
  input: Omit<CreateMediaJobInput, "provider" | "toolName">,
) {
  return store.create({
    ...input,
    provider: LANGDOCK_VIDEO_PROVIDER,
    toolName: "media_video_generate",
  });
}

export type VerifiedStatus =
  | { jobId: string; state: "queued" | "running"; progress?: number }
  | { jobId: string; state: "failed" }
  | { jobId: string; state: "completed"; delivery: CompleteMediaJobInput };

export type VerifiedSession =
  | {
      sessionId: string;
      state: "pending" | "failed" | "waiting_for_input";
      /** Provider-reported render progress (0-100), when the session read carries it. */
      progress?: number;
    }
  | { sessionId: string; state: "video_assigned"; videoId: string };

export async function reconcileLangdockVideo(
  store: MediaJobStore,
  owner: MediaJobScope,
  jobId: string,
  readOnlyStatus: (providerJobId: string) => Promise<VerifiedStatus>,
  readOnlySession?: (sessionId: string) => Promise<VerifiedSession>,
) {
  const [job] = store.findForOwner(owner, { jobId });
  if (!job || job.provider !== LANGDOCK_VIDEO_PROVIDER) return undefined;
  if (!["running", "interrupted"].includes(job.status)) return job;
  const videoId = job.workerJobId;
  const sessionId = job.providerSessionId;
  if (!videoId && !sessionId) {
    // Untrackable: the submission attempt ended without any provider
    // handle (e.g. a transport failure in the submission call). No
    // receipt can be recorded after the fact and no status read is
    // possible, so once the expiry window has passed the only truthful
    // move left is a terminal one — the job must not sit in a
    // non-terminal state forever, reported as still rendering.
    if (Date.now() - job.createdAt >= UNCONFIRMED_SUBMISSION_EXPIRY_MS) {
      if (
        store.failIfOpen(job.jobId, {
          code: "SUBMISSION_UNCONFIRMED",
          message:
            "The video submission was never confirmed: the provider returned no session or video reference, so the render cannot be tracked or recovered. The job has been closed without a result.",
        })
      ) {
        store.recordJobEvent({
          jobId: job.jobId,
          eventType: "failed",
          detail: { errorCode: "SUBMISSION_UNCONFIRMED", source: "expiry" },
        });
      }
      return store.get(job.jobId) ?? job;
    }
    return job;
  }
  if (
    videoId
      ? !idPattern.test(videoId)
      : !readOnlySession || !sessionId || !idPattern.test(sessionId)
  )
    return job;
  if (!store.claimRecovery(job.jobId, recoveryLeaseMs, heyGenStatusIntervalMs)) return job;

  try {
    if (!videoId && sessionId && readOnlySession) {
      const session = await readOnlySession(sessionId);
      if (session.sessionId !== sessionId) throw new Error("HeyGen session ID mismatch");
      if (session.state === "failed" || session.state === "waiting_for_input") {
        const failed = store.fail(job.jobId, {
          code: "PROVIDER_VIDEO_SESSION_STOPPED",
          message:
            session.state === "failed"
              ? "HeyGen reported a failed video session."
              : "HeyGen paused for input. The one-shot pilot cannot submit another turn.",
        });
        store.recordJobEvent({
          jobId: job.jobId,
          eventType: "failed",
          detail: { errorCode: "PROVIDER_VIDEO_SESSION_STOPPED", source: "session" },
        });
        return failed;
      }
      if (
        session.state === "video_assigned" &&
        !store.recordLangdockVideoReceipt(owner, job.jobId, session.videoId)
      )
        throw new Error("HeyGen session returned an invalid or conflicting video ID");
      if (session.state === "pending" && session.progress !== undefined)
        store.recordProgress(job.jobId, session.progress);
      return store.get(job.jobId) ?? job;
    }
    if (!videoId) return job;
    const status = await readOnlyStatus(videoId);
    if (status.jobId !== videoId) throw new Error("Langdock video status ID mismatch");
    if (status.state === "failed") {
      const failed = store.fail(job.jobId, {
        code: "PROVIDER_VIDEO_FAILED",
        message: "The video provider reported a failed render.",
      });
      store.recordJobEvent({
        jobId: job.jobId,
        eventType: "failed",
        detail: { errorCode: "PROVIDER_VIDEO_FAILED", source: "video" },
      });
      return failed;
    }
    if (status.state !== "completed") {
      if (status.progress !== undefined) store.recordProgress(job.jobId, status.progress);
      return store.get(job.jobId) ?? job;
    }
    const delivery = status.delivery;
    if (
      !delivery.verified ||
      !delivery.retained ||
      delivery.finalized !== true ||
      delivery.artifact.mediaType !== "video/mp4" ||
      !delivery.artifact.url.startsWith(`/api/artifacts/${encodeURIComponent(owner.tenantId)}/`) ||
      !/^[a-f0-9]{64}$/.test(delivery.artifact.sha256 ?? "") ||
      !delivery.artifact.bytes ||
      delivery.artifact.bytes < 1
    )
      throw new Error("Langdock video has no verified owner artifact");
    const completed = store.complete(job.jobId, {
      ...delivery,
      provider: LANGDOCK_VIDEO_PROVIDER,
      workerJobId: videoId,
      result: {
        toolCallId: job.toolCallId,
        name: job.toolName,
        success: true,
        output: JSON.stringify({ artifactUrl: delivery.artifact.url, mediaType: "video/mp4" }),
        metadata: {
          artifactUrl: delivery.artifact.url,
          mediaType: "video/mp4",
          status: "COMPLETED",
          verified: true,
          sha256: delivery.artifact.sha256,
        },
      },
    });
    store.recordJobEvent({
      jobId: job.jobId,
      eventType: "completed",
      durationSeconds: delivery.durationSeconds ?? null,
      artifactBytes: delivery.artifact.bytes ?? null,
    });
    return completed;
  } finally {
    store.releaseRecoveryClaim(job.jobId);
  }
}

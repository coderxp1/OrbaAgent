import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { containedArtifactPath } from "@/lib/artifact-path";
import { uploadBaseDir } from "@/lib/media";
import { openImageJournal, persistVerifiedImageOutcome } from "@/lib/projects/image-journal";
import { finalizeDeliveredVideo } from "@orbaagent/agent-runtime/media-video-finalize";
import type { MediaJob, MediaJobStore } from "./store";

export interface MediaJobScope {
  tenantId: string;
  userId: string;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
/** How long the owning process may take to finalise a delivered job before recovery takes over. */
export const FINALIZE_GRACE_MS = 5 * 60_000;
/** A recovery claim older than this is treated as abandoned (process died mid-finalization). */
export const RECOVERY_CLAIM_STALE_MS = 10 * 60_000;
/**
 * An interrupted job with no delivery older than this can never recover:
 * the process that owned the tool call is gone, media executions are
 * bounded far below this window (the video delegation timeout is 20
 * minutes), and the worker's only way back into the journal is the
 * delivery itself. Past it the job is closed truthfully instead of
 * remaining non-terminal — reported as in progress — forever.
 */
export const UNDELIVERED_JOB_EXPIRY_MS = 2 * 60 * 60_000;

function artifactParts(
  url: string,
): { tenant: string; bundle: string; parts: string[] } | undefined {
  if (!url.startsWith("/api/artifacts/")) return undefined;
  const segments = url
    .slice("/api/artifacts/".length)
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent);
  const [tenant, bundle, ...parts] = segments;
  if (!tenant || !bundle || parts.length === 0) return undefined;
  return { tenant, bundle, parts };
}

async function readTenantArtifact(
  url: string,
  tenantId: string,
): Promise<{ bytes: Buffer; bundle: string } | { error: "scope" } | { error: "missing" }> {
  const located = artifactParts(url);
  if (!located || located.tenant !== tenantId) return { error: "scope" };
  try {
    const file = await containedArtifactPath(uploadBaseDir(), located.tenant, [
      located.bundle,
      ...located.parts,
    ]);
    return { bytes: await readFile(file), bundle: located.bundle };
  } catch {
    return { error: "missing" };
  }
}

/**
 * A job whose owning web process died (`interrupted`) or that only has the raw
 * worker delivery (`delivered`) is still recoverable: the bytes were ingested
 * through the authenticated internal channel. Recovery runs the *same*
 * post-delivery pipeline as a normally completed tool call:
 *
 *   1. verify the raw delivery against the digest recorded at ingest,
 *   2. (video) audiovisual finalization: ambience/music/voice, duration and
 *      dimension synchronization, optional logo; placed in the owner's tenant,
 *   3. post-delivery verification of the final artifact,
 *   4. retention in the owner's Projects,
 *   5. completion of the job with the final artifact and the worker-reported model.
 *
 * Nothing here resubmits work to the provider. Concurrent polls are serialized
 * through an atomic claim so the pipeline runs once per job.
 */
export async function reconcileRecoverableJob(
  store: MediaJobStore,
  job: MediaJob,
  scope: MediaJobScope,
): Promise<MediaJob> {
  if (job.tenantId !== scope.tenantId || job.userId !== scope.userId) return job;
  if (job.status !== "delivered" && job.status !== "interrupted") return job;
  if (!job.rawArtifact) {
    // Nothing was ever delivered, so there are no bytes to recover. An
    // interrupted job can still be rescued by a late worker delivery
    // (linkDelivered accepts open jobs), but past the expiry window
    // that delivery is not coming: close the job truthfully rather
    // than leaving it non-terminal forever.
    if (
      job.status === "interrupted" &&
      Date.now() - job.createdAt >= UNDELIVERED_JOB_EXPIRY_MS &&
      store.failIfOpen(job.jobId, {
        code: "DELIVERY_NEVER_ARRIVED",
        message:
          "The media worker never delivered a result for this job, and the process that owned the request is gone. The job has been closed without an artifact.",
      })
    )
      return store.get(job.jobId) ?? job;
    return job;
  }
  // A delivery owned by this very process is normally finalised by the chat
  // loop within moments (audio mux, verification, retention). Only take over
  // when that owner is gone (other instance) or has clearly stalled.
  if (
    job.status === "delivered" &&
    job.serverInstance === store.serverInstance &&
    Date.now() - (job.deliveredAt ?? job.updatedAt) < FINALIZE_GRACE_MS
  )
    return job;
  if (!store.claimRecovery(job.jobId, RECOVERY_CLAIM_STALE_MS)) {
    // Another poll/process is finalizing this job right now.
    return store.get(job.jobId) ?? job;
  }

  const raw = await readTenantArtifact(job.rawArtifact.url, job.tenantId);
  if ("error" in raw) {
    if (raw.error === "scope") {
      return store.fail(job.jobId, {
        code: "ARTIFACT_SCOPE_MISMATCH",
        message: "Delivered artifact is outside the job's tenant",
      });
    }
    // Bytes not on disk (yet). Leave the job as is; a later poll may succeed.
    store.releaseRecoveryClaim(job.jobId);
    return job;
  }
  const rawDigest = sha256(raw.bytes);
  if (job.rawArtifact.sha256 && job.rawArtifact.sha256 !== rawDigest) {
    return store.fail(job.jobId, {
      code: "ARTIFACT_MISMATCH",
      message: "Delivered artifact bytes do not match the ingest digest",
    });
  }

  // Final artifact: for videos run the shared finalization pipeline; images are
  // delivered by the worker in their final form (the tool only verifies them).
  let finalUrl = job.rawArtifact.url;
  let finalSha = rawDigest;
  let finalBytes: number | undefined = raw.bytes.length;
  let finalized = true;
  let extraMetadata: Record<string, unknown> = {};
  let verification: Record<string, unknown> = { verified: true, sha256: rawDigest };
  const prompt =
    job.prompt ?? (typeof job.arguments.prompt === "string" ? job.arguments.prompt : "");
  if (job.kind === "video") {
    try {
      const result = await finalizeDeliveredVideo({
        rawArtifactUrl: job.rawArtifact.url,
        tenantId: job.tenantId,
        bundle: raw.bundle,
        prompt,
        args: job.arguments,
        logoArtifactUrl:
          typeof job.arguments.logo_url === "string" ? (job.arguments.logo_url as string) : null,
        rawSha256: rawDigest,
      });
      if (!result.verification.verified && result.verification.retrievable === false) {
        return store.fail(job.jobId, {
          code: "VERIFICATION_FAILED",
          message: `Video recovered, but verification failed (${
            result.verification.error || "Artifact unretrievable"
          }).`,
        });
      }
      finalUrl = result.artifactUrl;
      finalSha = result.sha256 ?? rawDigest;
      finalBytes = undefined;
      finalized = result.finalized;
      extraMetadata = {
        ...result.metadata,
        resolution: `${result.plan.targetWidth}x${result.plan.targetHeight}`,
        aspectRatio: result.plan.isVertical
          ? "9:16"
          : `${result.plan.targetWidth}:${result.plan.targetHeight}`,
        isVertical: result.plan.isVertical,
        duration: result.plan.requestedDuration,
        hasAudio: Boolean(result.metadata.hasAudio),
        ...(result.finalizeError ? { finalizeError: result.finalizeError } : {}),
      };
      verification = result.verification as unknown as Record<string, unknown>;
      if (finalUrl !== job.rawArtifact.url) {
        const finalFile = await readTenantArtifact(finalUrl, job.tenantId);
        if (!("error" in finalFile)) finalBytes = finalFile.bytes.length;
      }
    } catch (error) {
      // Finalization infrastructure failure (e.g. ffmpeg missing): keep the
      // verified raw clip rather than losing the delivery, and say so.
      finalized = false;
      extraMetadata = {
        finalizeError: error instanceof Error ? error.message : String(error),
      };
      console.warn(`[MEDIA JOBS] finalization failed for ${job.jobId}; delivering raw clip`, error);
    }
  }

  const model = job.model ?? (typeof job.arguments.model === "string" ? job.arguments.model : null);
  const output = {
    status: "COMPLETED",
    jobId: job.workerJobId,
    artifactUrl: finalUrl,
    markdown:
      job.kind === "video"
        ? `[View Generated Video](${finalUrl})`
        : `![Generated image](${finalUrl})`,
    delivered: true,
    recovered: true,
    finalized,
    ...(job.kind === "video"
      ? {
          duration: extraMetadata.duration,
          resolution: extraMetadata.resolution,
          aspectRatio: extraMetadata.aspectRatio,
          hasAudio: extraMetadata.hasAudio,
        }
      : {}),
  };
  const metadata: Record<string, unknown> = {
    status: "COMPLETED",
    artifactUrl: finalUrl,
    provider: job.provider,
    model,
    verification,
    recovered: true,
    recoveryState: job.recoveryState,
    finalized,
    ...extraMetadata,
  };

  let retained = false;
  let provenance: Record<string, string> | undefined;
  const journal = openImageJournal(scope);
  if (journal) {
    try {
      provenance = await persistVerifiedImageOutcome(journal, scope, {
        name: job.toolName,
        success: true,
        toolCallId: job.toolCallId,
        output: JSON.stringify(output),
        metadata: {
          ...metadata,
          verification: { ...verification, verified: true, sha256: finalSha },
        },
      });
      retained = true;
    } catch (error) {
      console.warn(
        `[MEDIA JOBS] recovered artifact not retained for ${job.jobId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      journal.close();
    }
  }
  return store.complete(job.jobId, {
    artifact: {
      url: finalUrl,
      sha256: finalSha,
      bytes: finalBytes,
      mediaType: job.rawArtifact.mediaType,
    },
    verified: true,
    retained,
    finalized,
    model,
    workerJobId: job.workerJobId,
    provenance,
    result: {
      toolCallId: job.toolCallId,
      name: job.toolName,
      success: true,
      output: JSON.stringify(output),
      metadata: { ...metadata, retained, ...(provenance ?? {}) },
    },
  });
}

/** Client-facing projection. Never exposes server instance or tenant internals. */
export function serializeMediaJob(job: MediaJob) {
  const terminal = job.status === "completed" || job.status === "failed";
  const toolResult =
    job.result ??
    (job.status === "failed"
      ? {
          toolCallId: job.toolCallId,
          name: job.toolName,
          success: false,
          output: "",
          error: job.errorMessage ?? "Media generation failed",
          metadata: { status: "FAILED", errorCode: job.errorCode ?? undefined },
        }
      : null);
  return {
    jobId: job.jobId,
    traceId: job.traceId,
    requestId: job.requestId,
    toolCallId: job.toolCallId,
    toolName: job.toolName,
    kind: job.kind,
    status: job.status,
    /** Provider-reported render progress (0-100); null when not reported. */
    progress: job.progress ?? null,
    terminal,
    recoveryState: job.recoveryState,
    prompt: job.prompt,
    provider: job.provider,
    model: job.model,
    workerJobId: job.workerJobId,
    createdAt: new Date(job.createdAt).toISOString(),
    updatedAt: new Date(job.updatedAt).toISOString(),
    completedAt: job.completedAt ? new Date(job.completedAt).toISOString() : null,
    artifact: job.artifact
      ? {
          url: job.artifact.url,
          sha256: job.artifact.sha256 ?? null,
          bytes: job.artifact.bytes ?? null,
          mediaType: job.artifact.mediaType ?? null,
          verified: job.verified,
          retained: job.retained,
          finalized: job.finalized,
          projectId: job.provenance.projectId ?? null,
        }
      : null,
    error: job.errorCode ? { code: job.errorCode, message: job.errorMessage ?? "" } : null,
    toolCall: { id: job.toolCallId, name: job.toolName, arguments: job.arguments },
    toolResult,
  };
}

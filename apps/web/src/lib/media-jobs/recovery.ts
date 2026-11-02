import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { containedArtifactPath } from "@/lib/artifact-path";
import { uploadBaseDir } from "@/lib/media";
import { openImageJournal, persistVerifiedImageOutcome } from "@/lib/projects/image-journal";
import type { MediaJob, MediaJobStore } from "./store";

export interface MediaJobScope {
  tenantId: string;
  userId: string;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
/** How long the owning process may take to finalise a delivered job before recovery takes over. */
export const FINALIZE_GRACE_MS = 5 * 60_000;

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

/**
 * A job whose owning web process died (`interrupted`) or that only has the raw
 * worker delivery (`delivered`) is still recoverable: the bytes were ingested
 * through the authenticated internal channel. Verify them against the digest
 * recorded at ingest, retain them in the owner's Projects (when persistence is
 * enabled) and mark the job completed with `finalized=false` so the client can
 * show the clip. Nothing here resubmits work to the provider.
 */
export async function reconcileRecoverableJob(
  store: MediaJobStore,
  job: MediaJob,
  scope: MediaJobScope,
): Promise<MediaJob> {
  if (job.tenantId !== scope.tenantId || job.userId !== scope.userId) return job;
  if (job.status !== "delivered" && job.status !== "interrupted") return job;
  if (!job.rawArtifact) return job;
  // A delivery owned by this very process is normally finalised by the chat
  // loop within moments (audio mux, verification, retention). Only take over
  // when that owner is gone (other instance) or has clearly stalled.
  if (
    job.status === "delivered" &&
    job.serverInstance === store.serverInstance &&
    Date.now() - (job.deliveredAt ?? job.updatedAt) < FINALIZE_GRACE_MS
  )
    return job;
  const located = artifactParts(job.rawArtifact.url);
  if (!located || located.tenant !== job.tenantId) {
    return store.fail(job.jobId, {
      code: "ARTIFACT_SCOPE_MISMATCH",
      message: "Delivered artifact is outside the job's tenant",
    });
  }
  let bytes: Buffer;
  try {
    const file = await containedArtifactPath(uploadBaseDir(), located.tenant, [
      located.bundle,
      ...located.parts,
    ]);
    bytes = await readFile(file);
  } catch {
    // Bytes not on disk (yet). Leave the job as is; a later poll may succeed.
    return job;
  }
  const digest = sha256(bytes);
  if (job.rawArtifact.sha256 && job.rawArtifact.sha256 !== digest) {
    return store.fail(job.jobId, {
      code: "ARTIFACT_MISMATCH",
      message: "Delivered artifact bytes do not match the ingest digest",
    });
  }
  let retained = false;
  let provenance: Record<string, string> | undefined;
  const journal = openImageJournal(scope);
  if (journal) {
    try {
      provenance = await persistVerifiedImageOutcome(journal, scope, {
        name: job.toolName,
        success: true,
        toolCallId: job.toolCallId,
        output: JSON.stringify({ artifactUrl: job.rawArtifact.url }),
        metadata: { verification: { verified: true, sha256: digest } },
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
      url: job.rawArtifact.url,
      sha256: digest,
      bytes: bytes.length,
      mediaType: job.rawArtifact.mediaType,
    },
    verified: true,
    retained,
    finalized: false,
    workerJobId: job.workerJobId,
    provenance,
    result: {
      toolCallId: job.toolCallId,
      name: job.toolName,
      success: true,
      output: JSON.stringify({
        status: "COMPLETED",
        jobId: job.workerJobId,
        artifactUrl: job.rawArtifact.url,
        delivered: true,
        recovered: true,
        finalized: false,
      }),
      metadata: {
        status: "COMPLETED",
        artifactUrl: job.rawArtifact.url,
        verification: { verified: true, sha256: digest },
        retained,
        recovered: true,
        finalized: false,
        ...(provenance ?? {}),
      },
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

import {createHash, randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import path from "node:path";
import {LANGDOCK_VIDEO_PROVIDER} from "@orbaagent/agent-runtime/durable-media-jobs";
import type {ToolExecutionContext} from "@orbaagent/agent-runtime";
import {hasFeature, resolveWithinBase, type CallerIdentity} from "@orbaagent/shared";
import {forwardImport, type ImportOwner} from "./project-worker-import";
import {getMediaJobStore} from "./media-jobs/store";
import {
  langdockGeneralEnabledForTenant,
  parseVideoRequest,
  submitGeneralVideo,
  videoRequestFingerprint,
} from "./media-jobs/langdock-video-general";

export function projectVideoEnabled(identity: CallerIdentity) {
  return process.env.ORBA_PROJECT_VIDEO_ENABLED === "true" &&
    hasFeature(identity.entitlements, "media.video.generate");
}

const ARTIFACT_PREFIX = "/api/artifacts/";
const VIDEO_MAX = 24 * 1024 * 1024;
const CHUNK = 768 * 1024;

/** Read a delivered media artifact's bytes from the local upload
 * store with the same tenant containment the image path enforces. */
async function resolveArtifactBytes(artifact: string, tenant: string): Promise<Buffer> {
  const rel = artifact.slice(artifact.indexOf(ARTIFACT_PREFIX) + ARTIFACT_PREFIX.length).split("?")[0];
  const segments = rel.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  if (segments.length < 3) throw new Error("Artifact URL is incomplete");
  if (segments[0] !== tenant) throw new Error("Artifact belongs to another workspace");
  if (segments.some((s) => s === "." || s === ".." || s.includes("/") || s.includes("\\")))
    throw new Error("Artifact URL contains an invalid path segment");
  const baseDir = process.env.ORBA_UPLOAD_DIR || path.join(process.cwd(), ".uploads");
  const localPath = resolveWithinBase(path.join(baseDir, tenant), segments.slice(1));
  const bytes = await readFile(localPath);
  if (bytes.length > VIDEO_MAX) throw new Error("Generated video exceeds its transfer limit");
  return bytes;
}

export type ProjectVideoOutcome =
  | {kind: "installed"; path: string; sha256: string; size: number; checkpoint: string}
  | {kind: "submitted"; message: string}
  | {kind: "refused"; message: string};

/**
 * Project video through Orba's approved video architecture ONLY:
 * HeyGen via the Langdock Video Studio integration (paul, 2026-12-08).
 * The former GPU-worker dispatch (Wan 2.2 / LTX-2.3 / Skyreels) was
 * removed from Orba; this function never contacts a GPU worker.
 *
 * Outcomes, all reported truthfully to the caller:
 * - "installed": an identical request already completed in this
 *   conversation and its verified MP4 artifact is installed into the
 *   project under assets/ (digest-bound path, hash re-verified here).
 * - "submitted": the request was journaled and submitted to Video
 *   Studio through the same generalized path ordinary chat uses
 *   (per-request approval record, duplicate prevention, daily limit).
 *   The finished video is delivered in this conversation by the
 *   existing follow-up machinery; NO project asset exists yet.
 * - "refused": this deployment's video mode does not admit project
 *   submissions (e.g. the one-render pilot), or the journal is
 *   unavailable. No render was submitted.
 */
export async function generateProjectVideo(
  prompt: string, context: ToolExecutionContext,
  scope: ImportOwner, current: {project: string; id: string}, signal: AbortSignal, sshConfig?: string,
): Promise<ProjectVideoOutcome> {
  signal.throwIfAborted();
  const store = getMediaJobStore();
  if (!store)
    return {kind: "refused", message: "The video job journal is unavailable, so Orba did not submit a video render."};
  const owner = {tenantId: scope.tenant, userId: scope.owner};
  const params = parseVideoRequest(prompt);
  const fingerprint = videoRequestFingerprint(params);
  const conversationId = typeof context.conversationId === "string" ? context.conversationId : null;

  if (conversationId) {
    const completed = store
      .findForConversation(owner, conversationId)
      .find((job) =>
        job.provider === LANGDOCK_VIDEO_PROVIDER &&
        job.status === "completed" &&
        job.arguments?.requestFingerprint === fingerprint &&
        typeof job.artifact?.url === "string");
    if (completed?.artifact) {
      const bytes = await resolveArtifactBytes(completed.artifact.url, scope.tenant);
      if (completed.artifact.sha256 &&
          createHash("sha256").update(bytes).digest("hex") !== completed.artifact.sha256)
        throw new Error("Video integrity check failed");
      const installed = await installProjectVideoBytes(bytes, scope, current, signal, sshConfig);
      return {kind: "installed", ...installed};
    }
  }

  if (process.env.ORBA_LANGDOCK_VIDEO_PILOT === "general" && langdockGeneralEnabledForTenant(scope.tenant)) {
    const message = await submitGeneralVideo(store, owner, {
      requestId: typeof context.agentRunId === "string" ? context.agentRunId : null,
      conversationId,
      traceId: typeof context.agentRunId === "string" ? context.agentRunId : randomUUID(),
      params,
    });
    return {kind: "submitted", message};
  }

  return {
    kind: "refused",
    message:
      "Video for projects is generated by the HeyGen Video Studio (Langdock) integration. " +
      "This deployment's video mode does not admit project video submissions, so no render was submitted. " +
      "Build the page with a generated poster image instead, or request the video in ordinary chat where the Video Studio path applies.",
  };
}

/** Chunked install: the worker assembles the clip from bounded
 * chunks and only the verified finish lands it in the project. */
export async function installProjectVideoBytes(
  bytes: Buffer, scope: ImportOwner, current: {project: string; id: string}, signal: AbortSignal, sshConfig?: string,
) {
  signal.throwIfAborted();
  if (bytes.length < 16 || bytes.length > VIDEO_MAX || bytes.toString("ascii", 4, 8) !== "ftyp")
    throw new Error("Video provenance unavailable");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const transfer = {id: randomUUID(), project: current.project, total: bytes.length, digest};
  let offset = 0;
  while (offset < bytes.length) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + CHUNK));
    const receipt = await forwardImport(scope, transfer, "asset", offset, chunk, signal, current.id, sshConfig,
      {kind: "video", phase: "chunk"});
    if (receipt.complete || typeof receipt.offset !== "number" || receipt.offset <= offset || receipt.offset > bytes.length)
      throw new Error("Project video transfer stalled");
    offset = receipt.offset;
  }
  const receipt = await forwardImport(scope, transfer, "asset", bytes.length, undefined, signal, current.id, sshConfig,
    {kind: "video", phase: "finish"});
  if (!receipt.complete || receipt.offset !== bytes.length || receipt.sha256 !== digest ||
      receipt.path !== "assets/orba-video-" + digest + ".mp4") throw new Error("Project video receipt mismatch");
  return {path: receipt.path, sha256: digest, size: bytes.length, checkpoint: transfer.id};
}

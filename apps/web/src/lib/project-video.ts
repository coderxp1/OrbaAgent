import {createHash, randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import path from "node:path";
import {MediaVideoGenerateTool} from "@orbaagent/agent-runtime";
import {hasFeature, resolveWithinBase, type CallerIdentity} from "@orbaagent/shared";
import {forwardImport, type ImportOwner} from "./project-worker-import";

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

/**
 * Generate one short original video clip with Orba's media pipeline
 * and install it in the project under assets/. Mirrors the image
 * path's provenance discipline: the tool result must carry an
 * artifact URL and a SHA-256 that the resolved bytes actually match,
 * and the worker receipt must prove the canonical digest-bound path.
 */
export async function generateProjectVideo(
  prompt: string, context: Parameters<MediaVideoGenerateTool["execute"]>[1],
  scope: ImportOwner, current: {project: string; id: string}, signal: AbortSignal, sshConfig?: string,
) {
  const result = await new MediaVideoGenerateTool().execute({prompt, duration_seconds: 5}, context);
  if (!result.success) throw new Error("Video generation could not deliver a verified asset");
  const parsed = JSON.parse(String(result.output)) as {artifactUrl?: unknown; sha256?: unknown};
  const artifact = typeof parsed.artifactUrl === "string" ? parsed.artifactUrl : undefined;
  const claimed = typeof parsed.sha256 === "string" ? parsed.sha256
    : typeof result.metadata?.sha256 === "string" ? result.metadata.sha256 : undefined;
  if (!artifact || !artifact.includes(ARTIFACT_PREFIX) || !claimed || !/^[a-f0-9]{64}$/.test(claimed))
    throw new Error("Video provenance unavailable");
  const bytes = await resolveArtifactBytes(artifact, scope.tenant);
  if (createHash("sha256").update(bytes).digest("hex") !== claimed)
    throw new Error("Video integrity check failed");
  const installed = await installProjectVideoBytes(bytes, scope, current, signal, sshConfig);
  const model = typeof result.metadata?.model === "string" ? result.metadata.model : undefined;
  return {...installed, model};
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
  return {path: receipt.path, sha256: digest, size: bytes.length};
}

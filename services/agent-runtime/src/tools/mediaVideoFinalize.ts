/**
 * Shared video delivery finalization.
 *
 * The `media_video_generate` tool and the media-job recovery path (web) must
 * produce byte-for-byte equivalent deliveries: the same render plan derived
 * from the tool arguments, the same audiovisual finalization
 * (ambience/music/voice, duration and dimension synchronization, optional
 * logo), the same tenant-scoped artifact placement and the same post-delivery
 * verification. Keeping this in one place is what makes "normal completion",
 * "client-disconnect recovery" and "server-restart recovery" interchangeable.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveWithinBase } from "@orbaagent/shared";
import { finalizeVideoWithAudio, isExplicitlySilent } from "./mediaAudioPipeline.js";
import {
  type VideoArtifactVerificationResult,
  probeVideoFile,
  verifyDeliveredVideoArtifact,
} from "./mediaVerification.js";

export { probeVideoFile };

// DEFAULT_VIDEO_MODEL / MEDIA_PROVIDER removed (paul, 2026-12-08): the
// GPU worker's Wan 2.2 preset and provider label are gone from Orba.
// This module now only finalizes DELIVERED videos (verification,
// retention) for the approved HeyGen/Langdock pipeline.

export interface VideoRenderPlan {
  isVertical: boolean;
  requestedDuration: number;
  /** Dimensions of the delivered (finalized) file. */
  targetWidth: number;
  targetHeight: number;
  /** Dimensions requested from the worker model (divisible by 32). */
  width: number;
  height: number;
  fps: number;
  isSilent: boolean;
}

/** Derives every rendering parameter from the tool arguments; pure and deterministic. */
export function planVideoRender(prompt: string, args: Record<string, unknown>): VideoRenderPlan {
  const orientation = String(args.orientation || "").toLowerCase();
  const isVertical =
    orientation === "vertical" ||
    /\b(?:vertical|portrait|vertikal|hochformat|9:16|9\/16|tiktok|reels?|shorts?)\b/i.test(prompt);
  const requestedDuration = Math.min(30, Math.max(1, Number(args.duration_seconds) || 5));

  // For vertical 9:16 requests, target output is 720x1280.
  // Worker-side spatial constraints require both dimensions to be
  // divisible by 32: 704 = 22 * 32, 1280 = 40 * 32.
  let targetWidth: number;
  let targetHeight: number;
  let width: number;
  let height: number;
  if (isVertical) {
    targetWidth = 720;
    targetHeight = 1280;
    width = 704;
    height = 1280;
  } else {
    const rawWidth = Number(args.width) || 1280;
    const rawHeight = Number(args.height) || 720;
    targetWidth = Math.max(256, Math.min(1920, Math.round(rawWidth / 16) * 16));
    targetHeight = Math.max(256, Math.min(1920, Math.round(rawHeight / 16) * 16));
    width = Math.max(256, Math.min(1920, Math.round(rawWidth / 32) * 32));
    height = Math.max(256, Math.min(1920, Math.round(rawHeight / 32) * 32));
  }
  const fps = Number(args.fps) || 16;
  return {
    isVertical,
    requestedDuration,
    targetWidth,
    targetHeight,
    width,
    height,
    fps,
    isSilent: isExplicitlySilent(prompt, args),
  };
}

export function uploadBaseDir(): string {
  return process.env.ORBA_UPLOAD_DIR || path.join(process.cwd(), ".uploads");
}

/**
 * Resolves a delivered artifact URL to a local filesystem path, or downloads it to a temp path.
 */
export async function resolveOrDownloadArtifact(
  artifactUrl: string,
  tmpDest: string,
): Promise<string> {
  if (!artifactUrl) {
    throw new Error("Cannot resolve empty artifact URL");
  }
  const baseDir = uploadBaseDir();

  // 1. Direct filesystem path check
  if (path.isAbsolute(artifactUrl)) {
    try {
      const st = await fs.stat(artifactUrl);
      if (st.isFile() && st.size > 0) return artifactUrl;
    } catch {}
  }

  // 2. Base64url encoded artifactId
  if (!artifactUrl.includes("/") && artifactUrl.length > 10) {
    try {
      const decoded = JSON.parse(Buffer.from(artifactUrl, "base64url").toString("utf-8"));
      if (decoded.w && decoded.b && decoded.p) {
        const local = resolveWithinBase(baseDir, [decoded.w, decoded.b, decoded.p]);
        const st = await fs.stat(local);
        if (st.isFile() && st.size > 0) return local;
      }
    } catch {}
  }

  // 3. Extract path from /api/artifacts/... (works for relative /api/artifacts/... AND absolute https://.../api/artifacts/...)
  const artIndex = artifactUrl.indexOf("/api/artifacts/");
  if (artIndex !== -1) {
    const relPart = artifactUrl.slice(artIndex + "/api/artifacts/".length);
    const segments = relPart.split("/").map((s) => decodeURIComponent(s));
    try {
      const local = resolveWithinBase(baseDir, segments);
      const st = await fs.stat(local);
      if (st.isFile() && st.size > 0) {
        return local;
      }
    } catch {}
  }

  // 4. Check if artifactUrl matches directly under baseDir (or relative path in uploads)
  try {
    const cleanRel = artifactUrl.replace(/^\/+/, "");
    const segments = cleanRel.split("/").map((s) => decodeURIComponent(s));
    const directLocal = resolveWithinBase(baseDir, segments);
    const st = await fs.stat(directLocal);
    if (st.isFile() && st.size > 0) return directLocal;
  } catch {}

  // Search for the filename anywhere in baseDir if it's a simple name like "KuikChat_Logo.png"
  const simpleName = path.basename(artifactUrl);
  if (simpleName?.includes(".")) {
    try {
      const entries = await fs.readdir(baseDir, { recursive: true });
      for (const entry of entries) {
        if (
          typeof entry === "string" &&
          (entry.endsWith(`/${simpleName}`) ||
            entry.endsWith(`\\${simpleName}`) ||
            entry === simpleName)
        ) {
          const foundPath = path.join(baseDir, entry);
          const st = await fs.stat(foundPath);
          if (st.isFile() && st.size > 0) return foundPath;
        }
      }
    } catch {}
  }

  // 5. Network fetch fallback: ensure proper URL formatting with single slash
  let fetchUrl: string;
  if (artifactUrl.startsWith("http://") || artifactUrl.startsWith("https://")) {
    fetchUrl = artifactUrl;
  } else {
    const appUrl = (
      process.env.NEXT_PUBLIC_API_URL ||
      process.env.ORBA_WEB_URL ||
      "http://127.0.0.1:3000"
    ).replace(/\/+$/, "");
    const cleanPath = artifactUrl.startsWith("/") ? artifactUrl : `/${artifactUrl}`;
    fetchUrl = `${appUrl}${cleanPath}`;
  }

  const res = await fetch(fetchUrl);
  if (!res.ok) {
    throw new Error(`Failed to fetch artifact from ${fetchUrl}: HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(tmpDest, buf);
  return tmpDest;
}

export interface FinalizeDeliveredVideoInput {
  /** Raw clip as delivered by the worker (`/api/artifacts/<tenant>/<bundle>/<file>.mp4`). */
  rawArtifactUrl: string;
  /** Tenant that owns the delivery; the finalized file is placed in this tenant's directory only. */
  tenantId: string;
  /** Artifact bundle to place the finalized file in (defaults to a fresh `vid_` bundle). */
  bundle?: string | null;
  prompt: string;
  /** Original tool-call arguments; the render plan is derived from them. */
  args: Record<string, unknown>;
  /** Optional brand logo to overlay. */
  logoArtifactUrl?: string | null;
  /**
   * Whether the raw clip already carries a model-generated soundtrack.
   * When undefined the clip is probed with ffprobe.
   */
  rawHasAudio?: boolean;
  /** Digest of the raw clip, when known (ingest record); used for raw-clip fallback verification. */
  rawSha256?: string | null;
  /** Artifact resolver (defaults to the tenant-directory/HTTP resolver); injectable for tests. */
  resolveArtifact?: (artifactUrl: string, tmpDest: string) => Promise<string>;
}

export interface FinalizeDeliveredVideoResult {
  artifactUrl: string;
  sha256?: string;
  /** False when the audiovisual pipeline failed and the raw clip is delivered as-is. */
  finalized: boolean;
  /** True when the clip's own soundtrack was kept (no synthetic finalization by design). */
  generatedAudioKept: boolean;
  plan: VideoRenderPlan;
  /** Metadata fragment merged into the tool result (`audiovisualFinalized`, `hasAudio`, ...). */
  metadata: Record<string, unknown>;
  verification: VideoArtifactVerificationResult;
  hasDialogueRequest: boolean;
  finalizeError?: string;
}

export function detectDialogueRequest(prompt: string): boolean {
  return (
    /\b(?:saying|says|speaks?|said|talking|telling)\b/i.test(prompt) ||
    /["'“][^"'”]{2,150}["'”]/.test(prompt)
  );
}

/**
 * Runs the complete post-delivery pipeline on a raw worker clip and returns the
 * final, verified artifact. Never resubmits work to the provider.
 */
export async function finalizeDeliveredVideo(
  input: FinalizeDeliveredVideoInput,
): Promise<FinalizeDeliveredVideoResult> {
  const plan = planVideoRender(input.prompt, input.args);
  const { isVertical, requestedDuration, targetWidth, targetHeight, fps, isSilent } = plan;
  const workspace = input.tenantId;
  if (!workspace) throw new Error("finalizeDeliveredVideo requires a tenant");

  let artifactUrl = input.rawArtifactUrl;
  let sha256: string | undefined = input.rawSha256 ?? undefined;
  let finalized = false;
  let finalizeError: string | undefined;
  let metadata: Record<string, unknown> = {};

  const resolve = input.resolveArtifact ?? resolveOrDownloadArtifact;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "orba-vid-final-"));
  try {
    const tmpVid = path.join(tmpDir, "raw_clip.mp4");
    const resolvedVid = await resolve(input.rawArtifactUrl, tmpVid);

    let rawHasAudio = input.rawHasAudio;
    if (rawHasAudio === undefined) {
      rawHasAudio = (await probeVideoFile(resolvedVid)).hasAudioStream;
    }
    // Clips that already carry a generated soundtrack are delivered as rendered; the
    // synthetic ambience pipeline would otherwise replace the model's own audio.
    const keepGeneratedAudio = rawHasAudio === true && !input.logoArtifactUrl;
    if (keepGeneratedAudio) {
      metadata = { audiovisualFinalized: false, hasAudio: true, generatedAudio: true };
      const verification = await verifyDeliveredVideoArtifact(artifactUrl, {
        expectedSha256: sha256,
        expectedVertical: isVertical,
        expectedAudio: true,
      });
      return {
        artifactUrl,
        sha256: verification.sha256 ?? sha256,
        finalized: true,
        generatedAudioKept: true,
        plan,
        metadata,
        verification,
        hasDialogueRequest: detectDialogueRequest(input.prompt),
      };
    }

    try {
      const tmpResolvedLogo = input.logoArtifactUrl
        ? await resolve(input.logoArtifactUrl, path.join(tmpDir, "logo.png"))
        : null;
      const tmpFinalized = path.join(tmpDir, "finalized_video.mp4");
      const finalizeRes = await finalizeVideoWithAudio({
        videoPath: resolvedVid,
        outputPath: tmpFinalized,
        prompt: input.prompt,
        duration: requestedDuration,
        fps,
        logoPath: tmpResolvedLogo,
        isSilent,
        targetWidth,
        targetHeight,
        isVertical,
      });

      // The finalized clip belongs to the caller's tenant, never to the deployment default.
      const bundle = input.bundle || `vid_${Date.now().toString(36)}`;
      const filename = `${crypto.randomUUID()}.mp4`;
      const targetDir = resolveWithinBase(uploadBaseDir(), [workspace, bundle]);
      await fs.mkdir(targetDir, { recursive: true });
      const targetPath = path.join(targetDir, filename);
      await fs.copyFile(tmpFinalized, targetPath);

      const finalBytes = await fs.readFile(targetPath);
      sha256 = crypto.createHash("sha256").update(finalBytes).digest("hex");
      artifactUrl = `/api/artifacts/${encodeURIComponent(workspace)}/${encodeURIComponent(
        bundle,
      )}/${encodeURIComponent(filename)}`;
      finalized = true;
      metadata = {
        audiovisualFinalized: true,
        hasAudio: finalizeRes.hasAudio,
        hasVoice: finalizeRes.hasVoice,
        voiceText: finalizeRes.voiceText,
        targetDuration: requestedDuration,
        logoApplied: Boolean(tmpResolvedLogo),
        targetWidth,
        targetHeight,
        isVertical,
        aspectRatio: isVertical ? "9:16" : `${targetWidth}:${targetHeight}`,
      };
      console.log(
        `[MEDIA VIDEO GENERATE] Finalized complete audiovisual delivery (hasAudio=${finalizeRes.hasAudio}, hasVoice=${finalizeRes.hasVoice}, dimensions=${targetWidth}x${targetHeight}): ${artifactUrl}`,
      );
    } catch (err) {
      finalizeError = err instanceof Error ? err.message : String(err);
      console.warn(
        "[MEDIA VIDEO GENERATE] Audiovisual finalization warning, delivering raw clip:",
        err,
      );
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const hasDialogueRequest = detectDialogueRequest(input.prompt);
  // Post-delivery verification: the artifact exists, is 9:16 if vertical, and has audio if expected.
  // Only expect an audio stream when the caller asked for speech or the delivered file actually
  // carries one (finalized ambience). Silent-by-design source models and a raw-clip fallback
  // must not be reported as unverified for lacking audio nobody produced.
  const verification = await verifyDeliveredVideoArtifact(artifactUrl, {
    expectedSha256: sha256,
    expectedVertical: isVertical,
    expectedAudio: hasDialogueRequest || (!isSilent && Boolean(metadata.hasAudio)),
  });
  return {
    artifactUrl,
    sha256: sha256 ?? verification.sha256,
    finalized,
    generatedAudioKept: false,
    plan,
    metadata,
    verification,
    hasDialogueRequest,
    finalizeError,
  };
}

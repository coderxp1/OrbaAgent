import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { containedArtifactPath } from "@/lib/artifact-path";
import { UploadBoundaryError, writeArtifactExclusive } from "@/lib/artifact-write";
import { maxArtifactBytes, sniffMediaType, uploadBaseDir } from "@/lib/media";
import { persistVerifiedImageOutcome } from "@/lib/projects/image-journal";
import type { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import type { PrincipalScope } from "@orbaagent/shared/durable-contracts";
import { downloadPublicHttps } from "./langdock-video-ingest";

/**
 * Durable outcome capture for a Langdock-generated image, the image
 * analogue of `ingestLangdockVideo` in langdock-video-ingest.ts.
 *
 * The Langdock-primary chat path produces images as signed provider
 * URLs — there is no media-worker result, no `/api/artifacts/` URL
 * and no verifier digest, so the gateway path's verified-outcome
 * capture (`persistVerifiedImageOutcome`) had nothing to attach to
 * and the opt-in project-persistence contract silently did not
 * apply to the default chat path (WS19 gap 57). This retention
 * closes that gap with the same pattern the video ingest uses: the
 * bytes are fetched here through the bounded public HTTPS download,
 * verified as a real PNG by magic bytes, hashed, stored under the
 * owner's tenant in the artifact store, and only then retained in
 * the owner's Projects journal through the existing verified-outcome
 * capture, which re-reads the stored bytes and compares their digest
 * before it marks the artifact verified.
 *
 * The durable capture mechanism retains PNG images (and MP4 video);
 * an image in any other format is refused here and stays with the
 * chat-assets store, which remains the durable chat record for every
 * generated image regardless of this retention.
 *
 * Retention is best-effort by design (the caller logs and continues):
 * the chat-assets copy is written independently, so a retention
 * failure never loses the image and never fails the chat turn.
 */

const bundle = "langdock-image";

export interface LangdockImageIngestDeps {
  download?: (url: string) => Promise<Buffer>;
}

export async function retainLangdockImageOutcome(
  journal: SqliteProjectStore,
  scope: PrincipalScope,
  image: { url: string; name?: string; mimeType?: string },
  deps: LangdockImageIngestDeps = {},
): Promise<Record<string, string>> {
  const limit = maxArtifactBytes();
  const bytes = await (deps.download ??
    ((url: string) => downloadPublicHttps(url, limit, undefined, "image/png")))(image.url);
  if (!bytes.length) throw new Error("Langdock image download was empty");
  if (bytes.length > limit) throw new Error("Langdock image exceeds the artifact size limit");
  if (sniffMediaType(bytes.subarray(0, 64))?.contentType !== "image/png")
    throw new Error("Durable outcome capture retains PNG images only");
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  // Content-addressed file name: identical bytes always map to the
  // same artifact (the journal capture dedups on the storage key),
  // and two different images can never collide under one name.
  const rawBase = (image.name ?? "image").split("/").pop() ?? "image";
  const base =
    rawBase
      .replace(/\.[A-Za-z0-9]+$/, "")
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .slice(0, 60) || "image";
  const filename = `${sha256.slice(0, 16)}-${base}.png`;

  const baseDir = uploadBaseDir();
  try {
    await writeArtifactExclusive(baseDir, scope.tenantId, bundle, filename, bytes);
  } catch (error) {
    // A previous turn may have stored the same image before the
    // process stopped. Reuse those bytes only when they are
    // identical; never overwrite.
    if (!(error instanceof UploadBoundaryError) || error.status !== 409) throw error;
    const existing = await readFile(
      await containedArtifactPath(baseDir, scope.tenantId, [bundle, filename]),
    );
    if (createHash("sha256").update(existing).digest("hex") !== sha256)
      throw new Error("Stored artifact for this Langdock image has different bytes");
  }
  const url = `/api/artifacts/${encodeURIComponent(scope.tenantId)}/${bundle}/${filename}`;

  return persistVerifiedImageOutcome(journal, scope, {
    name: "media_image_generate",
    success: true,
    // Deterministic per image content: a re-run of the same image
    // finds the already-verified artifact instead of duplicating it.
    toolCallId: `langdock-image-${sha256.slice(0, 32)}`,
    output: JSON.stringify({ artifactUrl: url }),
    metadata: { verification: { verified: true, sha256 } },
  });
}

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { containedArtifactPath } from "@/lib/artifact-path";
import { UploadBoundaryError, writeArtifactExclusive } from "@/lib/artifact-write";
import { maxArtifactBytes, sniffMediaType, uploadBaseDir } from "@/lib/media";
import { openImageJournal, persistVerifiedImageOutcome } from "@/lib/projects/image-journal";
import { HubError, publicIPv4 } from "@orbaagent/agent-runtime";
import type {
  CompleteMediaJobInput,
  MediaJob,
  MediaJobScope,
} from "@orbaagent/agent-runtime/durable-media-jobs";

/**
 * Ingest of a completed HeyGen render into owner-scoped artifact storage.
 *
 * The Video Studio agent returns only a provider MP4 URL. That URL is
 * untrusted evidence: the bytes are fetched here through a bounded public
 * HTTPS download (DNS pinned to public IPv4 answers, no redirects, size
 * capped), verified as a real MP4 (container, video stream, audio stream,
 * duration, SHA-256), stored under the job owner's tenant, and retained in
 * the owner's Projects journal. Only then may reconciliation complete the
 * job, with the delivery object `reconcileLangdockVideo` requires.
 *
 * Nothing here submits or resubmits provider work.
 */

const execFileAsync = promisify(execFile);
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const bundle = "langdock-video";
const downloadTimeoutMs = 120_000;

export interface LangdockMp4Probe {
  formatNames: string[];
  width?: number;
  height?: number;
  duration?: number;
  hasAudio: boolean;
}

export interface LangdockVideoIngestDeps {
  download?: (url: string) => Promise<Buffer>;
  probe?: (file: string) => Promise<LangdockMp4Probe>;
}

/**
 * The destination validation every public-HTTPS download in this module
 * runs before any connection: the target must parse, be HTTPS on the
 * default port, and carry no credentials. Anything else is refused
 * before DNS or a socket is touched.
 */
function parsePublicHttpsTarget(target: string): URL {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw new HubError("INVALID_ENDPOINT");
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443"))
    throw new HubError("ENDPOINT_NOT_APPROVED");
  return url;
}

/**
 * Resolve the target's hostname and require EVERY answer to be a public
 * IPv4 address; the caller then pins the connection to the first answer
 * through a lookup override, so the address validated here is the
 * address connected to (no check/connect window, no rebinding).
 */
async function resolvePublicAddresses(url: URL, timeoutMs: number): Promise<string[]> {
  let addresses: string[];
  if (isIP(url.hostname) === 4) {
    addresses = [url.hostname];
  } else if (isIP(url.hostname)) {
    throw new HubError("PRIVATE_DESTINATION_BLOCKED");
  } else {
    const deadline = Date.now() + timeoutMs;
    let dnsTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      addresses = await Promise.race([
        resolve4(url.hostname),
        new Promise<never>((_, reject) => {
          dnsTimer = setTimeout(
            () => reject(new HubError("DNS_TIMEOUT")),
            Math.max(1, deadline - Date.now()),
          );
        }),
      ]);
    } catch {
      throw new HubError("DNS_FAILED");
    } finally {
      clearTimeout(dnsTimer);
    }
  }
  if (!addresses.length || addresses.some((address) => !publicIPv4(address)))
    throw new HubError("PRIVATE_DESTINATION_BLOCKED");
  return addresses;
}

type PinnedRequestResult =
  | { kind: "ok"; bytes: Buffer; contentType?: string }
  | { kind: "redirect"; status: number; location: string };

/**
 * One GET against an already-validated destination, pinned to the first
 * validated address. A 2xx body is streamed under the byte cap; a
 * redirect status with a Location is reported to the caller WITHOUT
 * being followed (the caller decides whether a re-validated next hop is
 * allowed); every other non-2xx status is refused with the same error
 * mapping the downloader has always used.
 */
function requestPinnedPublicHttps(
  url: URL,
  addresses: string[],
  maxBytes: number,
  timeoutMs: number,
  accept: string,
): Promise<PinnedRequestResult> {
  return new Promise<PinnedRequestResult>((resolve, reject) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let total = 0;
    const finish = (error?: HubError, result?: PinnedRequestResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result!);
      req.destroy();
    };
    const req = request(
      url,
      {
        method: "GET",
        agent: false,
        family: 4,
        lookup: (_host, _options, callback) => callback(null, addresses[0], 4),
        headers: { Accept: accept, "User-Agent": "Orba-Media-Ingest/0.1.0" },
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;
        if (
          (status === 301 ||
            status === 302 ||
            status === 303 ||
            status === 307 ||
            status === 308) &&
          typeof location === "string" &&
          location.length > 0
        ) {
          finish(undefined, { kind: "redirect", status, location });
          return;
        }
        if (status < 200 || status >= 300) {
          finish(
            new HubError(status === 401 || status === 403 ? "AUTH_REQUIRED" : `HTTP_${status}`),
          );
          return;
        }
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            finish(new HubError("RESPONSE_TOO_LARGE"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () =>
          finish(undefined, {
            kind: "ok",
            bytes: Buffer.concat(chunks),
            contentType:
              typeof res.headers["content-type"] === "string"
                ? res.headers["content-type"]
                : undefined,
          }),
        );
        res.on("error", () => finish(new HubError("TRANSPORT_FAILED")));
      },
    );
    const timer = setTimeout(() => finish(new HubError("TRANSPORT_TIMEOUT")), timeoutMs);
    req.on("error", () => finish(new HubError("TRANSPORT_FAILED")));
    req.end();
  });
}

/**
 * Bounded public HTTPS GET, mirroring the MCP hub transport's defences:
 * the hostname's DNS answers are resolved first and must all be public IPv4,
 * the connection is pinned to the first answer, redirects are never followed
 * and the body is capped while streaming. Signed provider URLs cannot be
 * allowlisted by exact string, so destination hygiene replaces the allowlist.
 */
export async function downloadPublicHttps(
  target: string,
  maxBytes: number,
  timeoutMs = downloadTimeoutMs,
  accept = "video/mp4",
): Promise<Buffer> {
  const url = parsePublicHttpsTarget(target);
  const addresses = await resolvePublicAddresses(url, timeoutMs);
  const result = await requestPinnedPublicHttps(url, addresses, maxBytes, timeoutMs, accept);
  // This downloader never follows a redirect: a redirect status is the
  // refusal it has always produced (HTTP_3xx), preserved exactly.
  if (result.kind === "redirect") throw new HubError(`HTTP_${result.status}`);
  return result.bytes;
}

export interface PublicHttpsDownload {
  bytes: Buffer;
  contentType?: string;
}

/**
 * The same pinned public-HTTPS download, with two adaptations for the
 * chat-assets media path (see lib/chat-assets.ts):
 *
 * - the response Content-Type is returned alongside the bytes, because
 *   that caller gates storage on it;
 * - redirects are followed for at most `maxRedirects` hops, and EVERY
 *   hop — the initial target and each redirect target alike — goes
 *   through the identical validation: parse, HTTPS/443/no-credentials,
 *   all DNS answers public, connection pinned. A redirect to http, to
 *   a private/loopback/link-local/metadata address, to a credentialed
 *   or non-443 URL, or a chain longer than the bound is refused at
 *   that hop, exactly as if it had been the initial target.
 *
 * One overall deadline (`timeoutMs` from the first DNS lookup) bounds
 * the whole chain, so following redirects can never stretch the
 * caller's time budget.
 */
export async function downloadPublicHttpsFollowingRedirects(
  target: string,
  maxBytes: number,
  timeoutMs = downloadTimeoutMs,
  accept = "video/mp4",
  maxRedirects = 3,
): Promise<PublicHttpsDownload> {
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  let current = target;
  for (let hop = 0; ; hop++) {
    const url = parsePublicHttpsTarget(current);
    const addresses = await resolvePublicAddresses(url, remaining());
    const result = await requestPinnedPublicHttps(url, addresses, maxBytes, remaining(), accept);
    if (result.kind === "ok") return { bytes: result.bytes, contentType: result.contentType };
    if (hop >= maxRedirects) throw new HubError(`HTTP_${result.status}`);
    try {
      current = new URL(result.location, url).toString();
    } catch {
      throw new HubError("INVALID_ENDPOINT");
    }
  }
}

/**
 * ffprobe inspection with the same checks as
 * scripts/verify-langdock-video-pilot.mjs: MP4 container, a real picture
 * stream, an audio stream and a finite duration.
 */
export async function probeLangdockMp4(file: string): Promise<LangdockMp4Probe> {
  const { stdout } = await execFileAsync(
    "ffprobe",
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", file],
    { timeout: 15_000 },
  );
  const probe = JSON.parse(stdout) as {
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      disposition?: { attached_pic?: number };
    }>;
    format?: { format_name?: string; duration?: string };
  };
  const picture = probe.streams?.find(
    (stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1,
  );
  return {
    formatNames: String(probe.format?.format_name ?? "").split(","),
    width: picture?.width,
    height: picture?.height,
    duration: Number(probe.format?.duration),
    hasAudio: Boolean(probe.streams?.some((stream) => stream.codec_type === "audio")),
  };
}

export async function ingestLangdockVideo(
  scope: MediaJobScope,
  job: MediaJob,
  videoId: string,
  sourceUrl: string,
  deps: LangdockVideoIngestDeps = {},
): Promise<CompleteMediaJobInput> {
  if (!idPattern.test(videoId)) throw new Error("HeyGen returned an invalid video ID");
  let target: URL;
  try {
    target = new URL(sourceUrl);
  } catch {
    throw new Error("HeyGen returned an unusable video URL");
  }
  if (target.protocol !== "https:" || target.username || target.password)
    throw new Error("HeyGen returned an unusable video URL");

  const limit = maxArtifactBytes();
  const bytes = await (deps.download ?? ((url: string) => downloadPublicHttps(url, limit)))(
    sourceUrl,
  );
  if (!bytes.length) throw new Error("HeyGen video download was empty");
  if (bytes.length > limit) throw new Error("HeyGen video exceeds the artifact size limit");
  if (sniffMediaType(bytes.subarray(0, 64))?.contentType !== "video/mp4")
    throw new Error("HeyGen video download is not an MP4");
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  const probe = deps.probe ?? probeLangdockMp4;
  const directory = await mkdtemp(join(tmpdir(), "orba-langdock-ingest-"));
  let durationSeconds: number | undefined;
  try {
    const file = join(directory, "video.mp4");
    await writeFile(file, bytes);
    const facts = await probe(file);
    durationSeconds = facts.duration;
    if (!facts.formatNames.includes("mp4")) throw new Error("HeyGen video is not an MP4 container");
    if (!facts.width || !facts.height || facts.width < 1 || facts.height < 1)
      throw new Error("HeyGen video has no picture stream");
    if (!facts.hasAudio) throw new Error("HeyGen video has no audio stream");
    if (!facts.duration || !Number.isFinite(facts.duration) || facts.duration <= 0)
      throw new Error("HeyGen video has no usable duration");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }

  const filename = `${videoId}.mp4`;
  const base = uploadBaseDir();
  try {
    await writeArtifactExclusive(base, scope.tenantId, bundle, filename, bytes);
  } catch (error) {
    // A previous poll may have stored the same render before the process
    // stopped. Reuse those bytes only when they are identical; never overwrite.
    if (!(error instanceof UploadBoundaryError) || error.status !== 409) throw error;
    const existing = await readFile(
      await containedArtifactPath(base, scope.tenantId, [bundle, filename]),
    );
    if (createHash("sha256").update(existing).digest("hex") !== sha256)
      throw new Error("Stored artifact for this HeyGen video has different bytes");
  }
  const url = `/api/artifacts/${encodeURIComponent(scope.tenantId)}/${bundle}/${filename}`;

  // Retention in the owner's Projects is what makes the artifact servable and
  // the delivery `retained`; without the journal there is nothing honest to
  // complete the job with, so the job stays open for a later reconciliation.
  const journal = openImageJournal(scope);
  if (!journal) throw new Error("Project retention is unavailable for the Langdock video");
  let provenance: CompleteMediaJobInput["provenance"];
  try {
    provenance = await persistVerifiedImageOutcome(journal, scope, {
      name: job.toolName,
      success: true,
      toolCallId: job.toolCallId,
      output: JSON.stringify({ artifactUrl: url, mediaType: "video/mp4" }),
      metadata: {
        artifactUrl: url,
        mediaType: "video/mp4",
        status: "COMPLETED",
        verified: true,
        verification: { verified: true, sha256 },
      },
    });
  } finally {
    journal.close();
  }

  return {
    artifact: { url, sha256, bytes: bytes.length, mediaType: "video/mp4" },
    durationSeconds,
    verified: true,
    retained: true,
    // HeyGen delivers the finished commercial (narration and music are mixed
    // by the provider); there is no local finalization stage for it.
    finalized: true,
    provenance,
  };
}

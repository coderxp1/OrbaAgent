import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { downloadPublicHttpsFollowingRedirects } from "./media-jobs/langdock-video-ingest";

/**
 * Durable chat image storage (paul, 2026-12-09): images an agent
 * generates into a conversation must live in Orba's own storage,
 * not behind the provider's expiring signed URLs. Files land on
 * the web tier's persistent state volume next to the project
 * worker state DB:
 *
 *   <stateDir>/chat-assets/<tenant>/<user>/<conversation>/<name>
 *
 * and are served only to their owner through /api/chat/asset,
 * which resolves the directory from the CALLER's identity — a
 * request can only ever reach the requester's own files.
 */

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

/**
 * Redirect bound for the default media download. Provider media URLs
 * (signed storage/CDN links) legitimately answer with a redirect to an
 * edge host, so the pinned downloader follows a short chain — but
 * every hop is re-validated as a public HTTPS destination before it
 * is connected to (see downloadPublicHttpsFollowingRedirects), and a
 * chain longer than this is refused.
 */
const MAX_MEDIA_REDIRECTS = 3;

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
};

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

/**
 * The stored name for a delivered video (paul, 2026-12-09): videos
 * are Orba's deliverable, so they carry an Orba name —
 * `orba_<6 chars>.<ext>` — not the renderer's UUID file name. The
 * suffix is derived from the source URL, so persisting the same
 * render twice (the delivery pass runs more than once per run)
 * lands on the same name instead of duplicating the file.
 */
export function orbaVideoFileName(url: string, extension: string): string {
  const suffix = createHash("sha256")
    .update(url)
    .digest("base64url")
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, 6);
  return `orba_${suffix}.${extension}`;
}

/** The stored file name for a generated image: same sanitization
 *  as the workspace ingest, with an extension guaranteed so the
 *  serving route can type the response. Distinct source names that
 *  sanitize to the same stored name get a short hash suffix, so a
 *  later image never silently overwrites an earlier one. */
export function chatAssetName(rawName: string | undefined, mimeType?: string): string {
  const base = (rawName ?? "generated").split("/").pop() ?? "generated";
  const sanitized = base.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "generated";
  const dot = sanitized.lastIndexOf(".");
  const extension = dot > 0 ? sanitized.slice(dot + 1).toLowerCase() : "";
  if (MIME_BY_EXTENSION[extension]) return sanitized;
  const mimeExtension = mimeType ? EXTENSION_BY_MIME[mimeType.split(";")[0]!.trim().toLowerCase()] : undefined;
  return `${sanitized}.${mimeExtension ?? "png"}`;
}

function segment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128) || "unknown";
}

export function chatAssetsRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.ORBA_CHAT_ASSETS_DIR) return env.ORBA_CHAT_ASSETS_DIR;
  const stateDb = env.ORBA_PROJECT_WORKER_STATE_DB;
  if (stateDb) return join(dirname(stateDb), "chat-assets");
  return undefined;
}

export function chatAssetDirectory(
  identity: { tenantId: string; userId: string },
  conversationId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const root = chatAssetsRoot(env);
  if (!root) return undefined;
  return join(root, segment(identity.tenantId), segment(identity.userId), segment(conversationId));
}

/** The owner-only URL the chat renders for a stored image. */
export function chatAssetUrl(conversationId: string, name: string): string {
  const params = new URLSearchParams({ c: conversationId, n: name });
  return `/api/chat/asset?${params.toString()}`;
}

/**
 * Download a freshly generated media file (image or video) into
 * durable chat storage. Returns the stored name, or undefined
 * when storage is not configured or the download fails —
 * callers fall back to the provider URL, so a storage failure
 * never loses the file from the answer. Never throws.
 */
export async function persistChatMedia(input: {
  identity: { tenantId: string; userId: string };
  conversationId: string;
  name?: string;
  mimeType?: string;
  url: string;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}): Promise<string | undefined> {
  const directory = chatAssetDirectory(input.identity, input.conversationId, input.env);
  if (!directory) return undefined;
  // Callers that found a bare URL in a tool result have no file
  // name; take it from the URL itself so a video keeps its .mp4
  // name (and therefore its type) in storage.
  let rawName = input.name;
  if (!rawName) {
    try {
      rawName = new URL(input.url).pathname.split("/").pop() ?? undefined;
    } catch {
      rawName = undefined;
    }
  }
  const sourceName = chatAssetName(rawName, input.mimeType);
  const isVideo = /\.(mp4|webm|mov)$/i.test(sourceName) || (input.mimeType?.startsWith("video/") ?? false);
  // Delivered videos are stored under an Orba name (see
  // orbaVideoFileName); images keep their descriptive names.
  const name = isVideo
    ? orbaVideoFileName(input.url, sourceName.split(".").pop()?.toLowerCase() ?? "mp4")
    : sourceName;
  try {
    let bytes: Buffer;
    let contentType = "";
    if (input.fetchImpl) {
      // Caller-supplied transport. Production callers never pass one;
      // it exists so tests can drive the storage behaviour without a
      // network. The default path below is the hardened one.
      const response = await input.fetchImpl(input.url, {
        signal: AbortSignal.timeout(isVideo ? 240_000 : 60_000),
        redirect: "follow",
      });
      if (!response.ok) return undefined;
      contentType = response.headers.get("content-type") ?? "";
      bytes = Buffer.from(await response.arrayBuffer());
    } else {
      // The URLs persisted here are agent-supplied (image tool output,
      // or video URLs scanned from agent text), so the default
      // download is the pinned public-HTTPS downloader shared with
      // the Langdock ingests: HTTPS/443 only, every DNS answer must
      // be public IPv4, the connection is pinned to the validated
      // address, and redirects are followed only as a short chain of
      // re-validated public hops. A destination that is private,
      // loopback, link-local (incl. the cloud metadata address) or
      // plain HTTP is refused before any connection, and the refusal
      // lands in the same catch as every other download failure:
      // undefined, with the caller falling back as it always has.
      const download = await downloadPublicHttpsFollowingRedirects(
        input.url,
        isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES,
        isVideo ? 240_000 : 60_000,
        "*/*",
        MAX_MEDIA_REDIRECTS,
      );
      contentType = download.contentType ?? "";
      bytes = download.bytes;
    }
    if (
      contentType &&
      !contentType.startsWith("image/") &&
      !contentType.startsWith("video/") &&
      !contentType.includes("octet-stream")
    )
      return undefined;
    if (!bytes.length || bytes.length > (isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES)) return undefined;
    await mkdir(directory, { recursive: true });
    const target = join(directory, name);
    // Same conversation, same stored name, different image: keep
    // both, suffixing the newcomer with a content hash prefix.
    let finalName = name;
    try {
      const existing = await readFile(target);
      if (!existing.equals(bytes)) {
        const suffix = createHash("sha256").update(bytes).digest("hex").slice(0, 8);
        finalName = name.replace(/(\.[a-z]+)$/i, `-${suffix}$1`);
      }
    } catch {
      // No existing file — the common case.
    }
    const temp = join(directory, `.tmp-${process.pid}-${Date.now()}-${finalName}`);
    await writeFile(temp, bytes);
    await rename(temp, join(directory, finalName));
    return finalName;
  } catch (error) {
    // A refused or failed download resolves to the same undefined as
    // every other persistence outcome, so without this line a blocked
    // destination is indistinguishable in the logs from a benign
    // failure. Record only the downloader's error code and the media
    // kind — never the URL, which is agent-supplied and may carry a
    // signed query string.
    const code = (error as { code?: unknown } | null)?.code;
    console.warn(
      `[CHAT] chat ${isVideo ? "video" : "image"} persistence download failed` +
        ` (${typeof code === "string" ? code : "DOWNLOAD_FAILED"})`,
    );
    return undefined;
  }
}

/** Image-typed convenience wrapper over persistChatMedia. */
export async function persistChatImage(input: {
  identity: { tenantId: string; userId: string };
  conversationId: string;
  name?: string;
  mimeType?: string;
  url: string;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}): Promise<string | undefined> {
  return persistChatMedia(input);
}

export interface ChatAssetInfo {
  name: string;
  kind: "video" | "image";
  url: string;
  size: number;
  modifiedAt: number;
}

/**
 * The conversation's delivered media, newest first (cycle 105):
 * the preview panel's media view is fed from this list — the
 * deliverables a run produced for the conversation, straight from
 * Orba's own storage, independent of any project version.
 */
export async function listChatAssets(input: {
  identity: { tenantId: string; userId: string };
  conversationId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ChatAssetInfo[]> {
  const directory = chatAssetDirectory(input.identity, input.conversationId, input.env);
  if (!directory) return [];
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return [];
  }
  const items: ChatAssetInfo[] = [];
  for (const name of names) {
    if (name.startsWith(".tmp-")) continue;
    const extension = name.split(".").pop()?.toLowerCase() ?? "";
    const mime = MIME_BY_EXTENSION[extension];
    if (!mime) continue;
    try {
      const info = await stat(join(directory, name));
      if (!info.isFile()) continue;
      items.push({
        name,
        kind: mime.startsWith("video/") ? "video" : "image",
        url: chatAssetUrl(input.conversationId, name),
        size: info.size,
        modifiedAt: info.mtimeMs,
      });
    } catch {
      // A file vanishing mid-list is not an error.
    }
  }
  return items.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

/** Read one of the caller's own stored chat images. The name is
 *  re-sanitized through the same function that produced it, so a
 *  crafted name cannot escape the caller's directory. */
export async function readChatAsset(input: {
  identity: { tenantId: string; userId: string };
  conversationId: string;
  name: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ bytes: Buffer; contentType: string } | undefined> {
  const directory = chatAssetDirectory(input.identity, input.conversationId, input.env);
  if (!directory) return undefined;
  const name = chatAssetName(input.name);
  if (name !== input.name) return undefined;
  try {
    const bytes = await readFile(join(directory, name));
    const extension = name.split(".").pop()?.toLowerCase() ?? "";
    return { bytes, contentType: MIME_BY_EXTENSION[extension] ?? "application/octet-stream" };
  } catch {
    return undefined;
  }
}

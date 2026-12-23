import { readFile } from "node:fs/promises";
import * as path from "node:path";
import type { ChatMessage } from "@orbaagent/shared";
import { resolveWithinBase } from "@orbaagent/shared";

/**
 * Provider-side hydration of protected artifact images.
 *
 * Uploaded photos are referenced in the conversation as protected artifact
 * links (`/api/artifacts/<tenant>/<bundle>/<file>`). Those links require the
 * caller's session, so an external model provider fetching them gets 401 and
 * the planner never sees the photo. Instead of weakening artifact
 * authentication, the bytes are read server-side - only for artifacts that
 * belong to the verified tenant of the request - and inlined as `data:` URLs
 * in the copy of the messages sent to the provider. The original messages
 * (and therefore the intent router and tools) keep the artifact link.
 *
 * Images that belong to another tenant, cannot be read, or exceed the size cap
 * are replaced by a short text note so no protected URL leaks to a provider.
 */
const ARTIFACT_PREFIX = "/api/artifacts/";
const MAX_INLINE_BYTES = 20 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
};

export function artifactSegments(url: string): string[] | undefined {
  const idx = url.indexOf(ARTIFACT_PREFIX);
  if (idx < 0) return undefined;
  const rel = url.slice(idx + ARTIFACT_PREFIX.length).split(/[?#]/)[0];
  const segments = rel
    .split("/")
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
  if (segments.length < 3) return undefined;
  // Dot segments would let a same-tenant prefix escape into another tenant's
  // directory even though the final path stays inside the upload root.
  if (segments.some((s) => s === "." || s === ".." || s.includes("/") || s.includes("\\")))
    return undefined;
  return segments;
}

export interface InlineArtifactImagesOptions {
  tenantId: string;
  uploadDir?: string;
  maxBytes?: number;
  /** Memoises reads across orchestrator iterations of the same request. */
  cache?: Map<string, string | null>;
}

export async function inlineArtifactImageUrl(
  url: string,
  options: InlineArtifactImagesOptions,
): Promise<string | null> {
  if (url.startsWith("data:")) return url;
  const segments = artifactSegments(url);
  if (!segments) return /^https?:\/\//i.test(url) ? url : null;
  if (segments[0] !== options.tenantId) return null;
  const cached = options.cache?.get(url);
  if (cached !== undefined) return cached;
  let value: string | null = null;
  try {
    const baseDir =
      options.uploadDir || process.env.ORBA_UPLOAD_DIR || path.join(process.cwd(), ".uploads");
    // Containment is checked against the tenant directory, not the upload root.
    const localPath = resolveWithinBase(path.join(baseDir, segments[0]), segments.slice(1));
    const bytes = await readFile(localPath);
    if (bytes.length <= (options.maxBytes ?? MAX_INLINE_BYTES)) {
      const ext = segments[segments.length - 1].split(".").pop()?.toLowerCase() ?? "";
      const mime = sniffImageMime(bytes) ?? MIME_BY_EXT[ext] ?? "image/png";
      value = `data:${mime};base64,${bytes.toString("base64")}`;
    }
  } catch {
    value = null;
  }
  options.cache?.set(url, value);
  return value;
}

function sniffImageMime(bytes: Buffer): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "image/webp";
  if (bytes.length >= 6 && bytes.subarray(0, 3).toString("latin1") === "GIF") return "image/gif";
  return undefined;
}

/** Returns a provider-safe copy of the messages; the input is not mutated. */
export async function inlineArtifactImages(
  messages: ChatMessage[],
  options: InlineArtifactImagesOptions,
): Promise<ChatMessage[]> {
  const cache = options.cache ?? new Map<string, string | null>();
  const out: ChatMessage[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      out.push(message);
      continue;
    }
    let changed = false;
    const parts: ChatMessage["content"] = [];
    for (const part of message.content) {
      if (part.type !== "image_url" || !part.image_url.url.includes(ARTIFACT_PREFIX)) {
        parts.push(part);
        continue;
      }
      const inlined = await inlineArtifactImageUrl(part.image_url.url, { ...options, cache });
      changed = true;
      if (inlined) parts.push({ type: "image_url", image_url: { url: inlined } });
      else parts.push({ type: "text", text: "[attached image unavailable]" });
    }
    out.push(changed ? { ...message, content: parts } : message);
  }
  return out;
}

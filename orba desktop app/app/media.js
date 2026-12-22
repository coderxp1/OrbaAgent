const { protocol, session, dialog } = require("electron");
const { randomUUID } = require("node:crypto");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { createWriteStream } = require("node:fs");
const { rename, rm } = require("node:fs/promises");

protocol.registerSchemesAsPrivileged([
  { scheme: "orba-media", privileges: { standard: true, secure: true, stream: true } },
]);
const artifacts = new Map();
const formats = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
  ["image/avif", "avif"],
  ["video/mp4", "mp4"],
  ["video/webm", "webm"],
  ["video/quicktime", "mov"],
]);
// Document artifacts (WS-E scope 4): Web delivers agent-produced
// documents as workspace files behind the same authenticated
// /api/artifacts/ route; its content-type inference knows pdf/csv/
// text/markdown/json natively and serves the Office formats as
// application/octet-stream. The download flow therefore validates
// documents by an explicit MIME allowlist, and — only for the
// octet-stream fallback — by the extension of the already-validated
// artifact URL the handle was registered from.
const documentFormats = new Map([
  ["application/pdf", "pdf"],
  ["text/csv", "csv"],
  ["text/plain", "txt"],
  ["text/markdown", "md"],
  ["application/json", "json"],
  ["application/zip", "zip"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
]);
const DOCUMENT_EXTENSIONS = new Set(documentFormats.values());

function register(result, origin) {
  if (!result?.success || !["media_image_generate", "media_video_generate"].includes(result.name))
    return;
  let data;
  try {
    data = typeof result.output === "string" ? JSON.parse(result.output) : result.output;
  } catch {
    return;
  }
  if (typeof data?.artifactUrl !== "string") return;
  const url = new URL(data.artifactUrl, origin);
  if (
    url.origin !== origin ||
    !url.pathname.startsWith("/api/artifacts/") ||
    url.username ||
    url.password
  )
    return;
  const id = randomUUID();
  artifacts.set(id, { url: url.href });
  return { id, video: result.name === "media_video_generate" };
}

// A document produced into the workspace and linked from a chat
// answer (Web renders such links as ordinary download links). Only
// same-origin /api/artifacts/ URLs with a document extension are
// registered; anything else is refused, never fetched speculatively.
function registerDocument(rawUrl, origin) {
  if (typeof rawUrl !== "string" || !rawUrl) return;
  let url;
  try {
    url = new URL(rawUrl, origin);
  } catch {
    return;
  }
  if (
    url.origin !== origin ||
    !url.pathname.startsWith("/api/artifacts/") ||
    url.username ||
    url.password
  )
    return;
  let name;
  try {
    name = decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) || "");
  } catch {
    return;
  }
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes("..")) return;
  const ext = name.split(".").pop()?.toLowerCase();
  if (!DOCUMENT_EXTENSIONS.has(ext)) return;
  const id = randomUUID();
  artifacts.set(id, { url: url.href, name, ext });
  return { id, name, document: true };
}

// Delivered chat media (cycle 105 surface): the bytes live behind the
// owner-scoped /api/chat/asset route; registering the constructed URL
// here keeps credentials in the main process — the renderer only ever
// sees the opaque orba-media id.
function registerChatAsset(conversationId, name, kind, origin) {
  if (!/^session_[0-9]{13}$/.test(conversationId)) return;
  if (typeof name !== "string" || !/^[A-Za-z0-9._-]+$/.test(name) || name.includes("..")) return;
  const url = new URL("/api/chat/asset", origin);
  url.searchParams.set("c", conversationId);
  url.searchParams.set("n", name);
  const id = randomUUID();
  artifacts.set(id, { url: url.href });
  return { id, video: kind === "video" };
}

function install(partition) {
  async function retrieve(id, range) {
    const entry = artifacts.get(id);
    if (!entry) throw new Error("Artifact unavailable.");
    const response = await session.fromPartition(partition).fetch(entry.url, {
      credentials: "include",
      redirect: "error",
      headers: range ? { Range: range } : {},
    });
    const mime = response.headers.get("content-type")?.split(";")[0];
    let ext = formats.get(mime) ?? documentFormats.get(mime);
    if (
      !ext &&
      mime === "application/octet-stream" &&
      entry.ext &&
      DOCUMENT_EXTENSIONS.has(entry.ext)
    )
      ext = entry.ext;
    if (!response.ok || !ext) {
      await response.body?.cancel();
      throw new Error("Artifact unavailable or unsupported.");
    }
    return { response, mime, ext, name: entry.name };
  }
  session.defaultSession.protocol.handle("orba-media", async (req) => {
    try {
      const { response, mime } = await retrieve(
        new URL(req.url).hostname,
        req.headers.get("range"),
      );
      const headers = new Headers({
        "Content-Type": mime,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      for (const name of ["Content-Length", "Accept-Ranges", "Content-Range"]) {
        if (response.headers.has(name)) headers.set(name, response.headers.get(name));
      }
      return new Response(response.body, { status: response.status, headers });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  return async (id) => {
    const { response, ext, name } = await retrieve(id);
    const { canceled, filePath } = await dialog.showSaveDialog({
      defaultPath: name || `orba-${id}.${ext}`,
    });
    if (canceled || !filePath) {
      await response.body.cancel();
      return;
    }
    const partial = `${filePath}.${randomUUID()}.partial`;
    try {
      await pipeline(
        Readable.fromWeb(response.body),
        createWriteStream(partial, { flags: "wx", mode: 0o600 }),
      );
      await rename(partial, filePath);
    } finally {
      await rm(partial, { force: true });
    }
  };
}
module.exports = {
  register,
  registerChatAsset,
  registerDocument,
  install,
  clear: () => artifacts.clear(),
};

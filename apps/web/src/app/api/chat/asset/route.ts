import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { readChatAsset } from "@/lib/chat-assets";
import { resolveByteRange } from "@/lib/media";

/**
 * Serves a generated chat image from Orba's own durable storage
 * (paul, 2026-12-09 — generated images must not depend on the
 * provider's expiring signed URLs). The file is resolved under
 * the CALLER's identity directory, so the URL carries no tenant
 * or user id and one user can never read another's images.
 */
export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  const params = new URL(request.url).searchParams;
  const conversationId = params.get("c") ?? "";
  const name = params.get("n") ?? "";
  if (!conversationId || !name) {
    return Response.json({ error: "c and n are required" }, { status: 400 });
  }
  const asset = await readChatAsset({
    identity: { tenantId: identity.tenantId, userId: identity.userId },
    conversationId,
    name,
  });
  if (!asset) return Response.json({ error: "Not found" }, { status: 404 });
  // Range support (desktop video seeking): authorization has already
  // happened above; a Range header only ever slices the owner's own bytes.
  const range = resolveByteRange(request.headers.get("range"), asset.bytes.length);
  if (range.kind === "unsatisfiable") {
    return Response.json(
      { error: "Range not satisfiable" },
      {
        status: 416,
        headers: {
          "Content-Range": `bytes */${asset.bytes.length}`,
          "Accept-Ranges": "bytes",
        },
      },
    );
  }
  const body =
    range.kind === "range" ? asset.bytes.subarray(range.start, range.end + 1) : asset.bytes;
  return new Response(new Uint8Array(body), {
    status: range.kind === "range" ? 206 : 200,
    headers: {
      "Content-Type": asset.contentType,
      "Content-Length": String(body.length),
      "Accept-Ranges": "bytes",
      ...(range.kind === "range"
        ? { "Content-Range": `bytes ${range.start}-${range.end}/${asset.bytes.length}` }
        : {}),
      // Private to the owner; the name is content-suffixed when a
      // same-name image differs, so a day of caching is safe.
      "Cache-Control": "private, max-age=86400",
    },
  });
}

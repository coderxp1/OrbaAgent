import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { readChatAsset } from "@/lib/chat-assets";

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
  return new Response(new Uint8Array(asset.bytes), {
    headers: {
      "Content-Type": asset.contentType,
      "Content-Length": String(asset.bytes.length),
      // Private to the owner; the name is content-suffixed when a
      // same-name image differs, so a day of caching is safe.
      "Cache-Control": "private, max-age=86400",
    },
  });
}

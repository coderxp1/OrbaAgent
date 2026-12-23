import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { listChatAssets } from "@/lib/chat-assets";

/**
 * The conversation's delivered media (cycle 105): the preview
 * panel lists what a run delivered into Orba storage for this
 * conversation — videos and images — so the finished work is
 * presented on the preview surface, not as links inside chat.
 * Owner-scoped exactly like the single-asset route: the directory
 * is resolved from the CALLER's identity.
 */
export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  const conversationId = new URL(request.url).searchParams.get("c") ?? "";
  if (!/^session_[0-9]{13}$/.test(conversationId)) {
    return Response.json({ media: [] });
  }
  const media = await listChatAssets({ identity, conversationId });
  return Response.json({ media });
}

import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import {
  getConversationStore,
  type ConversationMetaPatch,
  type StoredConversation,
} from "@/lib/conversations";

/**
 * Account-scoped conversation sync (paul, 2026-12-08): conversations
 * belong to the authenticated account, not to one browser's
 * localStorage. GET returns the caller's stored conversations, PUT
 * upserts one (monotonic by updatedAt), DELETE removes one. The
 * client merges this with its local cache on load and pushes the
 * active conversation while chatting.
 */

function toStored(value: unknown): StoredConversation | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !v.id || v.id.length > 128) return null;
  if (!Array.isArray(v.messages)) return null;
  const updatedAt = typeof v.updatedAt === "number" && Number.isFinite(v.updatedAt) ? v.updatedAt : Date.now();
  return {
    id: v.id,
    title: typeof v.title === "string" ? v.title.slice(0, 200) : "Conversation",
    messages: v.messages,
    createdAt: typeof v.createdAt === "number" && Number.isFinite(v.createdAt) ? v.createdAt : updatedAt,
    updatedAt,
  };
}

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  const store = getConversationStore();
  if (!store) return Response.json({ conversations: [] });
  const conversations = store.list({ tenantId: identity.tenantId, userId: identity.userId });
  return Response.json({ conversations });
}

export async function PUT(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  const store = getConversationStore();
  if (!store) return Response.json({ error: "Conversation store unavailable" }, { status: 503 });
  const body = (await request.json().catch(() => null)) as { conversation?: unknown } | null;
  const conversation = toStored(body?.conversation);
  if (!conversation) return Response.json({ error: "Invalid conversation" }, { status: 400 });
  try {
    const saved = store.upsert({ tenantId: identity.tenantId, userId: identity.userId }, conversation);
    return Response.json({ conversation: { id: saved.id, updatedAt: saved.updatedAt } });
  } catch {
    return Response.json({ error: "Conversation could not be stored" }, { status: 413 });
  }
}

/**
 * Toolbar metadata (paul, 2026-12-08): pin / archive / rename a
 * conversation without touching its messages. The change is
 * stored server-side, so it follows the account across browsers.
 */
export async function PATCH(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  const store = getConversationStore();
  if (!store) return Response.json({ error: "Conversation store unavailable" }, { status: 503 });
  const body = (await request.json().catch(() => null)) as {
    id?: unknown;
    pinned?: unknown;
    archived?: unknown;
    titleOverride?: unknown;
  } | null;
  if (!body || typeof body.id !== "string" || !body.id) {
    return Response.json({ error: "A conversation id is required" }, { status: 400 });
  }
  const patch: ConversationMetaPatch = {};
  if (typeof body.pinned === "boolean") patch.pinned = body.pinned;
  if (typeof body.archived === "boolean") patch.archived = body.archived;
  if (typeof body.titleOverride === "string" || body.titleOverride === null) {
    patch.titleOverride = body.titleOverride as string | null;
  }
  if (!Object.keys(patch).length) {
    return Response.json({ error: "Nothing to update" }, { status: 400 });
  }
  const updated = store.updateMeta({ tenantId: identity.tenantId, userId: identity.userId }, body.id, patch);
  if (!updated) return Response.json({ error: "Conversation not found" }, { status: 404 });
  return Response.json({
    conversation: {
      id: updated.id,
      title: updated.title,
      pinned: updated.pinned ?? false,
      archived: updated.archived ?? false,
      titleOverride: updated.titleOverride ?? null,
    },
  });
}

export async function DELETE(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  const store = getConversationStore();
  if (!store) return Response.json({ error: "Conversation store unavailable" }, { status: 503 });
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!id) return Response.json({ error: "id is required" }, { status: 400 });
  const removed = store.remove({ tenantId: identity.tenantId, userId: identity.userId }, id);
  return Response.json({ removed });
}

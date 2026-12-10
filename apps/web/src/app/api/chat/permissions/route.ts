import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import {
  decidePermissionRequest,
  getPermissionRequest,
  listPermissionRequests,
  type PermissionDecision,
  type PermissionRequestRecord,
} from "@/lib/permissions-store";

function serialize(record: PermissionRequestRecord) {
  return {
    id: record.id,
    tool: record.tool,
    summary: record.summary,
    status: record.status,
    decision: record.decision,
    createdAt: record.createdAt,
    decidedAt: record.decidedAt,
  };
}

/**
 * The conversation's permission cards (paul, 2026-12-08): the
 * chat UI polls this for the open conversation's requests and
 * posts the user's decision back. Everything is scoped to the
 * caller's own identity — a request id alone grants nothing.
 */

const DECISIONS: PermissionDecision[] = ["allow_once", "always_allow", "deny_once", "always_deny"];

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  const conversationId = new URL(request.url).searchParams.get("c") ?? "";
  if (!/^session_[0-9]{13}$/.test(conversationId)) {
    return Response.json({ error: "A valid conversation id is required" }, { status: 400 });
  }
  const requests = listPermissionRequests(
    { tenantId: identity.tenantId, userId: identity.userId },
    { conversationId, limit: 20 },
  );
  return Response.json({ requests: requests.map(serialize) });
}

export async function POST(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  let body: { requestId?: unknown; decision?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "A JSON body is required" }, { status: 400 });
  }
  const requestId = typeof body.requestId === "string" ? body.requestId : "";
  const decision = DECISIONS.includes(body.decision as PermissionDecision)
    ? (body.decision as PermissionDecision)
    : null;
  if (!requestId || !decision) {
    return Response.json({ error: "requestId and a valid decision are required" }, { status: 400 });
  }
  const scoped = { tenantId: identity.tenantId, userId: identity.userId };
  const existing = getPermissionRequest(scoped, requestId);
  if (!existing) return Response.json({ error: "Request not found" }, { status: 404 });
  // Cycle 115: a decision only counts while the request is still
  // pending. A request whose run already closed is expired (or was
  // already decided); recording the click anyway would tell the
  // user it took effect when nothing can act on it anymore — the
  // battery incident this fixes. Reject with the current record so
  // the card can flip to its true state.
  if (existing.status !== "pending") {
    return Response.json(
      {
        error:
          existing.status === "expired"
            ? "This request expired when its run ended — the decision was not recorded."
            : "This request has already been decided.",
        request: serialize(existing),
      },
      { status: 409 },
    );
  }
  const updated = decidePermissionRequest(scoped, requestId, decision);
  if (!updated) return Response.json({ error: "Request not found" }, { status: 404 });
  if (updated.decision !== decision) {
    // The request left "pending" between the check and the write
    // (its run closed in between): the decision did not take.
    return Response.json(
      {
        error: "This request expired when its run ended — the decision was not recorded.",
        request: serialize(updated),
      },
      { status: 409 },
    );
  }
  console.info(
    `[PERMISSIONS] decided request=${updated.id} tool=${updated.tool} decision=${decision} owner=${identity.userId}`,
  );
  return Response.json({ request: serialize(updated) });
}

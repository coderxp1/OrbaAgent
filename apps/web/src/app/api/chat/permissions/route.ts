import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import {
  decidePermissionRequest,
  listPermissionRequests,
  type PermissionDecision,
} from "@/lib/permissions-store";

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
  return Response.json({
    requests: requests.map((record) => ({
      id: record.id,
      tool: record.tool,
      summary: record.summary,
      status: record.status,
      decision: record.decision,
      createdAt: record.createdAt,
      decidedAt: record.decidedAt,
    })),
  });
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
  const updated = decidePermissionRequest(
    { tenantId: identity.tenantId, userId: identity.userId },
    requestId,
    decision,
  );
  if (!updated) return Response.json({ error: "Request not found" }, { status: 404 });
  console.info(
    `[PERMISSIONS] decided request=${updated.id} tool=${updated.tool} decision=${decision} owner=${identity.userId}`,
  );
  return Response.json({
    request: {
      id: updated.id,
      tool: updated.tool,
      summary: updated.summary,
      status: updated.status,
      decision: updated.decision,
      createdAt: updated.createdAt,
      decidedAt: updated.decidedAt,
    },
  });
}

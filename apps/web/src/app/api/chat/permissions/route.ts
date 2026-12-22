import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { getChatRunStore } from "@/lib/chat-runs";
import {
  dispatchPermissionRequest,
  notePermissionDeniedIfRunEnded,
  sweepConversationPermissions,
} from "@/lib/permission-resumption";
import {
  type PermissionDecision,
  type PermissionRequestRecord,
  countPendingPermissionRequestsByConversation,
  decidePermissionRequest,
  getPermissionRequest,
  listPermissionRequests,
} from "@/lib/permissions-store";

/**
 * Whether the run that created a request is still active, from
 * the run journal (cycle 126): the card's copy depends on it —
 * "the agent is paused" is only true while the creating call can
 * still be waiting. "unknown" covers requests whose creating run
 * is not journaled (direct/internal calls).
 */
function runState(record: PermissionRequestRecord): "active" | "ended" | "unknown" {
  if (!record.runId) return "unknown";
  try {
    const run = getChatRunStore()
      ?.listForConversation(record.conversationId, record.tenantId, record.userId)
      .find((entry) => entry.runId === record.runId);
    if (!run) return "unknown";
    return run.status === "running" ? "active" : "ended";
  } catch {
    return "unknown";
  }
}

function serialize(record: PermissionRequestRecord) {
  return {
    id: record.id,
    tool: record.tool,
    summary: record.summary,
    status: record.status,
    decision: record.decision,
    createdAt: record.createdAt,
    decidedAt: record.decidedAt,
    // Cycle 126: state the card renders truthfully from — the
    // creating run's state, the request's expiry horizon, and
    // the resumption dispatch outcome once an approval has been
    // acted on.
    runState: runState(record),
    expiresAt: record.expiresAt,
    dispatchStatus: record.dispatchStatus,
    dispatchOutcome: record.dispatchOutcome,
  };
}

/**
 * The conversation's permission cards (paul, 2026-12-08): the
 * chat UI polls this for the open conversation's requests and
 * posts the user's decision back. Everything is scoped to the
 * caller's own identity — a request id alone grants nothing.
 */

const DECISIONS: PermissionDecision[] = [
  "allow_once",
  "always_allow",
  "deny_once",
  "always_deny",
  // Core engine F2: run-scoped decisions; the store binds them
  // to the decided request's own run as a task grant.
  "allow_task",
  "deny_task",
];

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  const url = new URL(request.url);
  // Cycle 126 (R6): pending counts per conversation, for the
  // conversation-list badge — a card created while the user is
  // elsewhere must be discoverable within its TTL.
  if (url.searchParams.get("counts") === "1") {
    const counts = countPendingPermissionRequestsByConversation({
      tenantId: identity.tenantId,
      userId: identity.userId,
    });
    return Response.json({ counts });
  }
  const conversationId = url.searchParams.get("c") ?? "";
  if (!/^session_[0-9]{13}$/.test(conversationId)) {
    return Response.json({ error: "A valid conversation id is required" }, { status: 400 });
  }
  const scoped = { tenantId: identity.tenantId, userId: identity.userId };
  // Opening the conversation is a resumption trigger (cycle 126):
  // approvals decided while the user was away are dispatched, and
  // requests that crossed their TTL are reported as expired.
  // Fire-and-forget — the read below already reflects the stored
  // state, and the card's own polling picks up dispatch outcomes.
  void sweepConversationPermissions(scoped, conversationId).catch(() => {});
  const requests = listPermissionRequests(scoped, { conversationId, limit: 20 });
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
  // A decision only counts while the request is still pending.
  // Cycle 115 established that (a late click on a dead card must
  // never be recorded as if it took effect); cycle 126 keeps the
  // contract but changes what "dead" means: a request now dies by
  // its 24 h TTL or by decision, not by its run ending — and a
  // decision recorded while pending is always effective (the
  // in-band poll, a one-shot grant, or the resumption
  // dispatcher). Reject non-pending rows with the current record
  // so the card can flip to its true state.
  if (existing.status !== "pending") {
    return Response.json(
      {
        error:
          existing.status === "expired"
            ? "This request has expired — the decision was not recorded."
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
    // (its TTL lapsed, or another decision landed first): the
    // decision did not take.
    return Response.json(
      {
        error:
          updated.status === "expired"
            ? "This request has expired — the decision was not recorded."
            : "This request has already been decided.",
        request: serialize(updated),
      },
      { status: 409 },
    );
  }
  console.info(
    `[PERMISSIONS] decided request=${updated.id} tool=${updated.tool} decision=${decision} owner=${identity.userId}`,
  );
  // Cycle 126: the decision takes effect now. An approval whose
  // creating call is no longer waiting is dispatched by the
  // resumption service (exactly once, outcome reported in the
  // conversation); a run-ended denial is reported the same way.
  // Fire-and-forget — the sweeps on startup and conversation open
  // are the backstop, and the claim makes every path idempotent.
  if (decision === "allow_once" || decision === "always_allow" || decision === "allow_task") {
    void dispatchPermissionRequest(scoped, requestId).catch(() => {});
  } else {
    try {
      notePermissionDeniedIfRunEnded(scoped, requestId);
    } catch {}
  }
  return Response.json({ request: serialize(updated) });
}

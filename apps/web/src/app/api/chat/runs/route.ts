import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { cancelRegisteredRun, getChatRunStore } from "@/lib/chat-runs";
import { sweepConversationPermissions } from "@/lib/permission-resumption";
import { maybeResumeInterruptedRuns } from "@/lib/run-resume";

/**
 * Background chat runs: list the durable run journal for a conversation
 * (so a returning client can fold in work that finished while it was
 * away) and cancel a live run explicitly. Cancellation used to be a
 * side effect of the browser disconnecting; runs are now detached, so
 * this endpoint is the one place a run is stopped on request.
 */

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  const conversationId = new URL(request.url).searchParams.get("conversationId") ?? "";
  if (!conversationId) return Response.json({ error: "conversationId is required" }, { status: 400 });
  const store = getChatRunStore();
  if (!store) return Response.json({ runs: [] });
  const runs = store.listForConversation(conversationId, identity.tenantId, identity.userId);
  console.info(`[CHAT] run journal query conversation=${conversationId} found=${runs.length}`);
  // Cycle 126: opening a conversation is also the permission
  // resumption trigger — approvals decided while the user was
  // away dispatch, and stale pending requests are reported
  // expired. Fire-and-forget; the claim makes it idempotent.
  void sweepConversationPermissions(
    { tenantId: identity.tenantId, userId: identity.userId },
    conversationId,
  ).catch(() => {});
  // Cycle 103: reading a conversation's journal is also the resume
  // trigger — an interrupted run in this conversation is re-driven
  // (once) in the background, and the client's polling follows the
  // resumed run under the same trace id instead of failing.
  try {
    maybeResumeInterruptedRuns({ tenantId: identity.tenantId, userId: identity.userId, conversationId });
  } catch {}
  return Response.json({
    runs: runs.map((run) => ({
      runId: run.runId,
      traceId: run.traceId,
      status: run.status,
      text: run.text,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
      ...(run.trace ? { trace: run.trace } : {}),
      ...(run.result ? { result: run.result } : {}),
    })),
  });
}

export async function POST(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  const body = (await request.json().catch(() => ({}))) as { runId?: unknown; traceId?: unknown };
  const store = getChatRunStore();
  if (!store) return Response.json({ error: "Run journal unavailable" }, { status: 503 });
  let runId = typeof body.runId === "string" ? body.runId : undefined;
  if (!runId && typeof body.traceId === "string") {
    runId = store.getByTrace(body.traceId, identity.tenantId, identity.userId)?.runId;
  }
  if (!runId) return Response.json({ error: "Run not found" }, { status: 404 });
  const cancelled = cancelRegisteredRun(runId);
  if (cancelled) store.finish(runId, "cancelled");
  return Response.json({ runId, cancelled });
}

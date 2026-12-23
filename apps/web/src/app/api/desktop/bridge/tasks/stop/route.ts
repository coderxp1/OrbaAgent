import { authorize, resolveRequestIdentity, unauthorizedResponse } from "@/lib/auth/guard";
import { stopDesktopBridgeTask } from "@/lib/desktop-bridge";

/**
 * POST /api/desktop/bridge/tasks/stop — server-initiated stop
 * of one bridge task. The server task state changes first (a
 * stopped task accepts no further results and issues no
 * further steps), then the stop frame is published to the
 * desktop's stream. Idempotent: stopping a finished task
 * returns it unchanged.
 */
export async function POST(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const rejection = authorize(identity, mode, request);
  if (rejection) return rejection;
  if (!identity.authenticated) return unauthorizedResponse();
  const caller = { tenantId: identity.tenantId, userId: identity.userId };

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "Invalid JSON body", code: "BAD_REQUEST" }, { status: 400 });
  }
  const taskId = typeof body.taskId === "string" ? body.taskId : "";
  if (!taskId) {
    return Response.json({ error: "Missing taskId", code: "BAD_REQUEST" }, { status: 400 });
  }
  const task = stopDesktopBridgeTask(caller, taskId, { actor: "user" });
  if (!task) {
    return Response.json({ error: "Unknown task", code: "unknown-task" }, { status: 404 });
  }
  return Response.json({ task });
}

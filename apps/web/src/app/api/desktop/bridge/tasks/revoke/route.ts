import { authorize, resolveRequestIdentity, unauthorizedResponse } from "@/lib/auth/guard";
import { revokeDesktopBridgeTask } from "@/lib/desktop-bridge";

/**
 * POST /api/desktop/bridge/tasks/revoke — revoke one bridge
 * task's grant from the server. The task becomes terminal
 * (revoked): no further results are accepted, no further steps
 * are issued, and the revocation frame is published to the
 * desktop's stream.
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
  const task = revokeDesktopBridgeTask(caller, taskId);
  if (!task) {
    return Response.json({ error: "Unknown task", code: "unknown-task" }, { status: 404 });
  }
  return Response.json({ task });
}

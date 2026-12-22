import { authorize, resolveRequestIdentity, unauthorizedResponse } from "@/lib/auth/guard";
import { gateDesktopDevice, submitBridgeAck } from "@/lib/desktop-bridge";

/**
 * POST /api/desktop/bridge/ack — the desktop's per-step
 * acknowledgement ({deviceId, taskId, stepIndex, status}).
 * A duplicate acknowledgement is answered from the journal;
 * an acknowledgement for an unknown, finished or stopped task
 * is refused and journaled as such.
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
  const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
  if (!deviceId) {
    return Response.json({ error: "Missing deviceId", code: "BAD_REQUEST" }, { status: 400 });
  }
  const gate = gateDesktopDevice(caller, deviceId);
  if (!gate.ok) {
    return Response.json(
      { error: "This desktop is not an active bridge device for the account", code: gate.reason },
      { status: 403 },
    );
  }
  const result = submitBridgeAck(caller, deviceId, {
    taskId: typeof body.taskId === "string" ? body.taskId : "",
    stepIndex: typeof body.stepIndex === "number" ? body.stepIndex : -1,
    status: typeof body.status === "string" ? body.status : "started",
  });
  if (!result.accepted) {
    return Response.json(
      { error: `Acknowledgement refused: ${result.reason}`, code: result.reason },
      { status: 409 },
    );
  }
  return Response.json({ accepted: true, duplicate: result.duplicate });
}

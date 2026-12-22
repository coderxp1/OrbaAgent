import { authorize, resolveRequestIdentity, unauthorizedResponse } from "@/lib/auth/guard";
import { gateDesktopDevice, submitBridgeStopNotification } from "@/lib/desktop-bridge";

/**
 * POST /api/desktop/bridge/stop — the desktop's stop
 * notification ({deviceId, taskId?, source, panic}). The
 * client's global stop is local-first and never depends on
 * this call; the notification exists so the server-side task
 * state stops too — the named task's grant dies here, and no
 * further results are accepted for it. With no taskId, every
 * active task of the device is stopped.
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
  const outcome = submitBridgeStopNotification(caller, deviceId, {
    taskId: typeof body.taskId === "string" ? body.taskId : null,
    source: typeof body.source === "string" ? body.source : "local",
    panic: body.panic === true,
  });
  return Response.json({ stopped: outcome.stopped });
}

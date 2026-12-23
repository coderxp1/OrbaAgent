import { authorize, resolveRequestIdentity, unauthorizedResponse } from "@/lib/auth/guard";
import { gateDesktopDevice, submitInFlightReport } from "@/lib/desktop-bridge";

/**
 * POST /api/desktop/bridge/report — the desktop client's
 * in-flight report, sent on (re)connect BEFORE its task stream
 * opens (COMPUTER-USE-DESIGN.md §2). This is also the device
 * registration point: the device id in the body is bound to the
 * authenticated account identity here.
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
  const gate = gateDesktopDevice(caller, deviceId, { register: true });
  if (!gate.ok) {
    return Response.json(
      { error: "This desktop is revoked for the account", code: gate.reason },
      { status: 403 },
    );
  }
  const inFlight = Array.isArray(body.inFlight) ? body.inFlight : [];
  const result = submitInFlightReport(caller, deviceId, inFlight as never[]);
  return Response.json({ accepted: true, registered: gate.registered, tasks: result.tasks });
}

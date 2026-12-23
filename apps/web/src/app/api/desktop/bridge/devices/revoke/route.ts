import { authorize, resolveRequestIdentity, unauthorizedResponse } from "@/lib/auth/guard";
import { revokeDesktopBridgeDevice } from "@/lib/desktop-bridge";

/**
 * POST /api/desktop/bridge/devices/revoke — revoke a desktop
 * bridge device for the account: its active tasks are revoked
 * with it, its streams are closed, and any later channel call
 * from the device is refused at the gate. Revocation is
 * immediate and is the server half of the bridge's revocation
 * story (the device's local policy store stays the user's own;
 * this revokes the account's trust in the device, not the
 * device's local grants).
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
  const device = revokeDesktopBridgeDevice(caller, deviceId);
  if (!device) {
    return Response.json({ error: "Unknown device", code: "device-unknown" }, { status: 404 });
  }
  return Response.json({ device });
}

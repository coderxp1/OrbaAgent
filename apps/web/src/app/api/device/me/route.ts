import { authenticateDeviceRequest } from "@/lib/auth/device-auth";

/**
 * Device + account status for the panel header (R2.3): who this
 * device is paired as, and the registry row's own view of itself.
 * Read-only; bearer + active row, no proof-of-possession (R3.2).
 */

const ROUTE = "/api/device/me";

export async function GET(request: Request) {
  const auth = await authenticateDeviceRequest(request, {
    scope: "device.self",
    route: ROUTE,
    action: "device.me",
  });
  if (!auth.ok) return auth.response;
  const device = auth.device;
  return Response.json({
    device: {
      deviceId: device.deviceId,
      label: device.label,
      browser: device.browser,
      extensionVersion: device.extensionVersion,
      state: device.state,
      scopes: device.scopes,
      pairedAt: device.pairedAt,
      lastSeenAt: device.lastSeenAt,
    },
    account: { tenantId: auth.identity.tenantId, userId: auth.identity.userId },
  });
}

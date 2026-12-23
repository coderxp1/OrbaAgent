import { authenticateDeviceRequest } from "@/lib/auth/device-auth";
import { getDeviceChannelTracker } from "@/lib/auth/device-channel";
import { getDeviceStore } from "@/lib/auth/device-store";

/**
 * Self-revocation (R4.2): the extension's sign-out path. This is not
 * merely a local wipe — the registry row goes `revoked`, which kills
 * every outstanding device token on its next request (R4.1), closes
 * the channel server-side, and retires the (deviceId, key) pair for
 * good. State-changing: scope `device.self` + proof-of-possession.
 */

const ROUTE = "/api/device/revoke";

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const auth = await authenticateDeviceRequest(request, {
    scope: "device.self",
    pop: true,
    body: body ?? {},
    route: ROUTE,
    action: "device.revoke",
  });
  if (!auth.ok) return auth.response;
  const store = getDeviceStore();
  const now = Date.now();
  store.revokeDevice(auth.device.deviceId, { actor: "user-device", reason: "self-revoke", now });
  getDeviceChannelTracker(store).closeSession(auth.device.deviceId);
  store.recordAudit(
    {
      tenantId: auth.identity.tenantId,
      userId: auth.identity.userId,
      deviceId: auth.device.deviceId,
      clientType: "extension",
      tokenId: auth.claims.tokenId,
      scope: "device.self",
      route: ROUTE,
      action: "device.revoke",
      popOutcome: "verified",
      revocationActor: "user-device",
      revocationReason: "self-revoke",
      outcome: "revoked",
    },
    now,
  );
  return Response.json({ revoked: true }, { headers: { "Cache-Control": "no-store" } });
}

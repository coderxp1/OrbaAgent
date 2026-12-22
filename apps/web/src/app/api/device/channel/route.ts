import { authenticateDeviceRequest } from "@/lib/auth/device-auth";
import { getDeviceChannelTracker } from "@/lib/auth/device-channel";
import { getDeviceStore } from "@/lib/auth/device-store";
import { jsonError } from "@/lib/auth/flows";

/**
 * Channel upgrade handshake (R2.3/R3.2, decision §3.2).
 *
 * GET issues a single-use upgrade nonce for the authenticated device.
 * POST confirms it with a device-key proof-of-possession whose signed
 * body carries the nonce: the upgrade requires BOTH a valid device
 * token and a signature from the registered key over the
 * server-issued nonce. Confirmation opens a new session epoch in the
 * store and the channel tracker; traffic from any older epoch is
 * dead from that moment. No cookie is accepted as channel auth
 * (R7.3) — this route authenticates only via authenticateDeviceRequest.
 */

const ROUTE = "/api/device/channel";

export async function GET(request: Request) {
  const auth = await authenticateDeviceRequest(request, {
    scope: "channel",
    route: ROUTE,
    action: "channel.upgrade.nonce",
  });
  if (!auth.ok) return auth.response;
  const store = getDeviceStore();
  const { nonce, expiresAt } = store.issueUpgradeNonce(auth.device.deviceId, Date.now());
  return Response.json(
    { upgradeNonce: nonce, expiresAt },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const auth = await authenticateDeviceRequest(request, {
    scope: "channel",
    pop: true,
    body: body ?? {},
    route: ROUTE,
    action: "channel.upgrade",
  });
  if (!auth.ok) return auth.response;
  const upgradeNonce = typeof body?.upgradeNonce === "string" ? body.upgradeNonce : "";
  if (!upgradeNonce) return jsonError(400, "INVALID_NONCE", "upgradeNonce is required");
  const store = getDeviceStore();
  const now = Date.now();
  const epoch = store.confirmUpgradeNonce(auth.device.deviceId, upgradeNonce, now);
  if (epoch === null) return jsonError(403, "UPGRADE_REJECTED", "Upgrade nonce is not valid");
  getDeviceChannelTracker(store).adoptEpoch(auth.device.deviceId, epoch);
  store.recordAudit(
    {
      tenantId: auth.identity.tenantId,
      userId: auth.identity.userId,
      deviceId: auth.device.deviceId,
      clientType: "extension",
      tokenId: auth.claims.tokenId,
      scope: "channel",
      route: ROUTE,
      action: "channel.upgrade",
      sessionEpoch: epoch,
      popOutcome: "verified",
      outcome: "open",
    },
    now,
  );
  return Response.json({ epoch, deviceId: auth.device.deviceId });
}

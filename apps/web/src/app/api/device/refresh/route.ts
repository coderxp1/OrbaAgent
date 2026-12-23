import { authenticateDeviceRequest } from "@/lib/auth/device-auth";
import { getDeviceStore } from "@/lib/auth/device-store";
import {
  type DeviceScope,
  deviceTokenSecret,
  isDeviceScope,
  mintDeviceToken,
} from "@/lib/auth/device-token";
import { jsonError, rateLimited } from "@/lib/auth/flows";

/**
 * Device-token refresh (M1/R2.2). There is no refresh token: the
 * extension proves possession of the device key (R3.2) and receives a
 * new short-lived access token, only while the device row is active
 * (the auth helper has already enforced that). Scopes can narrow at
 * refresh, never widen (T5): the refreshed token's scopes are the
 * intersection of the request, the presented token and the scopes
 * granted to the device at pairing. Capped per device (R5.2).
 */

const ROUTE = "/api/device/refresh";

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { scopes?: unknown } | null;
  const auth = await authenticateDeviceRequest(request, {
    scope: "device.self",
    pop: true,
    body: (body ?? {}) as Record<string, unknown>,
    route: ROUTE,
    action: "device.refresh",
  });
  if (!auth.ok) return auth.response;
  if (rateLimited(`device-refresh:${auth.device.deviceId}`, 60, 60 * 60_000))
    return jsonError(429, "RATE_LIMITED", "Too many refresh requests");
  const granted = new Set<DeviceScope>(auth.device.scopes);
  const presented = new Set<DeviceScope>(auth.claims.scopes);
  let scopes = auth.device.scopes.filter((scope) => presented.has(scope));
  if (Array.isArray(body?.scopes)) {
    const requested = body.scopes.filter(isDeviceScope);
    scopes = scopes.filter((scope) => requested.includes(scope) && granted.has(scope));
    if (scopes.length === 0)
      return jsonError(400, "INVALID_SCOPES", "Requested scopes are not a subset of the grant");
  }
  let secret: string;
  try {
    secret = deviceTokenSecret();
  } catch {
    return jsonError(503, "DEVICE_AUTH_NOT_CONFIGURED", "Device sign-in is not configured");
  }
  const minted = mintDeviceToken(secret, {
    tenantId: auth.identity.tenantId,
    userId: auth.identity.userId,
    deviceId: auth.device.deviceId,
    scopes,
  });
  if (!minted)
    return jsonError(503, "DEVICE_AUTH_NOT_CONFIGURED", "Device sign-in is not configured");
  getDeviceStore().recordAudit(
    {
      tenantId: auth.identity.tenantId,
      userId: auth.identity.userId,
      deviceId: auth.device.deviceId,
      clientType: "extension",
      tokenId: minted.claims.tokenId,
      scope: "device.self",
      route: ROUTE,
      action: "device.refresh",
      popOutcome: "verified",
      outcome: "ok",
    },
    Date.now(),
  );
  return Response.json(
    {
      deviceToken: minted.token,
      tokenType: "Bearer",
      expiresAt: new Date(minted.claims.expiresAt * 1000).toISOString(),
      deviceId: auth.device.deviceId,
      scopes: minted.claims.scopes,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

import {
  POP_TIMESTAMP_WINDOW_MS,
  popCanonicalString,
  verifyDevicePopSignature,
} from "./device-pop";
import { type DeviceRecord, type DeviceStore, getDeviceStore } from "./device-store";
import {
  DEVICE_MAX_PAIRING_AGE_MS,
  type DeviceScope,
  type DeviceTokenClaims,
  deviceTokenSecret,
  verifyDeviceToken,
} from "./device-token";
import { jsonError } from "./flows";

/**
 * Authentication for the /api/device/* family (EXTENSION-AUTH-DECISION
 * R2.4/R3/R4.1).
 *
 * Device routes authenticate ONLY here: a server-minted device token
 * as bearer, the device registry row consulted on every request (so
 * revocation is immediate, R4.1 — the deliberate departure from the
 * stateless web session), the route's single named scope, and — for
 * state-changing calls — device-key proof-of-possession (R3.2). No
 * cookie, API key, session token, run token or MCP token is consulted
 * or accepted here, and this helper is never used by non-device
 * routes: the two auth worlds do not mix (R2.4).
 *
 * A PoP failure is a 403 with NO state change, is audit-logged with
 * its reason, and counts toward the compromise-signal thresholds
 * (R3.3/R5.3).
 */

export interface DeviceAuthSuccess {
  ok: true;
  identity: { tenantId: string; userId: string };
  device: DeviceRecord;
  claims: DeviceTokenClaims;
}

export interface DeviceAuthFailure {
  ok: false;
  response: Response;
}

export type DeviceAuthResult = DeviceAuthSuccess | DeviceAuthFailure;

export interface DeviceAuthOptions {
  /** The single scope the route requires (R2.3). */
  scope: DeviceScope;
  /** Require device-key proof-of-possession (state-changing calls, R3.2). */
  pop?: boolean;
  /** The parsed JSON body; required when `pop` is set. */
  body?: Record<string, unknown> | null;
  store?: DeviceStore;
  env?: Record<string, string | undefined>;
  now?: number;
  /** Route + action labels for the audit journal (R6.1). */
  route?: string;
  action?: string;
}

function unauthenticated(): DeviceAuthFailure {
  return { ok: false, response: jsonError(401, "UNAUTHENTICATED", "Authentication required") };
}

export function readDeviceBearer(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export async function authenticateDeviceRequest(
  request: Request,
  options: DeviceAuthOptions,
): Promise<DeviceAuthResult> {
  const store = options.store ?? getDeviceStore();
  const now = options.now ?? Date.now();
  const token = readDeviceBearer(request);
  if (!token) return unauthenticated();

  let secret: string;
  try {
    secret = deviceTokenSecret(options.env ?? process.env);
  } catch {
    return {
      ok: false,
      response: jsonError(503, "DEVICE_AUTH_NOT_CONFIGURED", "Device sign-in is not configured"),
    };
  }
  const claims = verifyDeviceToken(secret, token, now);
  if (!claims) return unauthenticated();

  const device = store.getDevice(claims.deviceId);
  if (!device || device.tenantId !== claims.tenantId || device.userId !== claims.userId)
    return unauthenticated();
  // R4.1: the registry row decides, on every request. A token whose
  // device is not active — pending, revoked, or expired — is dead,
  // however fresh the token itself is.
  if (device.state !== "active") return unauthenticated();
  if (now - device.createdAt > DEVICE_MAX_PAIRING_AGE_MS) {
    store.expireDevice(device.deviceId, now);
    store.recordAudit(
      {
        tenantId: device.tenantId,
        userId: device.userId,
        deviceId: device.deviceId,
        clientType: "extension",
        tokenId: claims.tokenId,
        route: options.route ?? null,
        action: options.action ?? "device.authenticate",
        outcome: "pairing-expired",
      },
      now,
    );
    return unauthenticated();
  }

  if (!claims.scopes.includes(options.scope)) {
    return {
      ok: false,
      response: jsonError(403, "INSUFFICIENT_SCOPE", "The device token lacks the required scope"),
    };
  }

  if (options.pop) {
    const failure = verifyPop(request, options, store, device, claims, now);
    if (failure) return failure;
  }

  store.touchDevice(device.deviceId, now);
  return {
    ok: true,
    identity: { tenantId: claims.tenantId, userId: claims.userId },
    device,
    claims,
  };
}

function verifyPop(
  request: Request,
  options: DeviceAuthOptions,
  store: DeviceStore,
  device: DeviceRecord,
  claims: DeviceTokenClaims,
  now: number,
): DeviceAuthFailure | null {
  const fail = (reason: string): DeviceAuthFailure => {
    store.recordAudit(
      {
        tenantId: device.tenantId,
        userId: device.userId,
        deviceId: device.deviceId,
        clientType: "extension",
        tokenId: claims.tokenId,
        scope: options.scope,
        route: options.route ?? null,
        action: options.action ?? "device.authenticate",
        popOutcome: reason,
        outcome: "pop-rejected",
      },
      now,
    );
    store.recordSignal(device.deviceId, "pop-failure", now);
    return {
      ok: false,
      response: jsonError(403, "POP_VERIFICATION_FAILED", "Device proof-of-possession failed"),
    };
  };

  const body = options.body;
  if (!body || typeof body !== "object") return fail("missing-body");
  const timestamp = body.popTimestamp;
  const nonce = body.popNonce;
  const signature = body.popSignature;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp))
    return fail("missing-timestamp");
  if (typeof nonce !== "string" || nonce.length < 8 || nonce.length > 128)
    return fail("missing-nonce");
  if (typeof signature !== "string" || !signature) return fail("missing-signature");
  if (Math.abs(now - timestamp) > POP_TIMESTAMP_WINDOW_MS) return fail("stale-timestamp");

  const canonical = popCanonicalString({
    method: request.method,
    path: new URL(request.url).pathname,
    body,
    timestamp,
    nonce,
  });
  if (!verifyDevicePopSignature(device.publicKey, canonical, signature))
    return fail("bad-signature");
  // The nonce is consumed only after the signature verifies, and is
  // single-use: replaying a fully valid signed request fails here.
  if (!store.consumePopNonce(device.deviceId, nonce, now)) return fail("nonce-replay");
  return null;
}

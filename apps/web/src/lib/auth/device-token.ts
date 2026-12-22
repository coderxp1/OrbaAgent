import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * Device access tokens (EXTENSION-AUTH-DECISION M1 / R2).
 *
 * At extension redeem the server validates the paired Supabase session
 * server-side — exactly like desktop redeem — and then mints one of
 * these instead of returning the session. The extension therefore
 * never possesses a Supabase token: this token is audience-confined to
 * the /api/device/* family, bound to one (tenant, user, device,
 * device key), scope-confined (R2.3), short-lived (R2.2), and —
 * unlike the stateless web session cookie — revocable immediately,
 * because validation consults the device registry row on every
 * request (R4.1, enforced in device-auth.ts).
 *
 * Construction follows session.ts: `d1.<base64url(payload)>.<HMAC>`,
 * with the signing key domain-separated from ORBA_SESSION_SECRET
 * under its own prefix, as run-token.ts and desktop-handoff.ts do.
 * A device token is not a session token, an API key, a run token or
 * an MCP token, and none of those is a device token, on any route:
 * the prefix, the key derivation and the claim checks all differ.
 */

const TOKEN_PREFIX = "d1";
export const DEVICE_TOKEN_AUDIENCE = "orba-device";
export const DEVICE_CLIENT_TYPE = "extension";
/** R2.2: access-token TTL ≤ 1 hour (the SESSION_TTL_SECONDS precedent). */
export const DEVICE_TOKEN_TTL_SECONDS = 60 * 60;
/** R2.2: a pairing older than this must re-pair. */
export const DEVICE_MAX_PAIRING_AGE_MS = 90 * 24 * 60 * 60_000;

/** The complete scope vocabulary of the device family (R2.3). */
export const DEVICE_SCOPES = [
  "permissions.read",
  "permissions.decide",
  "runs.read",
  "runs.cancel",
  "channel",
  "device.self",
] as const;
export type DeviceScope = (typeof DEVICE_SCOPES)[number];

export function isDeviceScope(value: unknown): value is DeviceScope {
  return typeof value === "string" && (DEVICE_SCOPES as readonly string[]).includes(value);
}

export interface DeviceTokenClaims {
  tenantId: string;
  userId: string;
  deviceId: string;
  scopes: DeviceScope[];
  issuedAt: number;
  expiresAt: number;
  tokenId: string;
}

/**
 * The configured session secret (same sources and ambiguity rules as
 * desktop-handoff's). Returns "" when unconfigured; minting and
 * verification fail closed in that case, which is what makes the
 * extension routes 503 without ORBA_SESSION_SECRET (R1.2).
 */
export function deviceTokenSecret(env: Record<string, string | undefined> = process.env): string {
  const file = (env.ORBA_SESSION_SECRET_FILE || "").trim();
  if (file && (env.ORBA_SESSION_SECRET || "").trim())
    throw new Error("Ambiguous session secret configuration");
  if (file) return readFileSync(file, "utf8").trim();
  return (env.ORBA_SESSION_SECRET || "").trim();
}

function signingKey(secret: string): Buffer | null {
  if (!secret || secret.length < 32) return null;
  return createHmac("sha256", secret).update("orba-device-token-v1").digest();
}

function sign(key: Buffer, signingInput: string): string {
  return createHmac("sha256", key).update(signingInput, "utf8").digest("base64url");
}

export interface MintedDeviceToken {
  token: string;
  claims: DeviceTokenClaims;
}

/** Mint a device token. Returns `null` when no usable secret is configured. */
export function mintDeviceToken(
  secret: string,
  input: { tenantId: string; userId: string; deviceId: string; scopes: DeviceScope[] },
  now: number = Date.now(),
  ttlSeconds: number = DEVICE_TOKEN_TTL_SECONDS,
): MintedDeviceToken | null {
  const key = signingKey(secret);
  if (!key) return null;
  const claims: DeviceTokenClaims = {
    tenantId: input.tenantId,
    userId: input.userId,
    deviceId: input.deviceId,
    scopes: [...input.scopes],
    issuedAt: Math.floor(now / 1000),
    expiresAt: Math.floor(now / 1000) + ttlSeconds,
    tokenId: randomUUID(),
  };
  const body = {
    t: claims.tenantId,
    u: claims.userId,
    d: claims.deviceId,
    ct: DEVICE_CLIENT_TYPE,
    aud: DEVICE_TOKEN_AUDIENCE,
    sc: claims.scopes,
    iat: claims.issuedAt,
    e: claims.expiresAt,
    jti: claims.tokenId,
  };
  const encoded = Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
  const signingInput = `${TOKEN_PREFIX}.${encoded}`;
  return { token: `${signingInput}.${sign(key, signingInput)}`, claims };
}

/**
 * Verify a device token. Constant-time signature comparison; rejects
 * on ANY claim mismatch (prefix, audience, client type, scope shape,
 * expiry) — a token minted for anything else is not a device token.
 */
export function verifyDeviceToken(
  secret: string,
  token: string,
  now: number = Date.now(),
): DeviceTokenClaims | null {
  const key = signingKey(secret);
  if (!key || !token || token.length > 4096) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [prefix, encoded, signature] = parts;
  if (prefix !== TOKEN_PREFIX) return null;

  const expected = Buffer.from(sign(key, `${prefix}.${encoded}`), "base64url");
  const presented = Buffer.from(signature, "base64url");
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) return null;

  let body: {
    t?: unknown;
    u?: unknown;
    d?: unknown;
    ct?: unknown;
    aud?: unknown;
    sc?: unknown;
    iat?: unknown;
    e?: unknown;
    jti?: unknown;
  };
  try {
    body = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as typeof body;
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof body.t !== "string" || !body.t.trim()) return null;
  if (typeof body.u !== "string" || !body.u.trim()) return null;
  if (typeof body.d !== "string" || !body.d.trim()) return null;
  if (body.ct !== DEVICE_CLIENT_TYPE) return null;
  if (body.aud !== DEVICE_TOKEN_AUDIENCE) return null;
  if (!Array.isArray(body.sc) || body.sc.length === 0 || !body.sc.every(isDeviceScope)) return null;
  if (typeof body.iat !== "number" || !Number.isFinite(body.iat)) return null;
  if (typeof body.e !== "number" || !Number.isFinite(body.e)) return null;
  if (typeof body.jti !== "string" || !body.jti) return null;
  if (body.e * 1000 <= now) return null;

  return {
    tenantId: body.t,
    userId: body.u,
    deviceId: body.d,
    scopes: body.sc as DeviceScope[],
    issuedAt: body.iat,
    expiresAt: body.e,
    tokenId: body.jti,
  };
}

/** SHA-256 of a token, for audit correlation without storing bearers. */
export function deviceTokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

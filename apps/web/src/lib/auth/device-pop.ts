import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";

/**
 * Device-key proof-of-possession (EXTENSION-AUTH-DECISION R3).
 *
 * The extension holds an Ed25519 keypair whose private half never
 * leaves the device (WebCrypto, non-extractable, client-side). The
 * server binds the public half to the device record at pairing and
 * requires a signature from it at redeem, at refresh, at channel
 * upgrade, and on every state-changing /api/device/* call — so a
 * leaked bearer token (or a leaked grant code + verifier) is not
 * sufficient from a different machine.
 *
 * Canonical string (R3.1), versioned so the scheme can evolve:
 *
 *   ORBA-DEVICE-POP-V1
 *   <METHOD>
 *   <path>
 *   <hex SHA-256 of the canonical-JSON request body, signature field excluded>
 *   <timestamp, epoch ms>
 *   <single-use nonce>
 *
 * The body fields `popTimestamp`, `popNonce` and `popSignature` carry
 * the proof inside the JSON body of the POST they authenticate; the
 * hashed body is the canonical JSON of every other field, so client
 * and server agree byte-for-byte regardless of key order or spacing.
 */

export const POP_CANONICAL_VERSION = "ORBA-DEVICE-POP-V1";
/** R3.1: timestamps outside a ±60 s window are rejected. */
export const POP_TIMESTAMP_WINDOW_MS = 60_000;

/** Deterministic JSON: object keys sorted recursively, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** The request body with the proof's own signature field removed. */
export function popBodyForHash(body: Record<string, unknown>): Record<string, unknown> {
  const { popSignature: _excluded, ...rest } = body;
  return rest;
}

export interface PopCanonicalInput {
  method: string;
  path: string;
  /** The full parsed JSON body (the signature field is stripped here). */
  body: Record<string, unknown>;
  timestamp: number;
  nonce: string;
}

export function popCanonicalString(input: PopCanonicalInput): string {
  const bodyHash = createHash("sha256")
    .update(canonicalJson(popBodyForHash(input.body)), "utf8")
    .digest("hex");
  return [
    POP_CANONICAL_VERSION,
    input.method.toUpperCase(),
    input.path,
    bodyHash,
    String(input.timestamp),
    input.nonce,
  ].join("\n");
}

/** DER prefix that wraps a raw 32-byte Ed25519 public key as SPKI. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function publicKeyFromRaw(raw: Buffer): KeyObject {
  if (raw.length !== 32) throw new Error("Ed25519 public key must be 32 bytes");
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

/** Raw public keys travel base64url-encoded (43 chars for 32 bytes). */
export function validDevicePublicKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(value) &&
    Buffer.from(value, "base64url").length === 32
  );
}

export function verifyDevicePopSignature(
  publicKeyBase64url: string,
  canonical: string,
  signatureBase64url: string,
): boolean {
  try {
    if (!validDevicePublicKey(publicKeyBase64url)) return false;
    if (typeof signatureBase64url !== "string" || !/^[A-Za-z0-9_-]+$/.test(signatureBase64url))
      return false;
    const signature = Buffer.from(signatureBase64url, "base64url");
    if (signature.length !== 64) return false;
    return cryptoVerify(
      null,
      Buffer.from(canonical, "utf8"),
      publicKeyFromRaw(Buffer.from(publicKeyBase64url, "base64url")),
      signature,
    );
  } catch {
    return false;
  }
}

/** Device IDs are client-generated UUIDs (or equally opaque tokens). */
export function validDeviceId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9-]{8,64}$/.test(value);
}

/** Chrome/Edge extension IDs and unpacked-build equivalents. */
export function validExtensionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(value);
}

// --- Signing side -----------------------------------------------------
// Used by tests, and the reference for what the extension's WebCrypto
// signer produces client-side (same canonical string, Ed25519).

export interface DeviceKeyPair {
  publicKeyBase64url: string;
  privateKey: KeyObject;
}

export function generateDeviceKeyPair(): DeviceKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return {
    publicKeyBase64url: Buffer.from(der.subarray(der.length - 32)).toString("base64url"),
    privateKey,
  };
}

export function signDevicePop(privateKey: KeyObject, canonical: string): string {
  return cryptoSign(null, Buffer.from(canonical, "utf8"), privateKey).toString("base64url");
}

export function privateKeyFromPem(pem: string): KeyObject {
  return createPrivateKey(pem);
}

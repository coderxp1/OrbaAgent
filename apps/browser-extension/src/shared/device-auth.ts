/**
 * Device-token auth — client half (EXTENSION-AUTH-DECISION M1/M2/R3).
 *
 * The credential the extension holds is a server-minted DEVICE TOKEN
 * (prefix `d1.`), minted at redeem and bound to this device's key —
 * never a Supabase session: the raw session is validated server-side
 * at redeem and never leaves the server. All traffic goes to the
 * /api/device/* family (plus the pre-token redeem endpoint); no
 * pre-existing route is ever called with the bearer (M2), and every
 * fetch uses credentials: "omit" so the browser's web-session cookies
 * can never leak into a device call (R7.1).
 *
 * State-changing calls carry a device-key proof-of-possession: an
 * Ed25519 signature over the canonical string below, byte-identical
 * to the server's (apps/web/src/lib/auth/device-pop.ts). The body
 * fields popTimestamp / popNonce / popSignature carry the proof; the
 * hashed body is the canonical JSON of every other field.
 */

export const POP_CANONICAL_VERSION = "ORBA-DEVICE-POP-V1";

/** Deterministic JSON: object keys sorted recursively, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface PopCanonicalInput {
  method: string;
  path: string;
  /** The full request body (the signature field is stripped here). */
  body: Record<string, unknown>;
  timestamp: number;
  nonce: string;
}

export async function buildPopCanonical(input: PopCanonicalInput): Promise<string> {
  const { popSignature: _excluded, ...rest } = input.body;
  const bodyHash = await sha256Hex(canonicalJson(rest));
  return [
    POP_CANONICAL_VERSION,
    input.method.toUpperCase(),
    input.path,
    bodyHash,
    String(input.timestamp),
    input.nonce,
  ].join("\n");
}

/** Signs a canonical string with the device key (WebCrypto, non-extractable). */
export type DevicePopSigner = (canonical: string) => Promise<string>;

export function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

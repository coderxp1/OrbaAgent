import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { sqliteDesktopGrantStore } from "./desktop-grant-store";
import {
  DESKTOP_GRANT_TTL_MS,
  type DesktopGrantRecord,
  type DesktopGrantStore,
  type DesktopSession,
  digest,
  validCode,
} from "./desktop-handoff";

/**
 * Extension pairing grants (EXTENSION-AUTH-DECISION M3/M4, R1).
 *
 * The desktop handoff cloned for the browser extension, with the
 * deltas the security decision binds:
 *
 * - Client-type separation is structural (M3): grants are recorded
 *   with `clientType: "extension"` in the shared grant store, and the
 *   store this module uses only ever takes extension rows — a desktop
 *   code presented here (or an extension code presented to desktop)
 *   is rejected WITHOUT being consumed.
 * - The grant additionally binds the device (deviceId + Ed25519
 *   public key) and the target extension ID (M4/R1.1), plus the
 *   account the session belonged to at finish time, so redeem can
 *   check the validated session is the grant's own (R1.3).
 * - The stored session is encrypted under a key derived from
 *   ORBA_SESSION_SECRET with a domain-separation prefix DISTINCT
 *   from desktop's (R1.2), so the two client families' ciphertexts
 *   are not interchangeable.
 * - Inherited verbatim (R1.2): 256-bit code stored as SHA-256 digest
 *   only, PKCE-style verifier whose digest is the bound challenge,
 *   90 s TTL, atomic single-use take, environment namespacing, and
 *   both flows unavailable (503 at the route) without the secret.
 * - Polling redeem (R1.5): take-by-challenge is a store operation
 *   with the same atomicity and client-type filter as take-by-code.
 */

export interface ExtensionDeviceBinding {
  deviceId: string;
  /** Raw Ed25519 public key, base64url (43 chars). */
  devicePublicKey: string;
  extensionId: string;
  /** Account the session belonged to when the grant was created. */
  userId: string;
}

export interface ExtensionGrantDeps {
  store?: DesktopGrantStore;
  secret?: string;
  now?: number;
}

function encryptionKey(secret: string): Buffer {
  if (!secret || secret.length < 32) throw new Error("Extension handoff is not configured");
  return createHash("sha256").update("orba-extension-handoff-v1:").update(secret).digest();
}

function configuredSecret(env: Record<string, string | undefined>): string {
  const file = (env.ORBA_SESSION_SECRET_FILE || "").trim();
  if (file && (env.ORBA_SESSION_SECRET || "").trim())
    throw new Error("Ambiguous session secret configuration");
  if (file) return readFileSync(file, "utf8").trim();
  return (env.ORBA_SESSION_SECRET || "").trim();
}

/** The store this flow uses: the shared grant store, extension-typed. */
export function extensionGrantStore(
  options: { dbFile?: string; environment?: string; env?: Record<string, string | undefined> } = {},
): DesktopGrantStore {
  return sqliteDesktopGrantStore({ ...options, clientType: "extension" });
}

function defaultStore(): DesktopGrantStore {
  return extensionGrantStore();
}

function requireStoreOps(
  store: DesktopGrantStore,
): Required<
  Pick<DesktopGrantStore, "peek" | "peekByChallenge" | "takeByChallenge" | "burnByChallenge">
> {
  if (!store.peek || !store.peekByChallenge || !store.takeByChallenge || !store.burnByChallenge)
    throw new Error("Extension grant store is missing the device grant operations");
  return store as Required<
    Pick<DesktopGrantStore, "peek" | "peekByChallenge" | "takeByChallenge" | "burnByChallenge">
  >;
}

/** Build an extension grant (pure: no storage), so the crypto core is unit-testable. */
export function createExtensionGrant(
  challenge: string,
  session: DesktopSession,
  binding: ExtensionDeviceBinding,
  secret: string,
  now: number = Date.now(),
): { code: string; record: DesktopGrantRecord } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(session), "utf8"), cipher.final()]);
  const code = randomBytes(32).toString("base64url");
  return {
    code,
    record: {
      codeHash: digest(code),
      challenge,
      sessionCiphertext: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url"),
      expiresAt: new Date(now + DESKTOP_GRANT_TTL_MS).toISOString(),
      clientType: "extension",
      userId: binding.userId,
      deviceId: binding.deviceId,
      devicePublicKey: binding.devicePublicKey,
      extensionId: binding.extensionId,
    },
  };
}

/** Decrypt an extension grant's session (pure). Throws on tampering. */
export function decryptExtensionSession(
  record: DesktopGrantRecord,
  secret: string,
): DesktopSession {
  const packed = Buffer.from(record.sessionCiphertext, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(secret), packed.subarray(0, 12));
  decipher.setAuthTag(packed.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString("utf8"),
  ) as DesktopSession;
}

export async function grantExtensionSession(
  challenge: string,
  session: DesktopSession,
  binding: ExtensionDeviceBinding,
  deps: ExtensionGrantDeps = {},
): Promise<string> {
  const store = deps.store ?? defaultStore();
  const now = deps.now ?? Date.now();
  const { code, record } = createExtensionGrant(
    challenge,
    session,
    binding,
    deps.secret ?? configuredSecret(process.env),
    now,
  );
  await store.purgeExpired(new Date(now).toISOString());
  await store.insert(record);
  return code;
}

export interface ExtensionGrantTake {
  session: DesktopSession;
  record: DesktopGrantRecord;
}

function toTake(
  record: DesktopGrantRecord | null,
  secret: string,
  now: number,
): ExtensionGrantTake | null {
  if (!record) return null;
  if (Date.parse(record.expiresAt) <= now) return null;
  try {
    return { session: decryptExtensionSession(record, secret), record };
  } catch {
    return null;
  }
}

/**
 * Non-consuming read by code + verifier. Redeem verifies the device
 * proof-of-possession against the record's bound key BEFORE taking,
 * so a failed proof never burns the grant (R1.4/T6).
 */
export async function peekExtensionGrantByCode(
  code: string,
  verifier: string,
  deps: ExtensionGrantDeps = {},
): Promise<DesktopGrantRecord | null> {
  if (!validCode(code) || !validCode(verifier)) return null;
  const store = deps.store ?? defaultStore();
  const now = deps.now ?? Date.now();
  return requireStoreOps(store).peek(digest(code), digest(verifier), new Date(now).toISOString());
}

/** Non-consuming read by challenge (polling redeem's pre-proof step). */
export async function peekExtensionGrantByChallenge(
  challenge: string,
  deps: ExtensionGrantDeps = {},
): Promise<DesktopGrantRecord | null> {
  if (!validCode(challenge)) return null;
  const store = deps.store ?? defaultStore();
  const now = deps.now ?? Date.now();
  return requireStoreOps(store).peekByChallenge(challenge, new Date(now).toISOString());
}

/** Atomic take by code + verifier. Exactly one caller ever succeeds. */
export async function takeExtensionGrantByCode(
  code: string,
  verifier: string,
  deps: ExtensionGrantDeps = {},
): Promise<ExtensionGrantTake | null> {
  if (!validCode(code) || !validCode(verifier)) return null;
  const store = deps.store ?? defaultStore();
  const now = deps.now ?? Date.now();
  const record = await store.take(digest(code), digest(verifier), new Date(now).toISOString());
  return toTake(record, deps.secret ?? configuredSecret(process.env), now);
}

/** Atomic take by challenge (polling redeem). Races with take-by-code: exactly one success. */
export async function takeExtensionGrantByChallenge(
  challenge: string,
  deps: ExtensionGrantDeps = {},
): Promise<ExtensionGrantTake | null> {
  if (!validCode(challenge)) return null;
  const store = deps.store ?? defaultStore();
  const now = deps.now ?? Date.now();
  const record = await requireStoreOps(store).takeByChallenge(
    challenge,
    new Date(now).toISOString(),
  );
  return toTake(record, deps.secret ?? configuredSecret(process.env), now);
}

/** Burn a grant after too many redeem attempts (R5.2). */
export async function burnExtensionGrant(
  challenge: string,
  deps: ExtensionGrantDeps = {},
): Promise<void> {
  if (!validCode(challenge)) return;
  const store = deps.store ?? defaultStore();
  await requireStoreOps(store).burnByChallenge(challenge);
}

export { digest, validCode };

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { supabaseAdminClient } from "@/lib/supabase/server";

/**
 * One-time desktop sign-in handoff (ported from cca0f1e, reconciled with the
 * current Supabase session mechanics).
 *
 * Flow: the desktop client generates a PKCE-style verifier, sends
 * `challenge = SHA-256(verifier)` through the system-browser Google OAuth
 * flow, and `/api/auth/desktop/finish` (running in that browser, where the
 * Supabase session cookies live) stores the session here, encrypted, under a
 * fresh one-time code. The browser is then redirected to the client's
 * loopback listener, which redeems `{code, verifier}` against
 * `/api/auth/desktop/redeem`.
 *
 * Security properties (unchanged from the original):
 * - The code is 256 bits of randomness, stored only as its SHA-256 digest.
 * - Redemption requires the verifier whose digest matches the challenge
 *   bound at grant time, so a leaked code alone is useless.
 * - Redemption deletes the grant row atomically (delete + select), so a
 *   code can be redeemed exactly once.
 * - Grants expire after {@link DESKTOP_GRANT_TTL_MS} (90 seconds).
 * - The stored session is AES-256-GCM encrypted under a key derived from
 *   ORBA_SESSION_SECRET; the database never holds a usable session.
 */

export const DESKTOP_GRANT_TTL_MS = 90_000;

export const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
export const validCode = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

export interface DesktopSession {
  access_token: string;
  refresh_token: string;
}

export interface DesktopGrantRecord {
  codeHash: string;
  /** SHA-256 digest (base64url) of the client's verifier. */
  challenge: string;
  sessionCiphertext: string;
  /** ISO timestamp after which the grant must not be redeemed. */
  expiresAt: string;
}

/** Storage for grants. The production store is Supabase (service role). */
export interface DesktopGrantStore {
  insert(record: DesktopGrantRecord): Promise<void>;
  /**
   * Atomically remove and return the grant matching code hash + challenge
   * that has not expired, or `null`. Atomicity is what makes codes one-time.
   */
  take(codeHash: string, challenge: string, nowIso: string): Promise<DesktopGrantRecord | null>;
  purgeExpired(nowIso: string): Promise<void>;
}

function encryptionKey(secret: string): Buffer {
  if (!secret || secret.length < 32) throw new Error("Desktop handoff is not configured");
  return createHash("sha256").update("orba-desktop-handoff-v1:").update(secret).digest();
}

function configuredSecret(env: Record<string, string | undefined>): string {
  return (env.ORBA_SESSION_SECRET || "").trim();
}

/** Build a grant (pure: no storage), so the crypto core is unit-testable. */
export function createDesktopGrant(
  challenge: string,
  session: DesktopSession,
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
    },
  };
}

/** Decrypt a grant's session (pure). Throws on tampering. */
export function decryptDesktopSession(record: DesktopGrantRecord, secret: string): DesktopSession {
  const packed = Buffer.from(record.sessionCiphertext, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(secret), packed.subarray(0, 12));
  decipher.setAuthTag(packed.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString("utf8"),
  ) as DesktopSession;
}

function supabaseGrantStore(): DesktopGrantStore {
  return {
    async insert(record) {
      const { error } = await supabaseAdminClient().from("orba_desktop_grants").insert({
        code_hash: record.codeHash,
        challenge: record.challenge,
        session_ciphertext: record.sessionCiphertext,
        expires_at: record.expiresAt,
      });
      if (error) throw error;
    },
    async take(codeHash, challenge, nowIso) {
      const { data, error } = await supabaseAdminClient()
        .from("orba_desktop_grants")
        .delete()
        .eq("code_hash", codeHash)
        .eq("challenge", challenge)
        .gt("expires_at", nowIso)
        .select("code_hash, challenge, session_ciphertext, expires_at")
        .maybeSingle();
      if (error || !data) return null;
      return {
        codeHash: data.code_hash as string,
        challenge: data.challenge as string,
        sessionCiphertext: data.session_ciphertext as string,
        expiresAt: data.expires_at as string,
      };
    },
    async purgeExpired(nowIso) {
      const { error } = await supabaseAdminClient()
        .from("orba_desktop_grants")
        .delete()
        .lt("expires_at", nowIso);
      if (error) throw error;
    },
  };
}

export interface DesktopHandoffDeps {
  store?: DesktopGrantStore;
  secret?: string;
  now?: number;
}

export async function grantDesktopSession(
  challenge: string,
  session: DesktopSession,
  deps: DesktopHandoffDeps = {},
): Promise<string> {
  const store = deps.store ?? supabaseGrantStore();
  const now = deps.now ?? Date.now();
  const { code, record } = createDesktopGrant(
    challenge,
    session,
    deps.secret ?? configuredSecret(process.env),
    now,
  );
  await store.purgeExpired(new Date(now).toISOString());
  await store.insert(record);
  return code;
}

export async function redeemDesktopSession(
  code: string,
  verifier: string,
  deps: DesktopHandoffDeps = {},
): Promise<DesktopSession | null> {
  if (!validCode(code) || !validCode(verifier)) return null;
  const store = deps.store ?? supabaseGrantStore();
  const now = deps.now ?? Date.now();
  const record = await store.take(digest(code), digest(verifier), new Date(now).toISOString());
  if (!record) return null;
  // Belt and braces: the store filters on expiry, but never trust a record
  // that is already expired if a store implementation returns one.
  if (Date.parse(record.expiresAt) <= now) return null;
  try {
    return decryptDesktopSession(record, deps.secret ?? configuredSecret(process.env));
  } catch {
    return null;
  }
}

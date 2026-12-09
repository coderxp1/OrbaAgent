import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type DesktopGrantRecord,
  type DesktopGrantStore,
  createDesktopGrant,
  decryptDesktopSession,
  digest,
  grantDesktopSession,
  redeemDesktopSession,
  validCode,
} from "./desktop-handoff";

const SECRET = "test-only-handoff-secret-at-least-32-chars";
const SESSION = { access_token: "access-123", refresh_token: "refresh-456" };
const verifier = "v".repeat(43);
const challenge = digest(verifier);

/** In-memory store with the production store's atomic take semantics. */
class MemoryStore implements DesktopGrantStore {
  records = new Map<string, DesktopGrantRecord>();
  async insert(record: DesktopGrantRecord) {
    this.records.set(record.codeHash, record);
  }
  async take(codeHash: string, ch: string, nowIso: string) {
    const record = this.records.get(codeHash);
    if (!record || record.challenge !== ch || record.expiresAt <= nowIso) return null;
    this.records.delete(codeHash);
    return record;
  }
  async purgeExpired(nowIso: string) {
    for (const [key, record] of this.records) if (record.expiresAt <= nowIso) this.records.delete(key);
  }
}

describe("desktop handoff", () => {
  it("round-trips a session through grant + redeem", async () => {
    const store = new MemoryStore();
    const code = await grantDesktopSession(challenge, SESSION, { store, secret: SECRET });
    expect(validCode(code)).toBe(true);
    // Only the digest of the code is stored, never the code itself.
    expect(store.records.has(code)).toBe(false);
    expect(store.records.has(digest(code))).toBe(true);
    await expect(redeemDesktopSession(code, verifier, { store, secret: SECRET })).resolves.toEqual(
      SESSION,
    );
  });

  it("rejects reuse of a redeemed code", async () => {
    const store = new MemoryStore();
    const code = await grantDesktopSession(challenge, SESSION, { store, secret: SECRET });
    await expect(redeemDesktopSession(code, verifier, { store, secret: SECRET })).resolves.toEqual(
      SESSION,
    );
    await expect(redeemDesktopSession(code, verifier, { store, secret: SECRET })).resolves.toBeNull();
  });

  it("rejects a verifier that does not match the challenge", async () => {
    const store = new MemoryStore();
    const code = await grantDesktopSession(challenge, SESSION, { store, secret: SECRET });
    await expect(
      redeemDesktopSession(code, "w".repeat(43), { store, secret: SECRET }),
    ).resolves.toBeNull();
    // A failed attempt must not consume the grant.
    await expect(redeemDesktopSession(code, verifier, { store, secret: SECRET })).resolves.toEqual(
      SESSION,
    );
  });

  it("rejects an unknown code and malformed inputs", async () => {
    const store = new MemoryStore();
    await grantDesktopSession(challenge, SESSION, { store, secret: SECRET });
    await expect(
      redeemDesktopSession("x".repeat(43), verifier, { store, secret: SECRET }),
    ).resolves.toBeNull();
    await expect(redeemDesktopSession("short", verifier, { store, secret: SECRET })).resolves.toBeNull();
    await expect(
      redeemDesktopSession("x".repeat(43), "short", { store, secret: SECRET }),
    ).resolves.toBeNull();
  });

  it("rejects an expired grant", async () => {
    const store = new MemoryStore();
    const t0 = Date.parse("2026-12-09T00:00:00Z");
    const code = await grantDesktopSession(challenge, SESSION, { store, secret: SECRET, now: t0 });
    await expect(
      redeemDesktopSession(code, verifier, { store, secret: SECRET, now: t0 + 89_999 }),
    ).resolves.toEqual(SESSION);
    const code2 = await grantDesktopSession(challenge, SESSION, { store, secret: SECRET, now: t0 });
    await expect(
      redeemDesktopSession(code2, verifier, { store, secret: SECRET, now: t0 + 90_000 }),
    ).resolves.toBeNull();
  });

  it("does not decrypt with a different secret or after tampering", () => {
    const { record } = createDesktopGrant(challenge, SESSION, SECRET);
    expect(decryptDesktopSession(record, SECRET)).toEqual(SESSION);
    expect(() => decryptDesktopSession(record, "other-secret-at-least-32-characters-long")).toThrow();
    const tampered = {
      ...record,
      sessionCiphertext: `${record.sessionCiphertext.slice(0, -2)}AA`,
    };
    expect(() => decryptDesktopSession(tampered, SECRET)).toThrow();
  });

  it("challenge is the SHA-256 digest of the verifier, as the client computes it", () => {
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(validCode(challenge)).toBe(true);
  });

  it("refuses a too-short secret", async () => {
    const store = new MemoryStore();
    await expect(grantDesktopSession(challenge, SESSION, { store, secret: "short" })).rejects.toThrow(
      "not configured",
    );
  });
});

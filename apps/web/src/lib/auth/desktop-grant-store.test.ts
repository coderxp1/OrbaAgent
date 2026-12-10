import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { grantEnvironment, sqliteDesktopGrantStore } from "./desktop-grant-store";
import {
  createDesktopGrant,
  decryptDesktopSession,
  digest,
  grantDesktopSession,
  redeemDesktopSession,
} from "./desktop-handoff";

const SECRET = "test-only-handoff-secret-at-least-32-chars";
const SESSION = { access_token: "access-123", refresh_token: "refresh-456" };
const verifier = "v".repeat(43);
const challenge = digest(verifier);

let dir: string;
let dbFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-grants-"));
  dbFile = join(dir, "worker-state.db");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const stagingStore = () => sqliteDesktopGrantStore({ dbFile, environment: "https://staging.orbaagent.dev" });
const productionStore = () =>
  sqliteDesktopGrantStore({ dbFile, environment: "https://orbaagent.dev" });

function rowCount(): number {
  const db = new DatabaseSync(dbFile);
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM desktop_grants").get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

describe("sqlite desktop grant store", () => {
  it("round-trips a session through the real grant + redeem path", async () => {
    const store = stagingStore();
    const code = await grantDesktopSession(challenge, SESSION, { store, secret: SECRET });
    expect(rowCount()).toBe(1);
    await expect(redeemDesktopSession(code, verifier, { store, secret: SECRET })).resolves.toEqual(
      SESSION,
    );
    expect(rowCount()).toBe(0);
  });

  it("refuses replay: a redeemed code cannot be redeemed twice", async () => {
    const store = stagingStore();
    const code = await grantDesktopSession(challenge, SESSION, { store, secret: SECRET });
    await expect(redeemDesktopSession(code, verifier, { store, secret: SECRET })).resolves.toEqual(
      SESSION,
    );
    await expect(redeemDesktopSession(code, verifier, { store, secret: SECRET })).resolves.toBeNull();
  });

  it("a wrong verifier does not consume the grant", async () => {
    const store = stagingStore();
    const code = await grantDesktopSession(challenge, SESSION, { store, secret: SECRET });
    await expect(
      redeemDesktopSession(code, "w".repeat(43), { store, secret: SECRET }),
    ).resolves.toBeNull();
    expect(rowCount()).toBe(1);
    await expect(redeemDesktopSession(code, verifier, { store, secret: SECRET })).resolves.toEqual(
      SESSION,
    );
  });

  it("refuses an expired grant and sweeps it", async () => {
    const store = stagingStore();
    const t0 = Date.parse("2026-12-09T00:00:00Z");
    const code = await grantDesktopSession(challenge, SESSION, { store, secret: SECRET, now: t0 });
    await expect(
      redeemDesktopSession(code, verifier, { store, secret: SECRET, now: t0 + 90_000 }),
    ).resolves.toBeNull();
    expect(rowCount()).toBe(0);
  });

  it("sweeps expired grants when a new grant is created", async () => {
    const store = stagingStore();
    const t0 = Date.parse("2026-12-09T00:00:00Z");
    await grantDesktopSession(challenge, SESSION, { store, secret: SECRET, now: t0 });
    expect(rowCount()).toBe(1);
    await grantDesktopSession(challenge, SESSION, { store, secret: SECRET, now: t0 + 120_000 });
    expect(rowCount()).toBe(1);
  });

  it("refuses cross-environment redemption even in the same database file", async () => {
    const code = await grantDesktopSession(challenge, SESSION, {
      store: stagingStore(),
      secret: SECRET,
    });
    // A store namespaced to production must not see staging's grant, and
    // its failed take must not consume it.
    await expect(
      redeemDesktopSession(code, verifier, { store: productionStore(), secret: SECRET }),
    ).resolves.toBeNull();
    expect(rowCount()).toBe(1);
    await expect(
      redeemDesktopSession(code, verifier, { store: stagingStore(), secret: SECRET }),
    ).resolves.toEqual(SESSION);
  });

  it("stores only a code digest and session ciphertext at rest", async () => {
    const store = stagingStore();
    const code = await grantDesktopSession(challenge, SESSION, { store, secret: SECRET });
    const db = new DatabaseSync(dbFile);
    let row: Record<string, string>;
    try {
      row = db
        .prepare(
          "SELECT code_hash, challenge, session_ciphertext, environment, expires_at FROM desktop_grants",
        )
        .get() as Record<string, string>;
    } finally {
      db.close();
    }
    // The code column holds the SHA-256 digest, never the code itself,
    // and the challenge column holds the verifier's digest.
    expect(row.code_hash).toBe(digest(code));
    expect(row.challenge).toBe(challenge);
    expect(row.environment).toBe("https://staging.orbaagent.dev");
    // Neither the row nor the raw database file contains the raw code
    // or either session token in the clear.
    const fileBytes = readFileSync(dbFile, "utf8");
    for (const secretText of [code, SESSION.access_token, SESSION.refresh_token]) {
      expect(JSON.stringify(row)).not.toContain(secretText);
      expect(fileBytes).not.toContain(secretText);
    }
    // The ciphertext is opaque but decrypts to exactly the session.
    expect(row.session_ciphertext).not.toContain(SESSION.access_token);
    expect(
      decryptDesktopSession(
        {
          codeHash: row.code_hash,
          challenge: row.challenge,
          sessionCiphertext: row.session_ciphertext,
          expiresAt: row.expires_at,
        },
        SECRET,
      ),
    ).toEqual(SESSION);
  });

  it("concurrent redemption across store instances succeeds exactly once", async () => {
    const code = await grantDesktopSession(challenge, SESSION, {
      store: stagingStore(),
      secret: SECRET,
    });
    // Eight independent store instances (separate connections) race to
    // redeem the same code; the atomic DELETE … RETURNING in take()
    // must hand the grant to exactly one of them.
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        redeemDesktopSession(code, verifier, { store: stagingStore(), secret: SECRET }),
      ),
    );
    const successes = results.filter((r) => r !== null);
    expect(successes).toHaveLength(1);
    expect(successes[0]).toEqual(SESSION);
    expect(rowCount()).toBe(0);
  });

  it("concurrent raw takes of one grant return it to exactly one taker", async () => {
    const { record } = createDesktopGrant(challenge, SESSION, SECRET);
    const store = stagingStore();
    await store.insert(record);
    const nowIso = new Date().toISOString();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => stagingStore().take(record.codeHash, challenge, nowIso)),
    );
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect(rowCount()).toBe(0);
  });

  it("an expired grant stays unredeemable even if the clock moves back", async () => {
    const store = stagingStore();
    const t0 = Date.parse("2026-12-09T00:00:00Z");
    const code = await grantDesktopSession(challenge, SESSION, { store, secret: SECRET, now: t0 });
    // Redeem attempt after expiry: refused, and the row is deleted,
    // not merely filtered out by the time comparison.
    await expect(
      redeemDesktopSession(code, verifier, { store, secret: SECRET, now: t0 + 120_000 }),
    ).resolves.toBeNull();
    expect(rowCount()).toBe(0);
    // A later attempt with the clock back inside the original TTL
    // window still fails: the grant no longer exists.
    await expect(
      redeemDesktopSession(code, verifier, { store, secret: SECRET, now: t0 + 1_000 }),
    ).resolves.toBeNull();
  });

  it("grantEnvironment prefers the explicit name and falls back to the app origin", () => {
    expect(grantEnvironment({ ORBA_ENVIRONMENT: " staging " })).toBe("staging");
    expect(grantEnvironment({ NEXT_PUBLIC_APP_URL: "https://staging.orbaagent.dev/" })).toBe(
      "https://staging.orbaagent.dev",
    );
  });

  it("throws a clear configuration error when no database is configured", async () => {
    const store = sqliteDesktopGrantStore({ dbFile: "", environment: "staging", env: {} });
    await expect(
      grantDesktopSession(challenge, SESSION, { store, secret: SECRET }),
    ).rejects.toThrow("not configured");
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { grantEnvironment, sqliteDesktopGrantStore } from "./desktop-grant-store";
import { digest, grantDesktopSession, redeemDesktopSession } from "./desktop-handoff";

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

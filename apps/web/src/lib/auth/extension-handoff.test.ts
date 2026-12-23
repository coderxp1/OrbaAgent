import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sqliteDesktopGrantStore } from "./desktop-grant-store";
import {
  createDesktopGrant,
  decryptDesktopSession,
  digest,
  grantDesktopSession,
  redeemDesktopSession,
} from "./desktop-handoff";
import { generateDeviceKeyPair } from "./device-pop";
import {
  createExtensionGrant,
  decryptExtensionSession,
  extensionGrantStore,
  grantExtensionSession,
  peekExtensionGrantByChallenge,
  peekExtensionGrantByCode,
  takeExtensionGrantByChallenge,
  takeExtensionGrantByCode,
} from "./extension-handoff";

const SECRET = "test-only-device-secret-at-least-32-chars";
const SESSION = { access_token: "access-123", refresh_token: "refresh-456" };
const verifier = "v".repeat(43);
const challenge = digest(verifier);
const keyPair = generateDeviceKeyPair();
const BINDING = {
  deviceId: "123e4567-e89b-12d3-a456-426614174000",
  devicePublicKey: keyPair.publicKeyBase64url,
  extensionId: "a".repeat(32),
  userId: "user-1",
};

let dir: string;
let dbFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-ext-grants-"));
  dbFile = join(dir, "worker-state.db");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const desktopStore = () => sqliteDesktopGrantStore({ dbFile, environment: "staging" });
const extStore = () => extensionGrantStore({ dbFile, environment: "staging" });

describe("extension grants — client-type separation (T1)", () => {
  it("a desktop code is rejected at the extension take WITHOUT being consumed", async () => {
    const code = await grantDesktopSession(challenge, SESSION, {
      store: desktopStore(),
      secret: SECRET,
    });
    await expect(
      takeExtensionGrantByCode(code, verifier, { store: extStore(), secret: SECRET }),
    ).resolves.toBeNull();
    await expect(
      peekExtensionGrantByCode(code, verifier, { store: extStore(), secret: SECRET }),
    ).resolves.toBeNull();
    // The grant is untouched: it still redeems at its own endpoint.
    await expect(
      redeemDesktopSession(code, verifier, { store: desktopStore(), secret: SECRET }),
    ).resolves.toEqual(SESSION);
  });

  it("an extension code is rejected at the desktop take WITHOUT being consumed", async () => {
    const code = await grantExtensionSession(challenge, SESSION, BINDING, {
      store: extStore(),
      secret: SECRET,
    });
    await expect(
      redeemDesktopSession(code, verifier, { store: desktopStore(), secret: SECRET }),
    ).resolves.toBeNull();
    const taken = await takeExtensionGrantByCode(code, verifier, {
      store: extStore(),
      secret: SECRET,
    });
    expect(taken?.session).toEqual(SESSION);
    expect(taken?.record.clientType).toBe("extension");
    expect(taken?.record.deviceId).toBe(BINDING.deviceId);
    expect(taken?.record.devicePublicKey).toBe(BINDING.devicePublicKey);
    expect(taken?.record.extensionId).toBe(BINDING.extensionId);
    expect(taken?.record.userId).toBe(BINDING.userId);
  });

  it("challenge takes are client-filtered too: a desktop challenge is invisible to polling redeem", async () => {
    await grantDesktopSession(challenge, SESSION, { store: desktopStore(), secret: SECRET });
    await expect(
      peekExtensionGrantByChallenge(challenge, { store: extStore(), secret: SECRET }),
    ).resolves.toBeNull();
    await expect(
      takeExtensionGrantByChallenge(challenge, { store: extStore(), secret: SECRET }),
    ).resolves.toBeNull();
  });
});

describe("extension grants — grant properties (T2)", () => {
  it("an expired grant is rejected by code and by challenge", async () => {
    const t0 = Date.parse("2026-12-11T00:00:00Z");
    const code = await grantExtensionSession(challenge, SESSION, BINDING, {
      store: extStore(),
      secret: SECRET,
      now: t0,
    });
    const later = { store: extStore(), secret: SECRET, now: t0 + 91_000 };
    await expect(takeExtensionGrantByCode(code, verifier, later)).resolves.toBeNull();
    await expect(takeExtensionGrantByChallenge(challenge, later)).resolves.toBeNull();
  });

  it("a redeemed code cannot be redeemed a second time", async () => {
    const code = await grantExtensionSession(challenge, SESSION, BINDING, {
      store: extStore(),
      secret: SECRET,
    });
    await expect(
      takeExtensionGrantByCode(code, verifier, { store: extStore(), secret: SECRET }),
    ).resolves.not.toBeNull();
    await expect(
      takeExtensionGrantByCode(code, verifier, { store: extStore(), secret: SECRET }),
    ).resolves.toBeNull();
  });

  it("a wrong verifier does not consume the grant", async () => {
    const code = await grantExtensionSession(challenge, SESSION, BINDING, {
      store: extStore(),
      secret: SECRET,
    });
    await expect(
      takeExtensionGrantByCode(code, "w".repeat(43), { store: extStore(), secret: SECRET }),
    ).resolves.toBeNull();
    await expect(
      takeExtensionGrantByCode(code, verifier, { store: extStore(), secret: SECRET }),
    ).resolves.not.toBeNull();
  });

  it("polling-vs-code double-redeem race yields exactly one success", async () => {
    const code = await grantExtensionSession(challenge, SESSION, BINDING, {
      store: extStore(),
      secret: SECRET,
    });
    const results = await Promise.all([
      takeExtensionGrantByCode(code, verifier, { store: extStore(), secret: SECRET }),
      takeExtensionGrantByChallenge(challenge, { store: extStore(), secret: SECRET }),
      takeExtensionGrantByCode(code, verifier, { store: extStore(), secret: SECRET }),
      takeExtensionGrantByChallenge(challenge, { store: extStore(), secret: SECRET }),
    ]);
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it("the session ciphertext is domain-separated from desktop's", async () => {
    const { record } = createExtensionGrant(challenge, SESSION, BINDING, SECRET);
    // Desktop's decryptor (different derived key) must fail on it…
    expect(() => decryptDesktopSession(record, SECRET)).toThrow();
    // …and the extension decryptor must fail on a desktop grant.
    const desktop = createDesktopGrant(challenge, SESSION, SECRET);
    expect(() => decryptExtensionSession(desktop.record, SECRET)).toThrow();
    expect(decryptExtensionSession(record, SECRET)).toEqual(SESSION);
  });

  it("grant creation without a configured secret throws (the routes turn this into 503)", async () => {
    await expect(
      grantExtensionSession(challenge, SESSION, BINDING, { store: extStore(), secret: "" }),
    ).rejects.toThrow("not configured");
  });
});

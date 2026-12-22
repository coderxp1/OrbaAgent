import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteDesktopGrantStore } from "@/lib/auth/desktop-grant-store";
import { digest } from "@/lib/auth/desktop-handoff";
import { grantDesktopSession, redeemDesktopSession } from "@/lib/auth/desktop-handoff";
import {
  type DeviceKeyPair,
  generateDeviceKeyPair,
  popCanonicalString,
  signDevicePop,
} from "@/lib/auth/device-pop";
import { sqliteDeviceStore } from "@/lib/auth/device-store";
import { extensionGrantStore, peekExtensionGrantByCode } from "@/lib/auth/extension-handoff";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as desktopRedeemPOST } from "../desktop/redeem/route";
import { GET as finishGET } from "./finish/route";
import { POST as redeemPOST } from "./redeem/route";

/**
 * Route-level tests for the extension pairing flow
 * (EXTENSION-AUTH-DECISION T1, T2, T6, T9, T10, T13).
 * Supabase is faked at the server-module boundary; the grant store,
 * device store and all crypto are real.
 */

const SECRET = "test-only-device-secret-at-least-32-chars";
const USER = {
  id: "user-1",
  email: "user@example.test",
  email_confirmed_at: "2026-12-11T00:00:00Z",
  identities: [],
};
const SESSION = { access_token: "access-123", refresh_token: "refresh-456" };

const hoisted = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  browserUser: null as unknown,
  browserSession: null as unknown,
  redeemUser: null as unknown,
}));

vi.mock("@/lib/supabase/server", () => ({
  nextCookieJar: async () => ({
    getAll: () => [...hoisted.jar.entries()].map(([name, value]) => ({ name, value })),
    setAll: (list: Array<{ name: string; value: string; options?: { maxAge?: number } }>) => {
      for (const cookie of list) {
        if (cookie.options?.maxAge === 0) hoisted.jar.delete(cookie.name);
        else hoisted.jar.set(cookie.name, cookie.value);
      }
    },
  }),
  supabaseServerClient: () => ({
    auth: {
      getUser: async () => ({ data: { user: hoisted.browserUser } }),
      getSession: async () => ({ data: { session: hoisted.browserSession } }),
    },
  }),
  supabaseForRequest: async () => ({
    auth: {
      setSession: async () => ({ data: { user: hoisted.redeemUser }, error: null }),
      signOut: async () => ({}),
    },
  }),
}));

let dir: string;
let dbFile: string;
let savedEnv: Record<string, string | undefined>;

const keys: DeviceKeyPair = generateDeviceKeyPair();
const DEVICE_ID = "123e4567-e89b-12d3-a456-426614174000";
const EXTENSION_ID = "a".repeat(32);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-ext-routes-"));
  dbFile = join(dir, "worker-state.db");
  savedEnv = {
    ORBA_SESSION_SECRET: process.env.ORBA_SESSION_SECRET,
    ORBA_PROJECT_WORKER_STATE_DB: process.env.ORBA_PROJECT_WORKER_STATE_DB,
    ORBA_PRIVATE_STAGE_USER_ID: process.env.ORBA_PRIVATE_STAGE_USER_ID,
  };
  process.env.ORBA_SESSION_SECRET = SECRET;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = dbFile;
  Reflect.deleteProperty(process.env, "ORBA_PRIVATE_STAGE_USER_ID");
  hoisted.browserUser = USER;
  hoisted.browserSession = { ...SESSION, user: { id: USER.id } };
  hoisted.redeemUser = USER;
});

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

let verifierCounter = 0;
function freshVerifier(): string {
  verifierCounter += 1;
  // 43-char base64url-shaped verifier, unique per call.
  return `verifier-${verifierCounter}`.padEnd(43, "x").slice(0, 43);
}

function finishParams(verifier: string) {
  return new URLSearchParams({
    challenge: digest(verifier),
    device_id: DEVICE_ID,
    device_key: keys.publicKeyBase64url,
    extension_id: EXTENSION_ID,
    client_type: "extension",
  });
}

/** Run a full successful finish and return the one-time code. */
async function pair(verifier: string): Promise<string> {
  const params = finishParams(verifier);
  hoisted.jar.set(
    "orba_extension_oauth",
    digest(`/api/auth/extension/finish?${params.toString()}`),
  );
  const res = await finishGET(
    new Request(`https://example.test/api/auth/extension/finish?${params.toString()}`),
  );
  expect(res.status).toBe(303);
  const location = res.headers.get("Location") ?? "";
  const fragment = new URLSearchParams(new URL(location).hash.replace(/^#/, ""));
  const code = fragment.get("code");
  expect(code).toBeTruthy();
  return code as string;
}

function redeemRequest(body: Record<string, unknown>): Request {
  return new Request("https://example.test/api/auth/extension/redeem", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function signedRedeemBody(
  fields: Record<string, unknown>,
  signer: DeviceKeyPair = keys,
  timestamp: number = Date.now(),
  nonce = `nonce-${Math.random().toString(36).slice(2)}`,
): Record<string, unknown> {
  const body = { ...fields, popTimestamp: timestamp, popNonce: nonce };
  const canonical = popCanonicalString({
    method: "POST",
    path: "/api/auth/extension/redeem",
    body,
    timestamp,
    nonce,
  });
  return { ...body, popSignature: signDevicePop(signer.privateKey, canonical) };
}

describe("extension finish (M4/R1)", () => {
  it("T13: the 303 carries the code in the fragment only, with no-store and no-referrer", async () => {
    const params = finishParams(freshVerifier());
    hoisted.jar.set(
      "orba_extension_oauth",
      digest(`/api/auth/extension/finish?${params.toString()}`),
    );
    const res = await finishGET(
      new Request(`https://example.test/api/auth/extension/finish?${params.toString()}`),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    const location = new URL(res.headers.get("Location") ?? "");
    expect(location.searchParams.get("code")).toBeNull();
    expect(location.search).toBe("");
    const fragment = new URLSearchParams(location.hash.replace(/^#/, ""));
    expect(fragment.get("code")).toBeTruthy();
    // The send target is exactly the extension ID bound at finish.
    expect(fragment.get("target")).toBe(EXTENSION_ID);
  });

  it("creates the pending device registry row at finish (R1.6)", async () => {
    await pair(freshVerifier());
    const device = sqliteDeviceStore({ dbFile }).getDevice(DEVICE_ID);
    expect(device?.state).toBe("pending_redeem");
    expect(device?.publicKey).toBe(keys.publicKeyBase64url);
    expect(device?.userId).toBe(USER.id);
  });

  it("T2: finish without the session secret configured 503s", async () => {
    Reflect.deleteProperty(process.env, "ORBA_SESSION_SECRET");
    try {
      const params = finishParams(freshVerifier());
      hoisted.jar.set(
        "orba_extension_oauth",
        digest(`/api/auth/extension/finish?${params.toString()}`),
      );
      const res = await finishGET(
        new Request(`https://example.test/api/auth/extension/finish?${params.toString()}`),
      );
      expect(res.status).toBe(503);
    } finally {
      process.env.ORBA_SESSION_SECRET = SECRET;
    }
  });
});

describe("extension redeem (M1/R1.3–R1.5)", () => {
  it("redeems a paired code and returns ONLY a device token — never Supabase material", async () => {
    const verifier = freshVerifier();
    const code = await pair(verifier);
    const res = await redeemPOST(
      redeemRequest(signedRedeemBody({ code, verifier, deviceId: DEVICE_ID })),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(String(body.deviceToken)).toMatch(/^d1\./);
    expect(body.access_token).toBeUndefined();
    expect(body.refresh_token).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(SESSION.access_token);
    expect(JSON.stringify(body)).not.toContain(SESSION.refresh_token);
    expect(sqliteDeviceStore({ dbFile }).getDevice(DEVICE_ID)?.state).toBe("active");
  });

  it("T2: a redeemed code cannot be redeemed twice, and a wrong verifier does not consume", async () => {
    const verifier = freshVerifier();
    const code = await pair(verifier);
    const wrong = await redeemPOST(
      redeemRequest(signedRedeemBody({ code, verifier: "w".repeat(43), deviceId: DEVICE_ID })),
    );
    expect(wrong.status).toBe(401);
    const first = await redeemPOST(
      redeemRequest(signedRedeemBody({ code, verifier, deviceId: DEVICE_ID })),
    );
    expect(first.status).toBe(200);
    const second = await redeemPOST(
      redeemRequest(signedRedeemBody({ code, verifier, deviceId: DEVICE_ID })),
    );
    expect(second.status).toBe(401);
  });

  it("T2: an expired grant is rejected", async () => {
    const verifier = freshVerifier();
    const { grantExtensionSession } = await import("@/lib/auth/extension-handoff");
    const code = await grantExtensionSession(
      digest(verifier),
      SESSION,
      {
        deviceId: DEVICE_ID,
        devicePublicKey: keys.publicKeyBase64url,
        extensionId: EXTENSION_ID,
        userId: USER.id,
      },
      { store: extensionGrantStore({ dbFile }), secret: SECRET, now: Date.now() - 120_000 },
    );
    const res = await redeemPOST(
      redeemRequest(signedRedeemBody({ code, verifier, deviceId: DEVICE_ID })),
    );
    expect(res.status).toBe(401);
  });

  it("polling redeem by challenge succeeds, and races with code redeem to exactly one success", async () => {
    const verifier = freshVerifier();
    const code = await pair(verifier);
    const challenge = digest(verifier);
    const [byCode, byPoll] = await Promise.all([
      redeemPOST(redeemRequest(signedRedeemBody({ code, verifier, deviceId: DEVICE_ID }))),
      redeemPOST(redeemRequest(signedRedeemBody({ challenge, verifier, deviceId: DEVICE_ID }))),
    ]);
    expect([byCode.status, byPoll.status].sort()).toEqual([200, 401]);
  });
});

describe("cross-client isolation at the routes (T1)", () => {
  it("a desktop code at extension redeem is rejected and stays redeemable at desktop redeem", async () => {
    const verifier = freshVerifier();
    const code = await grantDesktopSession(digest(verifier), SESSION, {
      store: sqliteDesktopGrantStore({ dbFile }),
      secret: SECRET,
    });
    const res = await redeemPOST(
      redeemRequest(signedRedeemBody({ code, verifier, deviceId: DEVICE_ID })),
    );
    expect(res.status).toBe(401);
    await expect(
      redeemDesktopSession(code, verifier, {
        store: sqliteDesktopGrantStore({ dbFile }),
        secret: SECRET,
      }),
    ).resolves.toEqual(SESSION);
  });

  it("an extension code at desktop redeem is rejected and stays redeemable at extension redeem", async () => {
    const verifier = freshVerifier();
    const code = await pair(verifier);
    const desktopRes = await desktopRedeemPOST(
      new Request("https://example.test/api/auth/desktop/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://example.test" },
        body: JSON.stringify({ code, verifier }),
      }),
    );
    expect(desktopRes.status).toBe(401);
    const res = await redeemPOST(
      redeemRequest(signedRedeemBody({ code, verifier, deviceId: DEVICE_ID })),
    );
    expect(res.status).toBe(200);
  });
});

describe("redeem proof-of-possession (T6)", () => {
  it("a bad device signature fails 403 WITHOUT consuming the grant", async () => {
    const verifier = freshVerifier();
    const code = await pair(verifier);
    const body = signedRedeemBody({ code, verifier, deviceId: DEVICE_ID });
    body.popSignature =
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const res = await redeemPOST(redeemRequest(body));
    expect(res.status).toBe(403);
    await expect(
      peekExtensionGrantByCode(code, verifier, {
        store: extensionGrantStore({ dbFile }),
        secret: SECRET,
      }),
    ).resolves.not.toBeNull();
    const good = await redeemPOST(
      redeemRequest(signedRedeemBody({ code, verifier, deviceId: DEVICE_ID })),
    );
    expect(good.status).toBe(200);
  });

  it("a signature from a different key fails, and a stale timestamp fails", async () => {
    const other = generateDeviceKeyPair();
    const verifier = freshVerifier();
    const code = await pair(verifier);
    const wrongKey = await redeemPOST(
      redeemRequest(signedRedeemBody({ code, verifier, deviceId: DEVICE_ID }, other)),
    );
    expect(wrongKey.status).toBe(403);
    const stale = await redeemPOST(
      redeemRequest(
        signedRedeemBody({ code, verifier, deviceId: DEVICE_ID }, keys, Date.now() - 120_000),
      ),
    );
    expect(stale.status).toBe(403);
    const good = await redeemPOST(
      redeemRequest(signedRedeemBody({ code, verifier, deviceId: DEVICE_ID })),
    );
    expect(good.status).toBe(200);
  });

  it("a replayed nonce fails even with a fresh valid signature", async () => {
    const verifier1 = freshVerifier();
    const code1 = await pair(verifier1);
    const nonce = "replay-nonce-123456";
    const first = await redeemPOST(
      redeemRequest(
        signedRedeemBody(
          { code: code1, verifier: verifier1, deviceId: DEVICE_ID },
          keys,
          Date.now(),
          nonce,
        ),
      ),
    );
    expect(first.status).toBe(200);
    const verifier2 = freshVerifier();
    const code2 = await pair(verifier2);
    const replay = await redeemPOST(
      redeemRequest(
        signedRedeemBody(
          { code: code2, verifier: verifier2, deviceId: DEVICE_ID },
          keys,
          Date.now(),
          nonce,
        ),
      ),
    );
    expect(replay.status).toBe(403);
    const good = await redeemPOST(
      redeemRequest(signedRedeemBody({ code: code2, verifier: verifier2, deviceId: DEVICE_ID })),
    );
    expect(good.status).toBe(200);
  });
});

describe("stage and identity gates (T9)", () => {
  it("finish rejects an unverified-email account", async () => {
    hoisted.browserUser = { ...USER, email_confirmed_at: null, identities: [] };
    try {
      const params = finishParams(freshVerifier());
      hoisted.jar.set(
        "orba_extension_oauth",
        digest(`/api/auth/extension/finish?${params.toString()}`),
      );
      const res = await finishGET(
        new Request(`https://example.test/api/auth/extension/finish?${params.toString()}`),
      );
      expect(res.status).toBe(401);
    } finally {
      hoisted.browserUser = USER;
    }
  });

  it("finish and redeem reject a non-admitted account on the private stage", async () => {
    process.env.ORBA_PRIVATE_STAGE_USER_ID = "the-owner";
    try {
      const params = finishParams(freshVerifier());
      hoisted.jar.set(
        "orba_extension_oauth",
        digest(`/api/auth/extension/finish?${params.toString()}`),
      );
      const res = await finishGET(
        new Request(`https://example.test/api/auth/extension/finish?${params.toString()}`),
      );
      expect(res.status).toBe(401);
    } finally {
      Reflect.deleteProperty(process.env, "ORBA_PRIVATE_STAGE_USER_ID");
    }
    // Redeem side: pair admitted, then close the stage gate.
    const verifier = freshVerifier();
    const code = await pair(verifier);
    process.env.ORBA_PRIVATE_STAGE_USER_ID = "the-owner";
    try {
      const res = await redeemPOST(
        redeemRequest(signedRedeemBody({ code, verifier, deviceId: DEVICE_ID })),
      );
      expect(res.status).toBe(401);
    } finally {
      Reflect.deleteProperty(process.env, "ORBA_PRIVATE_STAGE_USER_ID");
    }
  });

  it("a desktop binding cookie cannot satisfy an extension finish", async () => {
    hoisted.jar.delete("orba_extension_oauth");
    const params = finishParams(freshVerifier());
    hoisted.jar.set(
      "orba_desktop_oauth",
      digest(`/api/auth/extension/finish?${params.toString()}`),
    );
    const res = await finishGET(
      new Request(`https://example.test/api/auth/extension/finish?${params.toString()}`),
    );
    expect(res.status).toBe(401);
    hoisted.jar.delete("orba_desktop_oauth");
  });
});

describe("redeem rate limits (T10)", () => {
  it("code-redeem attempts past the cap burn the grant", async () => {
    const verifier = freshVerifier();
    const challenge = digest(verifier);
    // Ten failed attempts against a nonexistent code are tolerated…
    for (let i = 0; i < 10; i++) {
      const res = await redeemPOST(
        redeemRequest(signedRedeemBody({ code: "A".repeat(43), verifier, deviceId: DEVICE_ID })),
      );
      expect(res.status).toBe(401);
    }
    // …the eleventh trips the cap.
    const eleventh = await redeemPOST(
      redeemRequest(signedRedeemBody({ code: "A".repeat(43), verifier, deviceId: DEVICE_ID })),
    );
    expect(eleventh.status).toBe(429);
    // A real grant created under the same challenge is burned by the
    // next capped attempt and can no longer be redeemed at all.
    const { grantExtensionSession } = await import("@/lib/auth/extension-handoff");
    const code = await grantExtensionSession(
      challenge,
      SESSION,
      {
        deviceId: DEVICE_ID,
        devicePublicKey: keys.publicKeyBase64url,
        extensionId: EXTENSION_ID,
        userId: USER.id,
      },
      { store: extensionGrantStore({ dbFile }), secret: SECRET },
    );
    const capped = await redeemPOST(
      redeemRequest(signedRedeemBody({ code, verifier, deviceId: DEVICE_ID })),
    );
    expect(capped.status).toBe(429);
    await expect(
      peekExtensionGrantByCode(code, verifier, {
        store: extensionGrantStore({ dbFile }),
        secret: SECRET,
      }),
    ).resolves.toBeNull();
  });

  it("polling-redeem attempts are capped inside the TTL", async () => {
    const challenge = digest(freshVerifier());
    const verifier = freshVerifier();
    let lastStatus = 0;
    for (let i = 0; i < 31; i++) {
      const res = await redeemPOST(
        redeemRequest(signedRedeemBody({ challenge, verifier, deviceId: DEVICE_ID })),
      );
      lastStatus = res.status;
      if (i < 30) expect(res.status).toBe(401);
    }
    expect(lastStatus).toBe(429);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveIdentityFromSources } from "@/lib/auth/guard";
import { getCredentialStore } from "@/lib/auth/credentials";
import { digest } from "@/lib/auth/desktop-handoff";
import {
  generateDeviceKeyPair,
  popCanonicalString,
  signDevicePop,
  type DeviceKeyPair,
} from "@/lib/auth/device-pop";
import {
  getDeviceChannelTracker,
  resultSigningPayload,
} from "@/lib/auth/device-channel";
import { getDeviceStore, sqliteDeviceStore } from "@/lib/auth/device-store";
import {
  DEVICE_SCOPES,
  deviceTokenSecret,
  mintDeviceToken,
  type DeviceScope,
} from "@/lib/auth/device-token";
import { createMcpToken, verifyMcpToken } from "@/lib/auth/mcp-token";
import { createRunToken } from "@/lib/auth/run-token";
import { signSessionToken } from "@/lib/auth/session";
import { getChatRunStore } from "@/lib/chat-runs";
import {
  createPermissionRequest,
  getPermissionRequest,
} from "@/lib/permissions-store";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as meGET } from "./me/route";
import { GET as permissionsGET, POST as permissionsPOST } from "./permissions/route";
import { POST as refreshPOST } from "./refresh/route";
import { POST as revokePOST } from "./revoke/route";
import { GET as runsGET } from "./runs/route";
import { POST as runsCancelPOST } from "./runs/cancel/route";
import { GET as channelGET, POST as channelPOST } from "./channel/route";
import { POST as channelResultsPOST } from "./channel/results/route";
import { GET as channelPollGET } from "./channel/poll/route";
import { GET as finishGET } from "../auth/extension/finish/route";
import { POST as redeemPOST } from "../auth/extension/redeem/route";

/**
 * Device-family route tests (EXTENSION-AUTH-DECISION T3, T4, T5,
 * T7, T8, T10, T11). Real stores, real crypto; Supabase faked at the
 * server-module boundary for the T11 pairing sequence.
 */

const SECRET = "test-only-device-secret-at-least-32-chars";
const CONVERSATION = "session_1796876932738";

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

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-device-routes-"));
  dbFile = join(dir, "worker-state.db");
  savedEnv = {
    ORBA_SESSION_SECRET: process.env.ORBA_SESSION_SECRET,
    ORBA_PROJECT_WORKER_STATE_DB: process.env.ORBA_PROJECT_WORKER_STATE_DB,
    ORBA_CHAT_RUNS_DB_FILE: process.env.ORBA_CHAT_RUNS_DB_FILE,
    ORBA_PRIVATE_STAGE_USER_ID: process.env.ORBA_PRIVATE_STAGE_USER_ID,
  };
  process.env.ORBA_SESSION_SECRET = SECRET;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = dbFile;
  process.env.ORBA_CHAT_RUNS_DB_FILE = join(dir, "chat-runs.db");
  delete process.env.ORBA_PRIVATE_STAGE_USER_ID;
});

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

interface TestDevice {
  deviceId: string;
  tenantId: string;
  userId: string;
  keys: DeviceKeyPair;
  token: string;
}

let deviceCounter = 0;
function makeDevice(
  tenantId: string,
  userId: string,
  scopes: DeviceScope[] = [...DEVICE_SCOPES],
  createdAt: number = Date.now(),
): TestDevice {
  deviceCounter += 1;
  const deviceId = `20000000-0000-4000-8000-${String(deviceCounter).padStart(12, "0")}`;
  const keys = generateDeviceKeyPair();
  const store = sqliteDeviceStore({ dbFile });
  store.createPendingDevice({
    deviceId,
    tenantId,
    userId,
    publicKey: keys.publicKeyBase64url,
    scopes,
    now: createdAt,
  });
  store.activateDevice(deviceId, createdAt);
  const minted = mintDeviceToken(deviceTokenSecret(), { tenantId, userId, deviceId, scopes });
  if (!minted) throw new Error("mint failed");
  return { deviceId, tenantId, userId, keys, token: minted.token };
}

function deviceRequest(
  device: TestDevice,
  path: string,
  init: { method?: string; body?: unknown; token?: string } = {},
): Request {
  return new Request(`https://example.test${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${init.token ?? device.token}`,
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

/** Attach a valid device PoP signature to a POST body for `path`. */
function popBody(
  device: TestDevice,
  path: string,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  const timestamp = Date.now();
  const nonce = `nonce-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const body = { ...fields, popTimestamp: timestamp, popNonce: nonce };
  const canonical = popCanonicalString({
    method: "POST",
    path,
    body,
    timestamp,
    nonce,
  });
  return { ...body, popSignature: signDevicePop(device.keys.privateKey, canonical) };
}

describe("device routes happy path", () => {
  it("GET /api/device/me returns the device and account status", async () => {
    const device = makeDevice("tenant-a", "user-a");
    const res = await meGET(deviceRequest(device, "/api/device/me"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { device: { deviceId: string; state: string } };
    expect(body.device.deviceId).toBe(device.deviceId);
    expect(body.device.state).toBe("active");
  });

  it("GET /api/device/runs reads the caller's journal for a conversation", async () => {
    const device = makeDevice("tenant-a", "user-a");
    const store = getChatRunStore();
    store?.start({
      runId: "run-device-1",
      traceId: "trace-device-1",
      conversationId: CONVERSATION,
      tenantId: "tenant-a",
      userId: "user-a",
    });
    const res = await runsGET(
      deviceRequest(device, `/api/device/runs?conversationId=${CONVERSATION}`),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: Array<{ runId: string }> };
    expect(body.runs.map((r) => r.runId)).toContain("run-device-1");
  });

  it("POST /api/device/runs/cancel with PoP cancels the caller's run", async () => {
    const device = makeDevice("tenant-a", "user-a");
    const { registerRunController } = await import("@/lib/chat-runs");
    const controller = new AbortController();
    registerRunController("run-device-1", controller);
    const res = await runsCancelPOST(
      deviceRequest(device, "/api/device/runs/cancel", {
        method: "POST",
        body: popBody(device, "/api/device/runs/cancel", { runId: "run-device-1" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(controller.signal.aborted).toBe(true);
  });
});

describe("bearer confinement (T3)", () => {
  it("a device token is not an identity on the existing routes' shared resolver", async () => {
    const device = makeDevice("tenant-a", "user-a");
    const store = getCredentialStore({});
    const headers = new Headers({ authorization: `Bearer ${device.token}` });
    const resolved = await resolveIdentityFromSources({ headers }, store, {});
    expect(resolved.identity.authenticated).toBe(false);
    // Nor is it a session cookie value.
    const cookies = {
      get: (name: string) =>
        name.includes("orba_session") ? { value: device.token } : undefined,
    };
    const resolved2 = await resolveIdentityFromSources({ headers: new Headers(), cookies }, store, {});
    expect(resolved2.identity.authenticated).toBe(false);
  });

  it("cookies, session tokens, API keys, MCP tokens and run tokens are all unauthenticated on device routes", async () => {
    const device = makeDevice("tenant-a", "user-a");
    const sessionToken = signSessionToken(SECRET, {
      tenantId: "user-a",
      userId: "user-a",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const mcp = createMcpToken({ tenantId: "user-a", userId: "user-a" });
    const run = createRunToken({
      tenantId: "user-a",
      userId: "user-a",
      conversationId: CONVERSATION,
      runId: "run-x",
    });
    const attempts: Array<Record<string, string>> = [
      { Cookie: `orba_session=${sessionToken}` },
      { Authorization: `Bearer ${sessionToken}` },
      { Authorization: `Bearer ${mcp?.token}` },
      { Authorization: `Bearer ${run}` },
      { Authorization: "Bearer orba_sk_live_some_api_key" },
    ];
    for (const headers of attempts) {
      const res = await permissionsGET(
        new Request("https://example.test/api/device/permissions?counts=1", { headers }),
      );
      expect(res.status).toBe(401);
    }
    // Control: the real device token works.
    const ok = await permissionsGET(deviceRequest(device, "/api/device/permissions?counts=1"));
    expect(ok.status).toBe(200);
    void device;
  });

  it("T4: a device token is invalid as an MCP token", () => {
    const device = makeDevice("tenant-a", "user-a");
    expect(verifyMcpToken(device.token).status).toBe("invalid");
  });
});

describe("scope enforcement (T5)", () => {
  it("a read-only token cannot decide, and the request stays pending", async () => {
    const device = makeDevice("tenant-a", "user-a", ["permissions.read"]);
    createPermissionRequest({
      id: "perm_scope_1",
      identity: { tenantId: "tenant-a", userId: "user-a" },
      conversationId: CONVERSATION,
      tool: "project_run_command",
      summary: "rm -rf build",
    });
    const res = await permissionsPOST(
      deviceRequest(device, "/api/device/permissions", {
        method: "POST",
        body: popBody(device, "/api/device/permissions", {
          requestId: "perm_scope_1",
          decision: "allow_once",
        }),
      }),
    );
    expect(res.status).toBe(403);
    expect(getPermissionRequest({ tenantId: "tenant-a", userId: "user-a" }, "perm_scope_1")?.status).toBe(
      "pending",
    );
  });

  it("a token without the channel scope cannot submit channel messages", async () => {
    const device = makeDevice("tenant-a", "user-a", ["permissions.read", "device.self"]);
    const res = await channelResultsPOST(
      deviceRequest(device, "/api/device/channel/results", {
        method: "POST",
        body: { kind: "ack", ack: { commandId: "x", sessionEpoch: 1, seq: 1, nonce: "n" } },
      }),
    );
    expect(res.status).toBe(403);
  });

  it("refresh cannot widen scopes: refreshed scopes stay a subset of the presented token's", async () => {
    const device = makeDevice("tenant-a", "user-a", ["permissions.read", "device.self"]);
    const res = await refreshPOST(
      deviceRequest(device, "/api/device/refresh", {
        method: "POST",
        body: popBody(device, "/api/device/refresh", { scopes: ["channel", "device.self"] }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { scopes: string[] };
    expect(body.scopes).not.toContain("channel");
    expect(body.scopes).toContain("device.self");
    const only = await refreshPOST(
      deviceRequest(device, "/api/device/refresh", {
        method: "POST",
        body: popBody(device, "/api/device/refresh", { scopes: ["channel"] }),
      }),
    );
    expect(only.status).toBe(400);
  });
});

describe("revocation immediacy (T7)", () => {
  it("after self-revocation the token, refresh and channel are all dead on the next request", async () => {
    const device = makeDevice("tenant-a", "user-a");
    const revoked = await revokePOST(
      deviceRequest(device, "/api/device/revoke", {
        method: "POST",
        body: popBody(device, "/api/device/revoke", {}),
      }),
    );
    expect(revoked.status).toBe(200);
    expect((await meGET(deviceRequest(device, "/api/device/me"))).status).toBe(401);
    const refresh = await refreshPOST(
      deviceRequest(device, "/api/device/refresh", {
        method: "POST",
        body: popBody(device, "/api/device/refresh", {}),
      }),
    );
    expect(refresh.status).toBe(401);
    expect((await channelGET(deviceRequest(device, "/api/device/channel"))).status).toBe(401);
    // The (deviceId, key) pair is retired: re-registration refuses.
    expect(() =>
      sqliteDeviceStore({ dbFile }).createPendingDevice({
        deviceId: device.deviceId,
        tenantId: "tenant-a",
        userId: "user-a",
        publicKey: device.keys.publicKeyBase64url,
        scopes: [...DEVICE_SCOPES],
        now: Date.now(),
      }),
    ).toThrow();
  });

  it("pairing-age expiry behaves the same as revocation", async () => {
    const old = Date.now() - 91 * 24 * 60 * 60_000;
    const device = makeDevice("tenant-a", "user-a", [...DEVICE_SCOPES], old);
    const res = await meGET(deviceRequest(device, "/api/device/me"));
    expect(res.status).toBe(401);
    expect(sqliteDeviceStore({ dbFile }).getDevice(device.deviceId)?.state).toBe("expired");
  });
});

describe("account isolation (T8)", () => {
  it("permission lists and decisions never cross accounts", async () => {
    const a = makeDevice("tenant-a", "user-a");
    const b = makeDevice("tenant-b", "user-b");
    createPermissionRequest({
      id: "perm_iso_a",
      identity: { tenantId: "tenant-a", userId: "user-a" },
      conversationId: CONVERSATION,
      tool: "project_run_command",
      summary: "A's request",
    });
    createPermissionRequest({
      id: "perm_iso_b",
      identity: { tenantId: "tenant-b", userId: "user-b" },
      conversationId: CONVERSATION,
      tool: "project_run_command",
      summary: "B's request",
    });
    const listA = await permissionsGET(
      deviceRequest(a, `/api/device/permissions?c=${CONVERSATION}`),
    );
    const bodyA = (await listA.json()) as { requests: Array<{ id: string }> };
    expect(bodyA.requests.map((r) => r.id)).toContain("perm_iso_a");
    expect(bodyA.requests.map((r) => r.id)).not.toContain("perm_iso_b");
    const decideB = await permissionsPOST(
      deviceRequest(b, "/api/device/permissions", {
        method: "POST",
        body: popBody(b, "/api/device/permissions", {
          requestId: "perm_iso_a",
          decision: "allow_once",
        }),
      }),
    );
    expect(decideB.status).toBe(404);
    expect(getPermissionRequest({ tenantId: "tenant-a", userId: "user-a" }, "perm_iso_a")?.status).toBe(
      "pending",
    );
  });

  it("a token whose claims name another account's device is rejected", async () => {
    const a = makeDevice("tenant-a", "user-a");
    const b = makeDevice("tenant-b", "user-b");
    const forged = mintDeviceToken(deviceTokenSecret(), {
      tenantId: a.tenantId,
      userId: a.userId,
      deviceId: b.deviceId,
      scopes: [...DEVICE_SCOPES],
    });
    const res = await meGET(
      deviceRequest(a, "/api/device/me", { token: forged?.token ?? "" }),
    );
    expect(res.status).toBe(401);
  });
});

describe("per-device rate limits (T10)", () => {
  it("refresh is capped at 60 per hour per device", async () => {
    const device = makeDevice("tenant-a", "user-a");
    let lastStatus = 0;
    for (let i = 0; i < 61; i++) {
      const res = await refreshPOST(
        deviceRequest(device, "/api/device/refresh", {
          method: "POST",
          body: popBody(device, "/api/device/refresh", {}),
        }),
      );
      lastStatus = res.status;
      if (i < 60) expect(res.status).toBe(200);
    }
    expect(lastStatus).toBe(429);
  });

  it("permission decisions are capped at 120 per hour per device", async () => {
    const device = makeDevice("tenant-a", "user-a");
    let lastStatus = 0;
    for (let i = 0; i < 121; i++) {
      const res = await permissionsPOST(
        deviceRequest(device, "/api/device/permissions", {
          method: "POST",
          body: popBody(device, "/api/device/permissions", {
            requestId: "perm_missing",
            decision: "allow_once",
          }),
        }),
      );
      lastStatus = res.status;
      if (i < 120) expect(res.status).toBe(404);
    }
    expect(lastStatus).toBe(429);
  });
});

describe("audit completeness (T11)", () => {
  it("a pairing → command → result → revoke sequence journals every R6.1 field", async () => {
    // Pair for real: finish + redeem for a fresh user/device.
    const user = {
      id: "user-t11",
      email: "t11@example.test",
      email_confirmed_at: "2026-12-11T00:00:00Z",
      identities: [],
    };
    hoisted.browserUser = user;
    hoisted.browserSession = {
      access_token: "t11-access",
      refresh_token: "t11-refresh",
      user: { id: user.id },
    };
    hoisted.redeemUser = user;
    const keys = generateDeviceKeyPair();
    const deviceId = "30000000-0000-4000-8000-000000000011";
    const verifier = "t11-verifier".padEnd(43, "x").slice(0, 43);
    const params = new URLSearchParams({
      challenge: digest(verifier),
      device_id: deviceId,
      device_key: keys.publicKeyBase64url,
      extension_id: "b".repeat(32),
      client_type: "extension",
    });
    hoisted.jar.set(
      "orba_extension_oauth",
      digest(`/api/auth/extension/finish?${params.toString()}`),
    );
    const finishRes = await finishGET(
      new Request(`https://example.test/api/auth/extension/finish?${params.toString()}`),
    );
    expect(finishRes.status).toBe(303);
    const code = new URLSearchParams(
      new URL(finishRes.headers.get("Location") ?? "").hash.replace(/^#/, ""),
    ).get("code") as string;

    const redeemBody: Record<string, unknown> = {
      code,
      verifier,
      deviceId,
      popTimestamp: Date.now(),
      popNonce: "t11-redeem-nonce",
    };
    redeemBody.popSignature = signDevicePop(
      keys.privateKey,
      popCanonicalString({
        method: "POST",
        path: "/api/auth/extension/redeem",
        body: redeemBody,
        timestamp: redeemBody.popTimestamp as number,
        nonce: "t11-redeem-nonce",
      }),
    );
    const redeemRes = await redeemPOST(
      new Request("https://example.test/api/auth/extension/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(redeemBody),
      }),
    );
    expect(redeemRes.status).toBe(200);
    const { deviceToken } = (await redeemRes.json()) as { deviceToken: string };
    const device: TestDevice = {
      deviceId,
      tenantId: user.id,
      userId: user.id,
      keys,
      token: deviceToken,
    };

    // Channel upgrade.
    const nonceRes = await channelGET(deviceRequest(device, "/api/device/channel"));
    expect(nonceRes.status).toBe(200);
    const { upgradeNonce } = (await nonceRes.json()) as { upgradeNonce: string };
    const upgradeRes = await channelPOST(
      deviceRequest(device, "/api/device/channel", {
        method: "POST",
        body: popBody(device, "/api/device/channel", { upgradeNonce }),
      }),
    );
    expect(upgradeRes.status).toBe(200);
    const { epoch } = (await upgradeRes.json()) as { epoch: number };

    // Command + signed result.
    const tracker = getDeviceChannelTracker(getDeviceStore());
    const command = tracker.issueCommand(deviceId, {
      action: { type: "navigate", args: { url: "https://example.test" } },
    });
    expect(command.sessionEpoch).toBe(epoch);
    const { resultSigningPayload } = await import("@/lib/auth/device-channel");
    const result = {
      v: 1,
      kind: "result" as const,
      commandId: command.commandId,
      deviceId,
      sessionEpoch: epoch,
      seq: command.seq,
      status: "ok" as const,
      result: { title: "done" },
      completedAt: Date.now(),
    };
    const resultRes = await channelResultsPOST(
      deviceRequest(device, "/api/device/channel/results", {
        method: "POST",
        body: {
          kind: "result",
          envelope: result,
          signature: signDevicePop(keys.privateKey, resultSigningPayload(result)),
        },
      }),
    );
    expect(resultRes.status).toBe(200);

    // Revoke.
    const revokeRes = await revokePOST(
      deviceRequest(device, "/api/device/revoke", {
        method: "POST",
        body: popBody(device, "/api/device/revoke", {}),
      }),
    );
    expect(revokeRes.status).toBe(200);

    const audit = getDeviceStore().listAudit({ deviceId });
    const byAction = new Map(audit.map((e) => [e.action, e]));
    for (const entry of audit) {
      expect(entry.tenantId).toBe(user.id);
      expect(entry.userId).toBe(user.id);
      expect(entry.deviceId).toBe(deviceId);
      expect(entry.clientType).toBe("extension");
    }
    expect(byAction.get("auth.extension.finish")?.outcome).toBe("grant-created");
    expect(byAction.get("auth.extension.redeem")?.tokenId).toBeTruthy();
    expect(byAction.get("auth.extension.redeem")?.popOutcome).toBe("verified");
    expect(byAction.get("channel.upgrade")?.sessionEpoch).toBe(epoch);
    const resultEntry = byAction.get("channel.result");
    expect(resultEntry?.commandId).toBe(command.commandId);
    expect(resultEntry?.idempotencyKey).toBe(command.idempotencyKey);
    expect(resultEntry?.seq).toBe(command.seq);
    expect(resultEntry?.resultSignatureOutcome).toBe("verified");
    // R6.2: device-executed work is labeled location "browser".
    expect(resultEntry?.location).toBe("browser");
    expect(byAction.get("device.revoke")?.revocationActor).toBe("user-device");
    expect(byAction.get("device.revoke")?.revocationReason).toBe("self-revoke");
  });
});

describe("command delivery + reconciliation routes (slice 5)", () => {
  it("GET /api/device/channel/poll delivers issued commands to the authenticated device", async () => {
    const device = makeDevice("tenant-a", "user-a");
    const tracker = getDeviceChannelTracker(getDeviceStore());
    tracker.adoptEpoch(device.deviceId, 1);
    const command = tracker.issueCommand(device.deviceId, {
      action: { type: "navigate", args: { url: "https://example.test" } },
    });
    const res = await channelPollGET(
      deviceRequest(device, "/api/device/channel/poll?wait=0"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessionOpen: boolean;
      epoch: number;
      commands: Array<{ commandId: string; seq: number }>;
    };
    expect(body.sessionOpen).toBe(true);
    expect(body.epoch).toBe(1);
    expect(body.commands.map((c) => c.commandId)).toEqual([command.commandId]);
  });

  it("the poll route requires the channel scope", async () => {
    const device = makeDevice("tenant-a", "user-a", ["permissions.read"]);
    const res = await channelPollGET(
      deviceRequest(device, "/api/device/channel/poll?wait=0"),
    );
    expect(res.status).toBe(403);
  });

  it("a revoked device's poll is refused immediately", async () => {
    const device = makeDevice("tenant-a", "user-a");
    sqliteDeviceStore({ dbFile }).revokeDevice(device.deviceId, {
      actor: "user-settings",
      reason: "test",
      now: Date.now(),
    });
    const res = await channelPollGET(
      deviceRequest(device, "/api/device/channel/poll?wait=0"),
    );
    expect(res.status).toBe(401);
  });

  it("POST results with kind rejection journals the report and closes nothing", async () => {
    const device = makeDevice("tenant-a", "user-a");
    const tracker = getDeviceChannelTracker(getDeviceStore());
    tracker.adoptEpoch(device.deviceId, 1);
    const command = tracker.issueCommand(device.deviceId, {
      action: { type: "navigate", args: { url: "https://example.test" } },
    });
    const res = await channelResultsPOST(
      deviceRequest(device, "/api/device/channel/results", {
        method: "POST",
        body: {
          kind: "rejection",
          report: {
            reason: "unauthorized-tab",
            commandId: command.commandId,
            sessionEpoch: 1,
            seq: command.seq,
          },
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ recorded: true });
    const audit = getDeviceStore().listAudit({ deviceId: device.deviceId });
    const entry = audit.find((e) => e.action === "channel.rejection.report");
    expect(entry?.detail).toBe("unauthorized-tab");
    expect(entry?.location).toBe("browser");
    // The command is still deliverable — the report closed nothing.
    const poll = await channelPollGET(
      deviceRequest(device, "/api/device/channel/poll?wait=0"),
    );
    const body = (await poll.json()) as { commands: Array<{ commandId: string }> };
    expect(body.commands.map((c) => c.commandId)).toEqual([command.commandId]);

    const bogus = await channelResultsPOST(
      deviceRequest(device, "/api/device/channel/results", {
        method: "POST",
        body: { kind: "rejection", report: { reason: "not-a-reason" } },
      }),
    );
    expect(bogus.status).toBe(409);
  });

  it("a signed result for a prior-epoch command is recorded as a late outcome", async () => {
    const device = makeDevice("tenant-a", "user-a");
    const tracker = getDeviceChannelTracker(getDeviceStore());
    tracker.adoptEpoch(device.deviceId, 1);
    const command = tracker.issueCommand(device.deviceId, {
      action: { type: "navigate", args: { url: "https://example.test" } },
    });
    tracker.adoptEpoch(device.deviceId, 2); // reconnect supersedes epoch 1
    const result = {
      v: 1,
      kind: "result" as const,
      commandId: command.commandId,
      deviceId: device.deviceId,
      sessionEpoch: 1,
      seq: command.seq,
      status: "ok" as const,
      result: { title: "done" },
      completedAt: Date.now(),
    };
    const res = await channelResultsPOST(
      deviceRequest(device, "/api/device/channel/results", {
        method: "POST",
        body: {
          kind: "result",
          envelope: result,
          signature: signDevicePop(device.keys.privateKey, resultSigningPayload(result)),
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ recorded: true, duplicate: false, late: true });
  });
});

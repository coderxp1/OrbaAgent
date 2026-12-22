import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OrbaApiClient } from "./api-client";
import type { DeviceKeyProvider } from "./device-key";
import { PairingManager, type KeyValueStorage } from "./pairing";
import { WorkerCore } from "./worker-core";
import type { PermissionRequestView } from "../shared/permission-contract";

/**
 * Pairing-flow tests (slice 3). The REAL OrbaApiClient runs against
 * a fake device-API transport that reproduces the server semantics
 * the client depends on (slice-2 routes): single-use grants bound
 * to challenge = digest(verifier), 90 s TTL, cross-client refusal
 * without consumption, R5.2 attempt caps that burn the grant, token
 * rotation on refresh, and registry-checked requests where a
 * revoked device gets 401 on the next call. Cryptographic PoP
 * verification itself is pinned by the slice-2 server tests; here
 * the transport requires a signature to be present, and the fake
 * key provider produces a deterministic one.
 */

const ORIGIN = "https://orbaagent.dev";
const CONVERSATION = "session_1796876932738";

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

class MemoryStorage implements KeyValueStorage {
  readonly map = new Map<string, unknown>();
  async get(key: string) {
    return this.map.get(key);
  }
  async set(key: string, value: unknown) {
    this.map.set(key, value);
  }
  async remove(key: string) {
    this.map.delete(key);
  }
}

class FakeKeys implements DeviceKeyProvider {
  retireCount = 0;
  private generation = 0;
  async publicKeyBase64url(): Promise<string> {
    // 43-char base64url, distinct per generation (retirement rotates).
    return Buffer.alloc(32, this.generation).toString("base64url");
  }
  sign = async (_canonical: string): Promise<string> => "c2ln";
  async retire(): Promise<void> {
    this.retireCount += 1;
    this.generation += 1;
  }
}

interface FakeGrant {
  code: string;
  challenge: string;
  clientType: "extension" | "desktop";
  deviceId: string;
  createdAt: number;
  consumed: boolean;
  attempts: number;
}

interface FakeDevice {
  deviceId: string;
  state: "active" | "revoked";
  token: string | null;
  scopes: string[];
  pairedAt: number;
}

class FakeDeviceApi {
  readonly grants = new Map<string, FakeGrant>();
  device: FakeDevice | null = null;
  refreshCalls = 0;
  failRevoke = false;
  private tokenCounter = 0;
  readonly requests: PermissionRequestView[] = [
    {
      id: "perm_1",
      tool: "browser_action",
      summary: "Submit the checkout form on https://shop.example",
      status: "pending",
      decision: null,
      createdAt: "2026-12-11T18:00:00.000Z",
      decidedAt: null,
      runState: "active",
      expiresAt: "2026-12-12T18:00:00.000Z",
      dispatchStatus: null,
      dispatchOutcome: null,
    },
  ];

  constructor(private readonly clock: { now: number }) {}

  issueGrant(input: { challenge: string; clientType: "extension" | "desktop"; deviceId: string }) {
    const code = Buffer.alloc(32, this.grants.size + 7).toString("base64url");
    const grant: FakeGrant = {
      code,
      challenge: input.challenge,
      clientType: input.clientType,
      deviceId: input.deviceId,
      createdAt: this.clock.now,
      consumed: false,
      attempts: 0,
    };
    this.grants.set(code, grant);
    return grant;
  }

  revokeServerSide(): void {
    if (this.device) this.device.state = "revoked";
  }

  private respond(status: number, body: unknown) {
    return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
  }

  private bearer(init: RequestInit): string | null {
    const headers = init.headers as Record<string, string> | undefined;
    const auth = headers?.Authorization;
    return auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  }

  private deviceFor(init: RequestInit): FakeDevice | null {
    const token = this.bearer(init);
    if (!token || !this.device || this.device.token !== token || this.device.state !== "active") {
      return null;
    }
    return this.device;
  }

  private mint(deviceId: string): { deviceToken: string; expiresAt: string; deviceId: string; scopes: string[] } {
    this.tokenCounter += 1;
    const token = `d1.fake-token-${this.tokenCounter}`;
    const scopes = this.device?.scopes ?? ["permissions.read", "permissions.decide", "device.self"];
    this.device = {
      deviceId,
      state: "active",
      token,
      scopes,
      pairedAt: this.device?.pairedAt ?? this.clock.now,
    };
    return {
      deviceToken: token,
      expiresAt: new Date(this.clock.now + 3_600_000).toISOString(),
      deviceId,
      scopes,
    };
  }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};

    if (path === "/api/auth/extension/redeem") {
      const grant = body.code
        ? this.grants.get(String(body.code))
        : [...this.grants.values()].find((g) => g.challenge === body.challenge);
      if (!grant) return this.respond(401, { error: "no grant" });
      if (grant.clientType !== "extension") return this.respond(401, { error: "wrong client" });
      if (grant.deviceId !== body.deviceId) return this.respond(401, { error: "device mismatch" });
      grant.attempts += 1;
      if (body.code && grant.attempts > 10) {
        grant.consumed = true; // R5.2: the cap burns the grant.
        return this.respond(429, { error: "attempt cap" });
      }
      if (grant.consumed) return this.respond(401, { error: "consumed" });
      if (this.clock.now - grant.createdAt > 90_000) return this.respond(401, { error: "expired" });
      if (digest(String(body.verifier)) !== grant.challenge) {
        return this.respond(401, { error: "verifier mismatch" });
      }
      if (typeof body.popSignature !== "string" || !body.popSignature) {
        return this.respond(403, { error: "pop required" });
      }
      grant.consumed = true;
      return this.respond(200, this.mint(grant.deviceId));
    }

    if (path === "/api/device/refresh") {
      if (!this.deviceFor(init)) return this.respond(401, { error: "unauthorized" });
      this.refreshCalls += 1;
      return this.respond(200, this.mint(this.device?.deviceId as string));
    }
    if (path === "/api/device/me") {
      const device = this.deviceFor(init);
      if (!device) return this.respond(401, { error: "unauthorized" });
      return this.respond(200, {
        device: {
          deviceId: device.deviceId,
          label: null,
          browser: "Chrome",
          extensionVersion: "0.2.0",
          state: device.state,
          scopes: device.scopes,
          pairedAt: device.pairedAt,
          lastSeenAt: this.clock.now,
        },
        account: { tenantId: "tenant-1", userId: "user-1" },
      });
    }
    if (path === "/api/device/permissions" && init.method === "GET") {
      if (!this.deviceFor(init)) return this.respond(401, { error: "unauthorized" });
      if (parsed.searchParams.get("counts") === "1") {
        const pending = this.requests.filter((r) => r.status === "pending").length;
        return this.respond(200, { counts: pending ? { [CONVERSATION]: pending } : {} });
      }
      return this.respond(200, { requests: this.requests });
    }
    if (path === "/api/device/permissions" && init.method === "POST") {
      if (!this.deviceFor(init)) return this.respond(401, { error: "unauthorized" });
      const request = this.requests.find((r) => r.id === body.requestId);
      if (request) {
        request.status = "decided";
        request.decision = body.decision as PermissionRequestView["decision"];
        request.decidedAt = new Date(this.clock.now).toISOString();
      }
      return this.respond(200, { request: request ?? null });
    }
    if (path === "/api/device/runs") {
      if (!this.deviceFor(init)) return this.respond(401, { error: "unauthorized" });
      return this.respond(200, {
        runs: [
          {
            runId: "run_1",
            status: "completed",
            text: "Built the landing page",
            createdAt: this.clock.now - 60_000,
            finishedAt: this.clock.now - 30_000,
          },
        ],
      });
    }
    if (path === "/api/device/revoke") {
      if (this.failRevoke) throw new Error("network unreachable");
      const device = this.deviceFor(init);
      if (!device) return this.respond(401, { error: "unauthorized" });
      device.state = "revoked";
      device.token = null;
      return this.respond(200, {});
    }
    return this.respond(404, { error: `unhandled ${path}` });
  };
}

interface Harness {
  clock: { now: number };
  fake: FakeDeviceApi;
  keys: FakeKeys;
  session: MemoryStorage;
  local: MemoryStorage;
  openedTabs: string[];
  core: WorkerCore;
}

function harness(): Harness {
  const clock = { now: 1_767_000_000_000 };
  const fake = new FakeDeviceApi(clock);
  const keys = new FakeKeys();
  const session = new MemoryStorage();
  const local = new MemoryStorage();
  const openedTabs: string[] = [];
  const core = new WorkerCore({
    createApi: (getTokens, sign) =>
      new OrbaApiClient(ORIGIN, {
        getTokens,
        signPop: sign,
        fetchImpl: fake.fetch as unknown as typeof fetch,
        now: () => clock.now,
      }),
    keys,
    sessionStore: session,
    localStore: local,
    openTab: async (url) => {
      openedTabs.push(url);
    },
    extensionId: "abcdefghijklmnopabcdefghijklmnop",
    origin: ORIGIN,
    extensionVersion: "0.2.0",
    now: () => clock.now,
    autoPoll: false,
  });
  return { clock, fake, keys, session, local, openedTabs, core };
}

function challengeFromOpenedTab(h: Harness): string {
  const url = new URL(h.openedTabs[0] as string);
  const next = url.searchParams.get("next") as string;
  const finish = new URLSearchParams(next.split("?")[1]);
  return finish.get("challenge") as string;
}

async function pairViaHandoff(h: Harness): Promise<string> {
  await h.core.handlePanelMessage({ type: "orba.startPairing" });
  const challenge = challengeFromOpenedTab(h);
  const deviceId = await h.core.pairing.currentDeviceId();
  const grant = h.fake.issueGrant({ challenge, clientType: "extension", deviceId });
  const response = await h.core.handleExternalMessage({ type: "orba.grant", code: grant.code });
  expect(response).toEqual({ ok: true, phase: "paired" });
  return grant.code;
}

describe("pairing flow (fake device-API transport)", () => {
  it("startPairing opens the OAuth tab carrying the exact finish URL", async () => {
    const h = harness();
    const state = (await h.core.handlePanelMessage({ type: "orba.startPairing" })) as {
      status: { phase: string };
    };
    expect(state.status.phase).toBe("pairing");
    expect(h.openedTabs).toHaveLength(1);
    const url = new URL(h.openedTabs[0] as string);
    expect(url.origin + url.pathname).toBe(`${ORIGIN}/api/auth/oauth/google`);
    const next = url.searchParams.get("next") as string;
    expect(next.startsWith("/api/auth/extension/finish?")).toBe(true);
    const finish = new URLSearchParams(next.split("?")[1]);
    expect(finish.get("client_type")).toBe("extension");
    expect(finish.get("device_id")).toBe(await h.core.pairing.currentDeviceId());
    expect(finish.get("device_key")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(finish.get("extension_id")).toBe("abcdefghijklmnopabcdefghijklmnop");
    expect(finish.get("challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("happy path: hand-off code redeems, panel state is live, and the token never leaves the worker", async () => {
    const h = harness();
    await pairViaHandoff(h);
    const token = h.fake.device?.token as string;
    expect(token).toMatch(/^d1\./);

    // The token lives in session storage only — never in local storage.
    expect(JSON.stringify([...h.session.map.values()])).toContain(token);
    expect(JSON.stringify([...h.local.map.values()])).not.toContain(token);

    const state = (await h.core.handlePanelMessage({ type: "orba.getPanelState" })) as {
      status: { phase: string };
      device: { deviceId: string } | null;
      account: { userId: string } | null;
      permissions: PermissionRequestView[];
      activity: Array<{ runId: string }>;
    };
    expect(state.status.phase).toBe("paired");
    expect(state.device?.deviceId).toBe(h.fake.device?.deviceId);
    expect(state.account?.userId).toBe("user-1");
    expect(state.permissions.map((r) => r.id)).toEqual(["perm_1"]);
    expect(state.activity.map((r) => r.runId)).toEqual(["run_1"]);

    // No panel-facing payload — state, status, tabs — contains the
    // token or any token-shaped field beyond the expiry timestamp.
    for (const message of [
      { type: "orba.getPanelState" },
      { type: "orba.listAuthorizedTabs" },
    ]) {
      const response = await h.core.handlePanelMessage(message);
      expect(JSON.stringify(response)).not.toContain(token);
      expect(JSON.stringify(response)).not.toContain("deviceToken");
    }
  });

  it("polling fallback redeems with {challenge, verifier} when the hand-off never arrives", async () => {
    const h = harness();
    await h.core.handlePanelMessage({ type: "orba.startPairing" });
    const challenge = challengeFromOpenedTab(h);
    const deviceId = await h.core.pairing.currentDeviceId();
    h.fake.issueGrant({ challenge, clientType: "extension", deviceId });
    await h.core.pairing.pollOnce();
    const status = await h.core.pairing.status();
    expect(status.phase).toBe("paired");
  });

  it("expired code: redeem after the 90 s window fails and the panel state is pairing-expired", async () => {
    const h = harness();
    await h.core.handlePanelMessage({ type: "orba.startPairing" });
    const challenge = challengeFromOpenedTab(h);
    const deviceId = await h.core.pairing.currentDeviceId();
    const grant = h.fake.issueGrant({ challenge, clientType: "extension", deviceId });
    h.clock.now += 91_000;
    const response = await h.core.handleExternalMessage({ type: "orba.grant", code: grant.code });
    expect(response?.ok).toBe(false);
    const status = await h.core.pairing.status();
    expect(status.phase).toBe("pairing-expired");
    expect(h.session.map.has("orba.deviceTokens")).toBe(false);
    // The pending pairing is gone: a later code delivery is a no-op.
    const again = await h.core.handleExternalMessage({ type: "orba.grant", code: grant.code });
    expect(again?.phase).toBe("pairing-expired");
  });

  it("cross-client code is refused without consuming anything, and the real flow still completes", async () => {
    const h = harness();
    await h.core.handlePanelMessage({ type: "orba.startPairing" });
    const challenge = challengeFromOpenedTab(h);
    const deviceId = await h.core.pairing.currentDeviceId();
    const desktopGrant = h.fake.issueGrant({ challenge, clientType: "desktop", deviceId });
    const refused = await h.core.handleExternalMessage({
      type: "orba.grant",
      code: desktopGrant.code,
    });
    expect(refused?.ok).toBe(false);
    expect(desktopGrant.consumed).toBe(false);
    expect((await h.core.pairing.status()).phase).toBe("pairing");
    // The extension's own grant (issued by the real finish) redeems.
    const own = h.fake.issueGrant({ challenge, clientType: "extension", deviceId });
    const accepted = await h.core.handleExternalMessage({ type: "orba.grant", code: own.code });
    expect(accepted).toEqual({ ok: true, phase: "paired" });
  });

  it("attempt-cap burn: a 429 ends the pairing as grant-burned, with nothing authorized", async () => {
    const h = harness();
    await h.core.handlePanelMessage({ type: "orba.startPairing" });
    const challenge = challengeFromOpenedTab(h);
    const deviceId = await h.core.pairing.currentDeviceId();
    const grant = h.fake.issueGrant({ challenge, clientType: "extension", deviceId });
    grant.attempts = 10; // the next code attempt crosses the R5.2 cap
    const response = await h.core.handleExternalMessage({ type: "orba.grant", code: grant.code });
    expect(response?.ok).toBe(false);
    expect(grant.consumed).toBe(true); // burned server-side
    const status = await h.core.pairing.status();
    expect(status.phase).toBe("grant-burned");
    expect(h.session.map.has("orba.deviceTokens")).toBe(false);
  });

  it("refreshes by PoP before expiry and rotates the held token", async () => {
    const h = harness();
    await pairViaHandoff(h);
    const firstToken = h.fake.device?.token;
    h.clock.now += 3_600_000 - 30_000; // inside the refresh skew
    const status = await h.core.pairing.status();
    expect(status.phase).toBe("paired");
    expect(h.fake.refreshCalls).toBe(1);
    expect(h.fake.device?.token).not.toBe(firstToken);
    const stored = h.session.map.get("orba.deviceTokens") as { deviceToken: string };
    expect(stored.deviceToken).toBe(h.fake.device?.token);
  });

  it("server-side revocation clears local state, retires id + key, and renders revoked — never stale paired", async () => {
    const h = harness();
    await pairViaHandoff(h);
    const pairedDeviceId = await h.core.pairing.currentDeviceId();
    h.fake.revokeServerSide();

    const state = (await h.core.handlePanelMessage({ type: "orba.getPanelState" })) as {
      status: { phase: string; deviceId: string };
      device: unknown;
      permissions: unknown[];
    };
    expect(state.status.phase).toBe("revoked");
    expect(state.device).toBeNull();
    expect(state.permissions).toEqual([]);
    expect(h.session.map.has("orba.deviceTokens")).toBe(false);
    expect(h.local.map.has("orba.deviceRecord")).toBe(false);
    expect(h.keys.retireCount).toBe(1);
    expect(state.status.deviceId).not.toBe(pairedDeviceId);
    // The revoked notice persists across worker restarts.
    const again = (await h.core.handlePanelMessage({ type: "orba.getPanelState" })) as {
      status: { phase: string };
    };
    expect(again.status.phase).toBe("revoked");
  });

  it("handleUnauthorized applies the same wipe + retire as a panel-path 401, and is a no-op when unpaired", async () => {
    const h = harness();
    // Nothing to clear: no state change, no retirement.
    await h.core.pairing.handleUnauthorized();
    expect((await h.core.pairing.status()).phase).toBe("unpaired");
    expect(h.keys.retireCount).toBe(0);

    await pairViaHandoff(h);
    const pairedDeviceId = await h.core.pairing.currentDeviceId();
    // The channel poll's 401 path (slice 6): no panel call involved.
    await h.core.pairing.handleUnauthorized();
    const status = await h.core.pairing.status();
    expect(status.phase).toBe("revoked");
    expect(status.deviceId).not.toBe(pairedDeviceId);
    expect(h.session.map.has("orba.deviceTokens")).toBe(false);
    expect(h.local.map.has("orba.deviceRecord")).toBe(false);
    expect(h.keys.retireCount).toBe(1);
  });

  it("disconnect notifies the server and wipes locally; a failed notify still wipes", async () => {
    const h = harness();
    await pairViaHandoff(h);
    const state = (await h.core.handlePanelMessage({ type: "orba.disconnectDevice" })) as {
      status: { phase: string };
    };
    expect(h.fake.device?.state).toBe("revoked");
    expect(state.status.phase).toBe("unpaired");
    expect(h.session.map.has("orba.deviceTokens")).toBe(false);

    const h2 = harness();
    await pairViaHandoff(h2);
    h2.fake.failRevoke = true;
    const state2 = (await h2.core.handlePanelMessage({ type: "orba.disconnectDevice" })) as {
      status: { phase: string };
    };
    expect(state2.status.phase).toBe("unpaired");
    expect(h2.session.map.has("orba.deviceTokens")).toBe(false);
    expect(h2.local.map.has("orba.deviceRecord")).toBe(false);
  });

  it("permission decisions flow through the worker and return refreshed live state", async () => {
    const h = harness();
    await pairViaHandoff(h);
    const state = (await h.core.handlePanelMessage({
      type: "orba.decidePermission",
      requestId: "perm_1",
      decision: "allow_once",
    })) as { permissions: PermissionRequestView[] };
    expect(h.fake.requests[0]?.status).toBe("decided");
    expect(h.fake.requests[0]?.decision).toBe("allow_once");
    expect(state.permissions[0]?.status).toBe("decided");
    expect(JSON.stringify(state)).not.toContain(h.fake.device?.token as string);
  });

  it("a fresh worker over the same storage restores the pairing (service-worker restart)", async () => {
    const h = harness();
    await pairViaHandoff(h);
    const core2 = new WorkerCore({
      createApi: (getTokens, sign) =>
        new OrbaApiClient(ORIGIN, {
          getTokens,
          signPop: sign,
          fetchImpl: h.fake.fetch as unknown as typeof fetch,
          now: () => h.clock.now,
        }),
      keys: h.keys,
      sessionStore: h.session,
      localStore: h.local,
      openTab: async () => {},
      extensionId: "abcdefghijklmnopabcdefghijklmnop",
      origin: ORIGIN,
      now: () => h.clock.now,
      autoPoll: false,
    });
    const status = await core2.pairing.status();
    expect(status.phase).toBe("paired");
  });
});

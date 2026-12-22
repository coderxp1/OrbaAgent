import { describe, expect, it } from "vitest";
import type { CommandEnvelope, ResultEnvelope } from "../shared/command-protocol";
import type { PanelState } from "../shared/panel-protocol";
import { ManualCommandTransport } from "./channel-client";
import type { DeviceKeyProvider } from "./device-key";
import type { DeviceApi, KeyValueStorage } from "./pairing";
import type { TabInfo, TabsPort } from "./tabs-port";
import { WorkerCore } from "./worker-core";

/**
 * Worker-core panel tests (slice 4). The panel messages for tab
 * granting/revocation and channel control run against a fully fake
 * device API (pairing + channel surfaces), a manual transport and
 * fake tabs, and the assertions are behavioral: a grant sent as a
 * panel message changes what the NEXT command over the channel may
 * do, and a revoke takes it away again — the registry the panel
 * renders is the same registry the executor enforces.
 */

const ORIGIN = "https://orbaagent.dev";
const TAB_ORIGIN = "https://shop.example";
const NOW = 1_700_000_000_000;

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

const fakeKeys: DeviceKeyProvider = {
  publicKeyBase64url: async () => "fake-public-key",
  sign: async (canonical: string) => `sig:${canonical.length}`,
  retire: async () => {},
};

class FakeDeviceApi implements DeviceApi {
  epoch = 0;
  submissions: Record<string, unknown>[] = [];

  async redeemGrant(input: { deviceId: string }) {
    return {
      deviceToken: "d1.fake-token",
      expiresAt: new Date(NOW + 3_600_000).toISOString(),
      deviceId: input.deviceId,
      scopes: ["channel", "permissions.read"],
    };
  }

  async refresh() {
    return {
      deviceToken: "d1.fake-token-2",
      expiresAt: new Date(NOW + 3_600_000).toISOString(),
      deviceId: "device",
      scopes: ["channel", "permissions.read"],
    };
  }

  async me() {
    return {
      device: { deviceId: "device", state: "active" },
      account: { tenantId: "t", userId: "u" },
    };
  }

  async permissionCounts() {
    return {};
  }

  async listPermissions() {
    return [];
  }

  async listRuns() {
    return { runs: [] };
  }

  async decidePermission() {}

  async revoke() {}

  async channelUpgradeNonce() {
    return { upgradeNonce: "upgrade-1", expiresAt: NOW + 60_000 };
  }

  async channelUpgrade() {
    this.epoch += 1;
    return { epoch: this.epoch, deviceId: "device" };
  }

  async submitChannelMessage(message: Record<string, unknown>) {
    this.submissions.push(message);
    return { recorded: true };
  }

  async channelPoll() {
    return { sessionOpen: this.epoch > 0, epoch: this.epoch, commands: [] };
  }

  results(): ResultEnvelope[] {
    return this.submissions
      .filter((m) => m.kind === "result")
      .map((m) => (m as { envelope: ResultEnvelope }).envelope);
  }
}

class FakeTabsPort implements TabsPort {
  extracted = 0;

  constructor(private readonly tabs: Map<number, string>) {}

  async listOpenTabs(): Promise<TabInfo[]> {
    return [...this.tabs.entries()].map(([tabId, origin]) => ({ tabId, origin }));
  }

  async getTab(tabId: number): Promise<TabInfo | null> {
    const origin = this.tabs.get(tabId);
    return origin ? { tabId, origin } : null;
  }

  async sendToTab(_tabId: number, message: Record<string, unknown>): Promise<unknown> {
    if (message.type === "orba.extractPage") {
      this.extracted += 1;
      return { title: "Shop", text: "hello", fields: [] };
    }
    return { ok: false, error: "unknown-message" };
  }
}

async function until(condition: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`condition not met: ${label}`);
}

interface Fixture {
  core: WorkerCore;
  api: FakeDeviceApi;
  transport: ManualCommandTransport;
  tabs: FakeTabsPort;
}

async function pairedCore(): Promise<Fixture> {
  const api = new FakeDeviceApi();
  const transport = new ManualCommandTransport();
  const tabs = new FakeTabsPort(new Map([[7, TAB_ORIGIN]]));
  const core = new WorkerCore(
    {
      createApi: () => api,
      keys: fakeKeys,
      sessionStore: new MemoryStorage(),
      localStore: new MemoryStorage(),
      openTab: async () => {},
      extensionId: "ext-1",
      origin: ORIGIN,
      autoPoll: false,
      now: () => NOW,
    },
    { tabsPort: tabs, transport, now: () => NOW },
  );
  await core.handlePanelMessage({ type: "orba.startPairing" });
  const handedOff = await core.handleExternalMessage({ type: "orba.grant", code: "code-1" });
  expect(handedOff).toEqual({ ok: true, phase: "paired" });
  const state = (await core.handlePanelMessage({ type: "orba.getPanelState" })) as PanelState;
  expect(state.status.phase).toBe("paired");
  return { core, api, transport, tabs };
}

let seq = 0;
function command(api: FakeDeviceApi, deviceId: string): CommandEnvelope {
  seq += 1;
  return {
    v: 1,
    kind: "command",
    commandId: `cmd-w${seq}`,
    deviceId,
    sessionEpoch: api.epoch,
    seq,
    nonce: `nonce-w${seq}`,
    issuedAt: NOW,
    expiresAt: NOW + 30_000,
    action: { type: "extract_page", tabId: 7 },
    idempotencyKey: `cmd-w${seq}`,
  };
}

describe("WorkerCore panel: tab granting and channel control", () => {
  it("grant and revoke from the panel take effect on the very next command", async () => {
    const { core, api, transport, tabs } = await pairedCore();
    const deviceId = await core.pairing.currentDeviceId();

    const connected = (await core.handlePanelMessage({
      type: "orba.connectChannel",
    })) as PanelState;
    expect(connected.channel).toMatchObject({ state: "connected", epoch: 1 });
    expect(connected.openTabs).toEqual([{ tabId: 7, origin: TAB_ORIGIN }]);

    // No grant yet: the command is denied and the page untouched.
    transport.deliver(command(api, deviceId));
    await until(() => api.results().length === 1, "denied result");
    expect(api.results()[0]!.status).toBe("denied");
    expect(tabs.extracted).toBe(0);

    // Grant (session) through the panel: the next command executes,
    // and the returned state renders the registry entry.
    const granted = (await core.handlePanelMessage({
      type: "orba.grantTab",
      tabId: 7,
      origin: TAB_ORIGIN,
      scope: "session",
    })) as PanelState;
    expect(granted.tabs).toEqual([{ tabId: 7, origin: TAB_ORIGIN, scope: "session" }]);

    transport.deliver(command(api, deviceId));
    await until(() => api.results().length === 2, "executed result");
    expect(api.results()[1]!.status).toBe("ok");
    expect(tabs.extracted).toBe(1);

    // Revoke through the panel: the very next command is denied.
    const revoked = (await core.handlePanelMessage({
      type: "orba.revokeTab",
      tabId: 7,
    })) as PanelState;
    expect(revoked.tabs).toEqual([]);

    transport.deliver(command(api, deviceId));
    await until(() => api.results().length === 3, "denied-after-revoke result");
    expect(api.results()[2]!.status).toBe("denied");
    expect(tabs.extracted).toBe(1);
  });

  it("an origin grant from the panel covers the tab, and revokeOrigin removes it", async () => {
    const { core, api, transport, tabs } = await pairedCore();
    const deviceId = await core.pairing.currentDeviceId();
    await core.handlePanelMessage({ type: "orba.connectChannel" });

    await core.handlePanelMessage({
      type: "orba.grantTab",
      tabId: 7,
      origin: TAB_ORIGIN,
      scope: "origin",
    });
    transport.deliver(command(api, deviceId));
    await until(() => api.results().length === 1, "executed under origin grant");
    expect(api.results()[0]!.status).toBe("ok");
    expect(tabs.extracted).toBe(1);

    await core.handlePanelMessage({ type: "orba.revokeOrigin", origin: TAB_ORIGIN });
    transport.deliver(command(api, deviceId));
    await until(() => api.results().length === 2, "denied after origin revoke");
    expect(api.results()[1]!.status).toBe("denied");
  });

  it("a tab-scoped grant naming an origin the tab does not show is refused", async () => {
    const { core } = await pairedCore();
    const response = await core.handlePanelMessage({
      type: "orba.grantTab",
      tabId: 7,
      origin: "https://evil.example",
      scope: "session",
    });
    expect(response).toEqual({ error: "tab origin mismatch" });
    expect(core.registry.listAuthorized()).toEqual([]);
  });

  it("without an injected transport, the core builds the poll transport from the pairing session", async () => {
    const api = new FakeDeviceApi();
    const tabs = new FakeTabsPort(new Map([[7, TAB_ORIGIN]]));
    const core = new WorkerCore(
      {
        createApi: () => api,
        keys: fakeKeys,
        sessionStore: new MemoryStorage(),
        localStore: new MemoryStorage(),
        openTab: async () => {},
        extensionId: "ext-1",
        origin: ORIGIN,
        autoPoll: false,
        now: () => NOW,
      },
      { tabsPort: tabs, now: () => NOW },
    );
    await core.handlePanelMessage({ type: "orba.startPairing" });
    const handedOff = await core.handleExternalMessage({ type: "orba.grant", code: "code-1" });
    expect(handedOff).toEqual({ ok: true, phase: "paired" });

    const connected = (await core.handlePanelMessage({
      type: "orba.connectChannel",
    })) as PanelState;
    expect(connected.channel).toMatchObject({ state: "connected", epoch: 1 });

    // Close the channel so the poll loop stops with the test.
    (await core.channelClient())?.disconnect();
    expect((await core.channelClient())?.status().state).toBe("disconnected");
  });

  it("the panel stop message halts the channel and the state renders it", async () => {
    const { core } = await pairedCore();
    await core.handlePanelMessage({ type: "orba.connectChannel" });
    const stopped = (await core.handlePanelMessage({
      type: "orba.stopExecution",
    })) as PanelState;
    expect(stopped.channel).toMatchObject({ state: "connected", halted: true });
    expect(core.journal.list().map((e) => e.event)).toContain("stop-all");
  });
});

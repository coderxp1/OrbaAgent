import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ChannelClient,
  ManualCommandTransport,
  type ChannelApi,
} from "./channel-client";
import { ClientJournal } from "./client-journal";
import { TabCommandExecutor } from "./command-executor";
import { TabRegistry } from "./tab-registry";
import type { TabInfo, TabsPort } from "./tabs-port";
import { isSensitiveField, type FieldDescriptor } from "../content/page-safety";
import {
  CommandReceiver,
  type CommandEnvelope,
  type ResultEnvelope,
} from "../shared/command-protocol";

/**
 * Command channel client tests (slice 4). The client runs against a
 * fake channel API (the slice-2 endpoints' semantics as the client
 * consumes them: upgrade opens a new epoch, submissions are
 * recorded) and fake tabs that reproduce the content script's
 * behavior — including refusing sensitive fields with the REAL
 * page-safety classifier. A gateable response lets tests hold an
 * execution in flight across aborts, stops and reconnects.
 */

const DEVICE_ID = "device-1";
const NOW = 1_700_000_000_000;
const ORIGIN = "https://shop.example";

const sign = async (payload: string): Promise<string> =>
  `sig:${createHash("sha256").update(payload).digest("base64url").slice(0, 16)}`;

class FakeChannelApi implements ChannelApi {
  epoch = 0;
  submissions: Record<string, unknown>[] = [];
  /** Message kinds whose submission throws, to prove best-effort paths. */
  failKinds = new Set<string>();

  async channelUpgradeNonce() {
    return { upgradeNonce: `upgrade-${this.epoch + 1}`, expiresAt: NOW + 60_000 };
  }

  async channelUpgrade() {
    this.epoch += 1;
    return { epoch: this.epoch, deviceId: DEVICE_ID };
  }

  async submitChannelMessage(message: Record<string, unknown>) {
    if (this.failKinds.has(String(message.kind))) throw new Error("submission failed");
    this.submissions.push(message);
    return { recorded: true };
  }

  rejections(): { reason: string; commandId?: string; sessionEpoch?: number; seq?: number }[] {
    return this.submissions
      .filter((m) => m.kind === "rejection")
      .map(
        (m) =>
          (
            m as {
              report: { reason: string; commandId?: string; sessionEpoch?: number; seq?: number };
            }
          ).report,
      );
  }

  results(): { envelope: ResultEnvelope; signature: string }[] {
    return this.submissions
      .filter((m) => m.kind === "result")
      .map((m) => m as unknown as { envelope: ResultEnvelope; signature: string });
  }

  acks(): { commandId: string; seq: number; sessionEpoch: number; nonce: string }[] {
    return this.submissions
      .filter((m) => m.kind === "ack")
      .map(
        (m) =>
          (m as { ack: { commandId: string; seq: number; sessionEpoch: number; nonce: string } })
            .ack,
      );
  }
}

interface FakeField extends FieldDescriptor {
  value?: string;
}

class FakeTab {
  fields = new Map<string, FakeField>();
  messages: Record<string, unknown>[] = [];
  /** When set, the named message type waits for this promise before answering. */
  gates = new Map<string, Promise<void>>();

  async handle(message: Record<string, unknown>): Promise<unknown> {
    this.messages.push(message);
    const gate = this.gates.get(String(message.type));
    if (gate) await gate;
    switch (message.type) {
      case "orba.extractPage":
        return { title: "Shop", text: "hello", fields: [] };
      case "orba.describeField": {
        const field = this.fields.get(String(message.selector));
        if (!field) return { error: "element-not-found" };
        const { value: _value, ...descriptor } = field;
        return { descriptor };
      }
      case "orba.fillField": {
        const field = this.fields.get(String(message.selector));
        if (!field) return { ok: false, error: "element-not-found" };
        if (isSensitiveField(field)) return { ok: false, error: "credential-field-refused" };
        field.value = String(message.value);
        return { ok: true };
      }
      default:
        return { ok: false, error: "unknown-message" };
    }
  }

  count(type: string): number {
    return this.messages.filter((m) => m.type === type).length;
  }
}

class FakeTabsPort implements TabsPort {
  tabs = new Map<number, FakeTab & { origin: string; title?: string }>();

  addTab(tabId: number, origin: string): FakeTab {
    const tab = new FakeTab() as FakeTab & { origin: string; title?: string };
    tab.origin = origin;
    this.tabs.set(tabId, tab);
    return tab;
  }

  async listOpenTabs(): Promise<TabInfo[]> {
    return [...this.tabs.entries()].map(([tabId, tab]) => ({
      tabId,
      origin: tab.origin,
      title: tab.title,
    }));
  }

  async getTab(tabId: number): Promise<TabInfo | null> {
    const tab = this.tabs.get(tabId);
    return tab ? { tabId, origin: tab.origin, title: tab.title } : null;
  }

  async sendToTab(tabId: number, message: Record<string, unknown>): Promise<unknown> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error("tab-unreachable");
    return tab.handle(message);
  }
}

interface Harness {
  api: FakeChannelApi;
  transport: ManualCommandTransport;
  registry: TabRegistry;
  tabs: FakeTabsPort;
  journal: ClientJournal;
  client: ChannelClient;
}

function harness(): Harness {
  const api = new FakeChannelApi();
  const transport = new ManualCommandTransport();
  const registry = new TabRegistry();
  const tabs = new FakeTabsPort();
  const journal = new ClientJournal(() => NOW);
  const client = new ChannelClient({
    api,
    signResult: sign,
    executor: new TabCommandExecutor(registry, tabs, journal, () => NOW),
    journal,
    transport,
    receiver: new CommandReceiver({ deviceId: DEVICE_ID, now: () => NOW }),
  });
  return { api, transport, registry, tabs, journal, client };
}

let commandCounter = 0;
function envelope(
  api: FakeChannelApi,
  action: CommandEnvelope["action"],
  overrides: Partial<CommandEnvelope> = {},
): CommandEnvelope {
  commandCounter += 1;
  const commandId = `cmd-${commandCounter}`;
  return {
    v: 1,
    kind: "command",
    commandId,
    deviceId: DEVICE_ID,
    sessionEpoch: api.epoch,
    seq: commandCounter,
    nonce: `nonce-${commandCounter}`,
    issuedAt: NOW,
    expiresAt: NOW + 30_000,
    action,
    idempotencyKey: commandId,
    ...overrides,
  };
}

async function until(condition: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`condition not met: ${label}`);
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("ChannelClient", () => {
  it("connect performs the upgrade handshake and opens the server epoch", async () => {
    const h = harness();
    const { epoch } = await h.client.connect();
    expect(epoch).toBe(1);
    expect(h.client.status()).toMatchObject({ state: "connected", epoch: 1, halted: false });
    expect(h.journal.list().map((e) => e.event)).toContain("channel-connected");
  });

  it("executes an authorized command once, acks it, and submits a signed result", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");
    const env = envelope(h.api, { type: "extract_page", tabId: 7 });

    await h.client.handleEnvelope(env);
    await until(() => h.api.results().length === 1, "one result");

    expect(tab.count("orba.extractPage")).toBe(1);
    expect(h.api.acks()).toEqual([
      { commandId: env.commandId, seq: env.seq, sessionEpoch: 1, nonce: env.nonce },
    ]);
    const [result] = h.api.results();
    expect(result!.envelope).toMatchObject({
      commandId: env.commandId,
      status: "ok",
      sessionEpoch: 1,
      seq: env.seq,
    });
    expect(result!.signature).toMatch(/^sig:/);
  });

  it("answers a replayed command from the cached outcome with zero re-executions", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");
    const env = envelope(h.api, { type: "extract_page", tabId: 7 });

    await h.client.handleEnvelope(env);
    await until(() => h.api.results().length === 1, "first result");

    await h.client.handleEnvelope(env);
    await until(() => h.api.results().length === 2, "cached result re-sent");

    expect(tab.count("orba.extractPage")).toBe(1);
    expect(h.api.results()[1]!.envelope).toEqual(h.api.results()[0]!.envelope);
    expect(h.journal.forCommand(env.commandId).map((e) => e.event)).toContain("command-duplicate");
  });

  it("a duplicate arriving while in flight starts no second execution", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");
    const gate = deferred();
    tab.gates.set("orba.extractPage", gate.promise);
    const env = envelope(h.api, { type: "extract_page", tabId: 7 });

    await h.client.handleEnvelope(env);
    await h.client.handleEnvelope(env);
    expect(tab.count("orba.extractPage")).toBe(1);
    expect(h.api.results()).toHaveLength(0);

    gate.release();
    await until(() => h.api.results().length === 1, "single result after release");
    expect(tab.count("orba.extractPage")).toBe(1);
  });

  it("refuses a sequence regression without executing or reporting a result", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");

    const first = envelope(h.api, { type: "extract_page", tabId: 7 }, { seq: 5 });
    await h.client.handleEnvelope(first);
    await until(() => h.api.results().length === 1, "first result");

    const regressed = envelope(h.api, { type: "extract_page", tabId: 7 }, { seq: 3 });
    await h.client.handleEnvelope(regressed);

    expect(tab.count("orba.extractPage")).toBe(1);
    expect(h.api.results()).toHaveLength(1);
    // The refusal is journaled locally AND reported to the server
    // (kind "rejection", slice 5) with the envelope's identifiers.
    await until(() => h.api.rejections().length === 1, "rejection report submitted");
    expect(h.api.rejections()).toEqual([
      { reason: "seq-regression", commandId: regressed.commandId, sessionEpoch: 1, seq: 3 },
    ]);
    expect(h.journal.forCommand(regressed.commandId)).toEqual([
      expect.objectContaining({ event: "command-rejected", detail: "seq-regression" }),
      expect.objectContaining({ event: "rejection-reported", detail: "seq-regression" }),
    ]);
  });

  it("a failed rejection report is journaled and blocks nothing", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");
    h.api.failKinds.add("rejection");

    const regressed = envelope(h.api, { type: "extract_page", tabId: 7 }, { sessionEpoch: 99 });
    await h.client.handleEnvelope(regressed);
    await until(
      () =>
        h.journal
          .forCommand(regressed.commandId)
          .some((e) => e.event === "rejection-report-failed"),
      "failed report journaled",
    );
    expect(h.api.rejections()).toHaveLength(0);
    expect(tab.count("orba.extractPage")).toBe(0);

    // Execution paths are untouched: a valid command still runs.
    const valid = envelope(h.api, { type: "extract_page", tabId: 7 });
    await h.client.handleEnvelope(valid);
    await until(() => h.api.results().length === 1, "valid result after failed report");
    expect(tab.count("orba.extractPage")).toBe(1);
  });

  it("refuses an expired command without consuming sequence state", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");

    const expired = envelope(
      h.api,
      { type: "extract_page", tabId: 7 },
      { seq: 9, expiresAt: NOW - 1 },
    );
    await h.client.handleEnvelope(expired);
    expect(tab.count("orba.extractPage")).toBe(0);
    await until(() => h.api.rejections().length === 1, "expiry report submitted");
    expect(h.api.rejections()).toEqual([
      { reason: "expired", commandId: expired.commandId, sessionEpoch: 1, seq: 9 },
    ]);
    expect(h.journal.forCommand(expired.commandId)).toEqual([
      expect.objectContaining({ event: "command-rejected", detail: "expired" }),
      expect.objectContaining({ event: "rejection-reported", detail: "expired" }),
    ]);

    // A later valid envelope with a LOWER seq still executes: the
    // expired envelope never advanced the sequence.
    const valid = envelope(h.api, { type: "extract_page", tabId: 7 }, { seq: 1 });
    await h.client.handleEnvelope(valid);
    await until(() => h.api.results().length === 1, "valid result");
    expect(tab.count("orba.extractPage")).toBe(1);
  });

  it("refuses a command for an unauthorized tab and never touches the page", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    const env = envelope(h.api, { type: "extract_page", tabId: 7 });

    await h.client.handleEnvelope(env);
    await until(() => h.api.results().length === 1, "denied result");

    expect(tab.messages).toHaveLength(0);
    expect(h.api.results()[0]!.envelope.status).toBe("denied");
    expect(h.journal.forCommand(env.commandId).map((e) => e.event)).toContain("command-denied");
    // The refusal is also reported in the server's protocol-error
    // vocabulary; the signed denied result above still closes the
    // command — the report itself claims no outcome.
    await until(() => h.api.rejections().length === 1, "unauthorized-tab report submitted");
    expect(h.api.rejections()).toEqual([
      { reason: "unauthorized-tab", commandId: env.commandId, sessionEpoch: 1, seq: env.seq },
    ]);
  });

  it("reconnect mid-command: exactly one execution, uncertain marked, cached result re-sent once", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");
    const gate = deferred();
    tab.gates.set("orba.extractPage", gate.promise);
    const env = envelope(h.api, { type: "extract_page", tabId: 7 });

    h.transport.deliver(env);
    await until(() => tab.count("orba.extractPage") === 1, "execution started");

    h.transport.drop();
    expect(h.client.status().state).toBe("disconnected");
    expect(h.journal.forCommand(env.commandId).map((e) => e.event)).toContain("command-uncertain");

    gate.release();
    await until(
      () => h.journal.forCommand(env.commandId).some((e) => e.event === "command-completed"),
      "execution settled during the outage",
    );
    // Nothing could be submitted while disconnected.
    expect(h.api.results()).toHaveLength(0);

    const { epoch } = await h.client.connect();
    expect(epoch).toBe(2);
    await until(() => h.api.results().length === 1, "cached result re-sent after reconnect");
    expect(tab.count("orba.extractPage")).toBe(1);
    expect(h.api.results()[0]!.envelope.commandId).toBe(env.commandId);
    expect(h.journal.forCommand(env.commandId).map((e) => e.event)).toContain("result-resent");
  });

  it("stop during a fill prevents the fill from ever being dispatched", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    tab.fields.set("#name", { type: "text", name: "name" });
    h.registry.approve(7, ORIGIN, "session");
    const gate = deferred();
    tab.gates.set("orba.describeField", gate.promise);
    const env = envelope(h.api, {
      type: "fill_field",
      tabId: 7,
      args: { selector: "#name", value: "Ada" },
    });

    await h.client.handleEnvelope(env);
    await until(() => tab.count("orba.describeField") === 1, "describe dispatched");
    h.client.stopAll();
    gate.release();

    await until(() => h.api.results().length === 1, "aborted result");
    expect(h.api.results()[0]!.envelope.status).toBe("aborted");
    expect(tab.count("orba.fillField")).toBe(0);
    expect(tab.fields.get("#name")!.value).toBeUndefined();
  });

  it("a channel abort envelope aborts the named in-flight command", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");
    const gate = deferred();
    tab.gates.set("orba.extractPage", gate.promise);
    const env = envelope(h.api, { type: "extract_page", tabId: 7 });

    await h.client.handleEnvelope(env);
    await until(() => tab.count("orba.extractPage") === 1, "execution in flight");

    const abort = envelope(
      h.api,
      { type: "abort", args: { commandId: env.commandId } },
      { kind: "abort" },
    );
    await h.client.handleEnvelope(abort);
    gate.release();

    await until(() => h.api.results().length === 2, "both results submitted");
    const byId = new Map(h.api.results().map((r) => [r.envelope.commandId, r.envelope]));
    expect(byId.get(env.commandId)!.status).toBe("aborted");
    expect(byId.get(abort.commandId)).toMatchObject({
      status: "ok",
      result: { aborted: env.commandId, wasInFlight: true },
    });
    expect(tab.count("orba.extractPage")).toBe(1);
  });

  it("after stop-all, new commands are answered aborted until the next connect", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");
    h.client.stopAll();

    const stopped = envelope(h.api, { type: "extract_page", tabId: 7 });
    await h.client.handleEnvelope(stopped);
    await until(() => h.api.results().length === 1, "aborted answer");
    expect(h.api.results()[0]!.envelope.status).toBe("aborted");
    expect(tab.count("orba.extractPage")).toBe(0);

    h.client.disconnect();
    await h.client.connect();
    const resumed = envelope(h.api, { type: "extract_page", tabId: 7 });
    await h.client.handleEnvelope(resumed);
    await until(() => h.api.results().length === 2, "execution after reconnect");
    expect(h.api.results()[1]!.envelope.status).toBe("ok");
    expect(tab.count("orba.extractPage")).toBe(1);
  });

  it("refuses to fill a credential field before any mutation is dispatched", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    tab.fields.set("#pw", { type: "password", name: "password" });
    h.registry.approve(7, ORIGIN, "session");
    const env = envelope(h.api, {
      type: "fill_field",
      tabId: 7,
      args: { selector: "#pw", value: "hunter2" },
    });

    await h.client.handleEnvelope(env);
    await until(() => h.api.results().length === 1, "refusal result");

    expect(h.api.results()[0]!.envelope).toMatchObject({
      status: "error",
      error: "credential-field-refused",
    });
    expect(tab.count("orba.fillField")).toBe(0);
    expect(tab.fields.get("#pw")!.value).toBeUndefined();
  });

  it("a once-grant covers exactly one command; the next is denied", async () => {
    const h = harness();
    await h.client.connect();
    const tab = h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "once");

    const first = envelope(h.api, { type: "extract_page", tabId: 7 });
    await h.client.handleEnvelope(first);
    await until(() => h.api.results().length === 1, "first result");
    expect(h.api.results()[0]!.envelope.status).toBe("ok");

    const second = envelope(h.api, { type: "extract_page", tabId: 7 });
    await h.client.handleEnvelope(second);
    await until(() => h.api.results().length === 2, "second result");
    expect(h.api.results()[1]!.envelope.status).toBe("denied");
    expect(tab.count("orba.extractPage")).toBe(1);
  });
});

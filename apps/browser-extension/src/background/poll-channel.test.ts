import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { CommandEnvelope, ResultEnvelope } from "../shared/command-protocol";
import { CommandReceiver } from "../shared/command-protocol";
import { DeviceApiError } from "./api-client";
import { type ChannelApi, ChannelClient } from "./channel-client";
import { ClientJournal } from "./client-journal";
import { TabCommandExecutor } from "./command-executor";
import { PollCommandTransport } from "./poll-transport";
import { TabRegistry } from "./tab-registry";
import type { TabInfo, TabsPort } from "./tabs-port";

/**
 * End-to-end poll channel tests (slice 6). A fake server implements
 * the slice-5 semantics the client now depends on:
 *  - poll returns the device's pending envelopes; delivery marks
 *    nothing, so an envelope with no recorded result is
 *    RE-DELIVERED VERBATIM by the next poll;
 *  - only a result closes a command; a re-submitted result for a
 *    closed command is answered as a duplicate;
 *  - a rejection report is journaled server-side and closes
 *    NOTHING — the named command stays pending;
 *  - a revoked device's poll is a 401, including mid-wait.
 * The client side is the real ChannelClient + PollCommandTransport
 * + CommandReceiver + TabCommandExecutor; only tabs are faked.
 */

const DEVICE_ID = "device-1";
const NOW = 1_700_000_000_000;
const ORIGIN = "https://shop.example";

const sign = async (payload: string): Promise<string> =>
  `sig:${createHash("sha256").update(payload).digest("base64url").slice(0, 16)}`;

interface RejectionReport {
  reason: string;
  commandId?: string;
  sessionEpoch?: number;
  seq?: number;
}

class FakeDeviceServer implements ChannelApi {
  epoch = 0;
  sessionOpen = false;
  revoked = false;
  /** When set, the next poll waits on this gate before answering. */
  pollGate: Promise<void> | null = null;
  /** Lose the next result submission, as a dropped response would. */
  dropNextResult = false;

  readonly pending = new Map<string, CommandEnvelope>();
  readonly outcomes = new Map<string, ResultEnvelope>();
  readonly rejectionReports: RejectionReport[] = [];
  pollCalls = 0;
  resultAttempts = 0;
  private seqCounter = 0;

  issue(
    action: CommandEnvelope["action"],
    overrides: Partial<CommandEnvelope> = {},
  ): CommandEnvelope {
    this.seqCounter += 1;
    const commandId = `cmd-s${this.seqCounter}`;
    const envelope: CommandEnvelope = {
      v: 1,
      kind: "command",
      commandId,
      deviceId: DEVICE_ID,
      sessionEpoch: this.epoch,
      seq: this.seqCounter,
      nonce: `nonce-s${this.seqCounter}`,
      issuedAt: NOW,
      expiresAt: NOW + 30_000,
      action,
      idempotencyKey: commandId,
      ...overrides,
    };
    this.pending.set(envelope.commandId, envelope);
    return envelope;
  }

  async channelUpgradeNonce() {
    return { upgradeNonce: `upgrade-${this.epoch + 1}`, expiresAt: NOW + 60_000 };
  }

  async channelUpgrade() {
    this.epoch += 1;
    this.sessionOpen = true;
    return { epoch: this.epoch, deviceId: DEVICE_ID };
  }

  async channelPoll(_waitMs: number) {
    this.pollCalls += 1;
    if (this.pollGate) await this.pollGate;
    if (this.revoked) {
      throw new DeviceApiError(401, "UNAUTHENTICATED", "Authentication required");
    }
    // A real long-poll is held by the server; model the hold with
    // a macrotask yield so the client's loop can never starve the
    // event loop the way an instantly-answering fake would.
    await new Promise((resolve) => setTimeout(resolve, 1));
    return {
      sessionOpen: this.sessionOpen,
      epoch: this.epoch,
      // Verbatim redelivery: everything unanswered, every time.
      commands: [...this.pending.values()],
    };
  }

  async submitChannelMessage(message: Record<string, unknown>) {
    if (message.kind === "ack") return { recorded: true };
    if (message.kind === "rejection") {
      // Journaled, and closes nothing.
      this.rejectionReports.push(message.report as RejectionReport);
      return { recorded: true };
    }
    if (message.kind === "result") {
      this.resultAttempts += 1;
      if (this.dropNextResult) {
        this.dropNextResult = false;
        throw new Error("response lost in transit");
      }
      const envelope = message.envelope as ResultEnvelope;
      if (this.outcomes.has(envelope.commandId)) return { recorded: true, duplicate: true };
      this.outcomes.set(envelope.commandId, envelope);
      this.pending.delete(envelope.commandId);
      return { recorded: true };
    }
    return { recorded: false, reason: "unknown-kind" };
  }
}

class FakeTabsPort implements TabsPort {
  extracted = 0;
  private readonly tabs = new Map<number, string>();

  addTab(tabId: number, origin: string): void {
    this.tabs.set(tabId, origin);
  }

  async listOpenTabs(): Promise<TabInfo[]> {
    return [...this.tabs.entries()].map(([tabId, origin]) => ({ tabId, origin }));
  }

  async getTab(tabId: number): Promise<TabInfo | null> {
    const origin = this.tabs.get(tabId);
    return origin ? { tabId, origin } : null;
  }

  async sendToTab(tabId: number, message: Record<string, unknown>): Promise<unknown> {
    if (!this.tabs.has(tabId)) throw new Error("tab-unreachable");
    if (message.type === "orba.extractPage") {
      this.extracted += 1;
      return { title: "Shop", text: "hello", fields: [] };
    }
    return { ok: false, error: "unknown-message" };
  }
}

interface Harness {
  server: FakeDeviceServer;
  transport: PollCommandTransport;
  registry: TabRegistry;
  tabs: FakeTabsPort;
  journal: ClientJournal;
  client: ChannelClient;
  unauthorized: { calls: number };
}

function harness(): Harness {
  const server = new FakeDeviceServer();
  const registry = new TabRegistry();
  const tabs = new FakeTabsPort();
  const journal = new ClientJournal(() => NOW);
  const unauthorized = { calls: 0 };
  const transport = new PollCommandTransport({
    poll: (waitMs) => server.channelPoll(waitMs),
    onUnauthorized: async () => {
      unauthorized.calls += 1;
    },
    waitMs: 1,
    initialBackoffMs: 1,
    maxBackoffMs: 4,
    emptyPollPaceMs: 1,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(1, ms))),
  });
  const client = new ChannelClient({
    api: server,
    signResult: sign,
    executor: new TabCommandExecutor(registry, tabs, journal, () => NOW),
    journal,
    transport,
    receiver: new CommandReceiver({ deviceId: DEVICE_ID, now: () => NOW }),
  });
  return { server, transport, registry, tabs, journal, client, unauthorized };
}

async function until(condition: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 500; i += 1) {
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

describe("poll channel end to end (fake slice-5 server)", () => {
  it("happy path: a command issued server-side is delivered by poll, executed once, and closed by its result", async () => {
    const h = harness();
    await h.client.connect();
    h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");

    const env = h.server.issue({ type: "extract_page", tabId: 7 });
    await until(() => h.server.outcomes.has(env.commandId), "result recorded server-side");

    expect(h.tabs.extracted).toBe(1);
    expect(h.server.outcomes.get(env.commandId)).toMatchObject({ status: "ok", seq: env.seq });
    expect(h.server.pending.size).toBe(0);
    expect(h.client.status()).toMatchObject({ state: "connected", epoch: 1 });
    h.client.disconnect();
  });

  it("redelivery: a result lost in transit is answered from the receiver cache — the command never re-executes", async () => {
    const h = harness();
    await h.client.connect();
    h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");

    h.server.dropNextResult = true;
    const env = h.server.issue({ type: "extract_page", tabId: 7 });

    // The first result submission is lost; the server, having no
    // outcome, re-delivers the envelope verbatim; the receiver
    // answers from its cache and the re-sent result closes it.
    await until(() => h.server.outcomes.has(env.commandId), "result recorded after redelivery");
    // At least the lost attempt and the cache-answer resend; rapid
    // redelivery may resubmit the cached result more than once,
    // and the server answers those as duplicates.
    expect(h.server.resultAttempts).toBeGreaterThanOrEqual(2);
    expect(h.server.outcomes.size).toBe(1);
    expect(h.tabs.extracted).toBe(1);
    expect(h.server.pending.size).toBe(0);
    expect(h.journal.forCommand(env.commandId).map((e) => e.event)).toContain("command-duplicate");
    h.client.disconnect();
  });

  it("revocation mid-poll stops the transport, clears state through the unauthorized path, and renders disconnected", async () => {
    const h = harness();
    await h.client.connect();
    h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");

    // Hold the next poll open, revoke while it is in flight, then
    // let it answer: the 401 is terminal.
    const gate = deferred();
    h.server.pollGate = gate.promise;
    await until(() => h.server.pollCalls >= 2, "a poll is in flight");
    h.server.revoked = true;
    gate.release();

    await until(() => h.client.status().state === "disconnected", "client disconnected");
    expect(h.unauthorized.calls).toBe(1);
    expect(h.transport.isOpen).toBe(false);
    const callsAtStop = h.server.pollCalls;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.server.pollCalls).toBe(callsAtStop);

    // Nothing issued after revocation is ever delivered.
    h.server.issue({ type: "extract_page", tabId: 7 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.tabs.extracted).toBe(0);
  });

  it("a replayed (seq-regressed) envelope is reported to the server as a rejection and closed by nothing", async () => {
    const h = harness();
    await h.client.connect();
    h.tabs.addTab(7, ORIGIN);
    h.registry.approve(7, ORIGIN, "session");

    const first = h.server.issue({ type: "extract_page", tabId: 7 }, { seq: 5 });
    await until(() => h.server.outcomes.has(first.commandId), "first result recorded");

    const regressed = h.server.issue({ type: "extract_page", tabId: 7 }, { seq: 3 });
    await until(
      () => h.server.rejectionReports.some((r) => r.commandId === regressed.commandId),
      "rejection report recorded server-side",
    );
    expect(h.server.rejectionReports).toContainEqual({
      reason: "seq-regression",
      commandId: regressed.commandId,
      sessionEpoch: 1,
      seq: 3,
    });
    // The report closed nothing: the server still holds the
    // regressed command open, and it never executed.
    expect(h.server.pending.has(regressed.commandId)).toBe(true);
    expect(h.server.outcomes.has(regressed.commandId)).toBe(false);
    expect(h.tabs.extracted).toBe(1);
    h.client.disconnect();
  });

  it("an unauthorized tab is reported as an unauthorized-tab rejection alongside its denied result", async () => {
    const h = harness();
    await h.client.connect();
    h.tabs.addTab(7, ORIGIN);
    // No grant: the executor refuses on the device.
    const env = h.server.issue({ type: "extract_page", tabId: 7 });

    await until(() => h.server.outcomes.has(env.commandId), "denied result recorded");
    await until(
      () => h.server.rejectionReports.some((r) => r.commandId === env.commandId),
      "unauthorized-tab report recorded",
    );
    expect(h.server.rejectionReports).toContainEqual({
      reason: "unauthorized-tab",
      commandId: env.commandId,
      sessionEpoch: 1,
      seq: env.seq,
    });
    expect(h.server.outcomes.get(env.commandId)).toMatchObject({ status: "denied" });
    expect(h.tabs.extracted).toBe(0);
    h.client.disconnect();
  });
});

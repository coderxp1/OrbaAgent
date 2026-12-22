import { describe, expect, it } from "vitest";
import { DeviceApiError, type ChannelPollBatch } from "./api-client";
import type { TransportHandlers } from "./channel-client";
import { PollCommandTransport } from "./poll-transport";

/**
 * Poll transport tests (slice 6). The poll function is scripted:
 * each call consumes the next step (a batch or an error); once the
 * script is exhausted the poll parks, as a real long-poll would
 * while the server holds the request. Sleep is a recorder that
 * resolves immediately, so backoff assertions read the exact delay
 * sequence the loop chose.
 */

type Step = ChannelPollBatch | Error;

const EMPTY: ChannelPollBatch = { sessionOpen: true, epoch: 1, commands: [] };

function batch(...commands: unknown[]): ChannelPollBatch {
  return { sessionOpen: true, epoch: 1, commands };
}

interface Harness {
  transport: PollCommandTransport;
  delays: number[];
  envelopes: unknown[];
  closes: number;
  pollCalls: number;
  unauthorizedCalls: number;
  handlers: TransportHandlers;
}

function harness(steps: Step[], overrides: Partial<PollTransportDepsForTest> = {}): Harness {
  const delays: number[] = [];
  const envelopes: unknown[] = [];
  const state = { closes: 0, pollCalls: 0, unauthorizedCalls: 0 };
  let cursor = 0;
  const transport = new PollCommandTransport({
    poll: async () => {
      state.pollCalls += 1;
      const step = steps[cursor];
      cursor += 1;
      if (step === undefined) return new Promise<ChannelPollBatch>(() => {});
      if (step instanceof Error) throw step;
      return step;
    },
    onUnauthorized: async () => {
      state.unauthorizedCalls += 1;
    },
    waitMs: 5,
    initialBackoffMs: overrides.initialBackoffMs ?? 100,
    maxBackoffMs: overrides.maxBackoffMs ?? 1_000,
    emptyPollPaceMs: overrides.emptyPollPaceMs ?? 0,
    sleep: async (ms) => {
      delays.push(ms);
    },
  });
  const handlers: TransportHandlers = {
    onEnvelope: (raw) => {
      envelopes.push(raw);
    },
    onClose: () => {
      state.closes += 1;
    },
  };
  return {
    transport,
    delays,
    envelopes,
    get closes() {
      return state.closes;
    },
    get pollCalls() {
      return state.pollCalls;
    },
    get unauthorizedCalls() {
      return state.unauthorizedCalls;
    },
    handlers,
  };
}

interface PollTransportDepsForTest {
  initialBackoffMs: number;
  maxBackoffMs: number;
  emptyPollPaceMs: number;
}

async function until(condition: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`condition not met: ${label}`);
}

const transient = () => new Error("network unreachable");

describe("PollCommandTransport", () => {
  it("delivers each batch's envelopes to the handlers, in order", async () => {
    const h = harness([batch({ id: 1 }), batch({ id: 2 }, { id: 3 })]);
    h.transport.open(h.handlers);
    await until(() => h.envelopes.length === 3, "all envelopes delivered");
    expect(h.envelopes).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(h.transport.isOpen).toBe(true);
    h.transport.close();
    expect(h.closes).toBe(1);
  });

  it("backs off exponentially on transient errors, caps, and resets after a success", async () => {
    const h = harness(
      [transient(), transient(), transient(), transient(), EMPTY, transient()],
      { initialBackoffMs: 100, maxBackoffMs: 250 },
    );
    h.transport.open(h.handlers);
    await until(() => h.delays.length === 5, "five backoff sleeps");
    // 100 → 200 → 250 (capped) → 250, success resets → 100 again.
    expect(h.delays).toEqual([100, 200, 250, 250, 100]);
    expect(h.unauthorizedCalls).toBe(0);
    expect(h.closes).toBe(0);
    h.transport.close();
  });

  it("sleeps the empty-poll pace after a successful poll that delivered nothing", async () => {
    const h = harness([EMPTY, batch({ id: 1 })], { emptyPollPaceMs: 40 });
    h.transport.open(h.handlers);
    await until(() => h.envelopes.length === 1, "second batch delivered");
    // Exactly one pace sleep: after the empty batch. The non-empty
    // batch loops immediately.
    expect(h.delays).toEqual([40]);
    h.transport.close();
  });

  it("a non-401 device error is transient: backoff, no unauthorized handling", async () => {
    const h = harness([new DeviceApiError(403, "FORBIDDEN", "nope"), batch({ id: 9 })]);
    h.transport.open(h.handlers);
    await until(() => h.envelopes.length === 1, "delivery after the 403");
    expect(h.delays).toEqual([100]);
    expect(h.unauthorizedCalls).toBe(0);
    expect(h.closes).toBe(0);
    h.transport.close();
  });

  it("close stops the loop: no further polls, close reported exactly once", async () => {
    const h = harness([EMPTY, EMPTY, EMPTY, EMPTY]);
    h.transport.open(h.handlers);
    await until(() => h.pollCalls >= 2, "loop is polling");
    h.transport.close();
    expect(h.closes).toBe(1);
    expect(h.transport.isOpen).toBe(false);
    const callsAtClose = h.pollCalls;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.pollCalls).toBe(callsAtClose);
    // A second close is a no-op.
    h.transport.close();
    expect(h.closes).toBe(1);
  });

  it("a 401 stops polling at once, runs the unauthorized handler, then reports the close", async () => {
    const h = harness([
      batch({ id: 1 }),
      new DeviceApiError(401, "UNAUTHENTICATED", "Authentication required"),
      batch({ id: 2 }),
    ]);
    h.transport.open(h.handlers);
    await until(() => h.closes === 1, "close reported after the 401");
    expect(h.envelopes).toEqual([{ id: 1 }]);
    expect(h.unauthorizedCalls).toBe(1);
    expect(h.transport.isOpen).toBe(false);
    const callsAtStop = h.pollCalls;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.pollCalls).toBe(callsAtStop);
    expect(h.envelopes).toEqual([{ id: 1 }]);
  });
});

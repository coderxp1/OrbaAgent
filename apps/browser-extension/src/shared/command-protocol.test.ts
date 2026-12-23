import { describe, expect, it } from "vitest";
import {
  type CommandEnvelope,
  CommandReceiver,
  buildResultEnvelope,
  resultSigningPayload,
} from "./command-protocol";

const DEVICE = "device-1";
const T0 = 1_700_000_000_000;

let nonceCounter = 0;
function envelope(overrides: Partial<CommandEnvelope> = {}): CommandEnvelope {
  nonceCounter += 1;
  return {
    v: 1,
    kind: "command",
    commandId: `cmd-${nonceCounter}`,
    deviceId: DEVICE,
    sessionEpoch: 1,
    seq: nonceCounter,
    nonce: `nonce-${nonceCounter}`,
    issuedAt: T0,
    expiresAt: T0 + 30_000,
    action: { type: "navigate", tabId: 7, args: { url: "https://example.com" } },
    idempotencyKey: `cmd-${nonceCounter}`,
    ...overrides,
  };
}

function receiver(now: () => number = () => T0): CommandReceiver {
  const r = new CommandReceiver({ deviceId: DEVICE, now });
  r.beginEpoch(1);
  return r;
}

describe("CommandReceiver replay protection", () => {
  it("accepts a well-formed envelope in a live epoch", () => {
    const r = receiver();
    const env = envelope({ seq: 1 });
    expect(r.receive(env)).toEqual({ status: "accepted", envelope: env });
    expect(r.lastAcceptedSeq).toBe(1);
  });

  it("rejects malformed input without touching state", () => {
    const r = receiver();
    expect(r.receive(null)).toEqual({ status: "rejected", reason: "malformed" });
    expect(r.receive({ ...envelope(), v: 2 })).toEqual({
      status: "rejected",
      reason: "malformed",
    });
    expect(r.receive({ ...envelope(), seq: 0 })).toEqual({
      status: "rejected",
      reason: "malformed",
    });
    expect(r.lastAcceptedSeq).toBe(0);
  });

  it("rejects envelopes addressed to another device", () => {
    const r = receiver();
    expect(r.receive(envelope({ deviceId: "device-2", seq: 1 }))).toEqual({
      status: "rejected",
      reason: "wrong-device",
    });
  });

  it("rejects a stale epoch, and any envelope before beginEpoch", () => {
    const cold = new CommandReceiver({ deviceId: DEVICE, now: () => T0 });
    expect(cold.receive(envelope({ seq: 1 }))).toEqual({
      status: "rejected",
      reason: "stale-epoch",
    });
    const r = receiver();
    expect(r.receive(envelope({ sessionEpoch: 99, seq: 1 }))).toEqual({
      status: "rejected",
      reason: "stale-epoch",
    });
  });

  it("rejects an expired envelope and does not consume its seq or nonce", () => {
    let now = T0;
    const r = receiver(() => now);
    const stale = envelope({ seq: 1, issuedAt: T0 - 60_000, expiresAt: T0 - 30_000 });
    expect(r.receive(stale)).toEqual({ status: "rejected", reason: "expired" });
    // Same seq and nonce remain usable by a fresh, valid envelope.
    now = T0;
    const fresh = envelope({ seq: 1, nonce: stale.nonce, commandId: "cmd-fresh" });
    expect(r.receive(fresh).status).toBe("accepted");
  });

  it("rejects envelopes issued too far in the future (clock-skew bound)", () => {
    const r = receiver();
    const future = envelope({ seq: 1, issuedAt: T0 + 120_000, expiresAt: T0 + 150_000 });
    expect(r.receive(future)).toEqual({ status: "rejected", reason: "not-yet-valid" });
    const withinSkew = envelope({
      seq: 1,
      issuedAt: T0 + 10_000,
      expiresAt: T0 + 40_000,
    });
    expect(r.receive(withinSkew).status).toBe("accepted");
  });

  it("rejects a replayed nonce under a different commandId", () => {
    const r = receiver();
    const first = envelope({ seq: 1 });
    expect(r.receive(first).status).toBe("accepted");
    const replay = envelope({ seq: 2, nonce: first.nonce, commandId: "cmd-other" });
    expect(r.receive(replay)).toEqual({ status: "rejected", reason: "nonce-replay" });
  });

  it("rejects sequence regression but tolerates gaps", () => {
    const r = receiver();
    expect(r.receive(envelope({ seq: 5 })).status).toBe("accepted");
    expect(r.receive(envelope({ seq: 3 }))).toEqual({
      status: "rejected",
      reason: "seq-regression",
    });
    expect(r.receive(envelope({ seq: 5, commandId: "cmd-new" }))).toEqual({
      status: "rejected",
      reason: "seq-regression",
    });
    expect(r.receive(envelope({ seq: 9 })).status).toBe("accepted");
  });

  it("returns the cached outcome for an exact duplicate instead of re-executing", () => {
    const r = receiver();
    const env = envelope({ seq: 1 });
    expect(r.receive(env).status).toBe("accepted");
    r.complete(env, {
      status: "ok",
      result: { url: "https://example.com" },
      completedAt: T0 + 500,
    });

    const again = r.receive({ ...env });
    expect(again.status).toBe("duplicate");
    if (again.status === "duplicate") {
      expect(again.cached).toEqual({
        status: "ok",
        result: { url: "https://example.com" },
        completedAt: T0 + 500,
      });
    }
    expect(r.outcomeFor(env.commandId)?.status).toBe("ok");
  });

  it("reports in-flight for a duplicate that has not completed yet", () => {
    const r = receiver();
    const env = envelope({ seq: 1 });
    expect(r.receive(env).status).toBe("accepted");
    expect(r.receive({ ...env }).status).toBe("in-flight");
  });

  it("rejects a commandId re-issued with a different nonce", () => {
    const r = receiver();
    const env = envelope({ seq: 1 });
    expect(r.receive(env).status).toBe("accepted");
    r.complete(env, { status: "ok", completedAt: T0 + 100 });
    expect(r.receive({ ...env, seq: 2, nonce: "nonce-different" })).toEqual({
      status: "rejected",
      reason: "nonce-conflict",
    });
  });

  it("survives reconnect: new epoch resets seq/nonces, duplicate cache persists", () => {
    const r = receiver();
    const env = envelope({ seq: 4 });
    expect(r.receive(env).status).toBe("accepted");
    r.complete(env, { status: "ok", completedAt: T0 + 100 });

    r.beginEpoch(2);
    // Old-epoch traffic is dead wholesale.
    expect(r.receive(envelope({ sessionEpoch: 1, seq: 5 }))).toEqual({
      status: "rejected",
      reason: "stale-epoch",
    });
    // Sequence restarts in the new epoch.
    expect(r.receive(envelope({ sessionEpoch: 2, seq: 1 })).status).toBe("accepted");
    // The server re-issues the pre-disconnect command under the new epoch
    // with the same commandId and nonce: the cached outcome is returned.
    const reissued = { ...env, sessionEpoch: 2, seq: 2 };
    const outcome = r.receive(reissued);
    expect(outcome.status).toBe("duplicate");
  });

  it("validates abort envelopes through the same path", () => {
    const r = receiver();
    const abort = envelope({ seq: 1, kind: "abort", action: { type: "abort" } });
    expect(r.receive(abort).status).toBe("accepted");
  });
});

describe("result envelopes", () => {
  it("echoes routing fields and produces a stable signing payload", () => {
    const env = envelope({ seq: 3 });
    const result = buildResultEnvelope(env, { status: "ok", completedAt: T0 + 250 });
    expect(result).toMatchObject({
      kind: "result",
      commandId: env.commandId,
      deviceId: DEVICE,
      sessionEpoch: 1,
      seq: 3,
      status: "ok",
      completedAt: T0 + 250,
    });
    const payload = resultSigningPayload(result);
    expect(payload).toBe(resultSigningPayload({ ...result }));
    expect(JSON.parse(payload).result).toBeNull();
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ChannelResultEnvelope,
  DeviceChannelTracker,
  resultSigningPayload,
} from "./device-channel";
import { type DeviceKeyPair, generateDeviceKeyPair, signDevicePop } from "./device-pop";
import { type DeviceStore, sqliteDeviceStore } from "./device-store";
import { DEVICE_SCOPES } from "./device-token";

/**
 * T14 — the §4.2 rejection classes are enforced and journaled
 * SERVER-side for acknowledgements and results; the client-side state
 * machine's tests do not substitute for this half.
 */

let dir: string;
let dbFile: string;
let store: DeviceStore;
let tracker: DeviceChannelTracker;
let now: number;

const DEVICE_A = "123e4567-e89b-12d3-a456-426614174000";
const DEVICE_B = "123e4567-e89b-12d3-a456-426614174999";
let keysA: DeviceKeyPair;
let keysB: DeviceKeyPair;

function activate(deviceId: string, userId: string, publicKey: string) {
  store.createPendingDevice({
    deviceId,
    tenantId: userId,
    userId,
    publicKey,
    scopes: [...DEVICE_SCOPES],
    now,
  });
  store.activateDevice(deviceId, now);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-channel-"));
  dbFile = join(dir, "worker-state.db");
  now = Date.parse("2026-12-11T12:00:00Z");
  store = sqliteDeviceStore({ dbFile, environment: "staging" });
  tracker = new DeviceChannelTracker({ store, now: () => now });
  keysA = generateDeviceKeyPair();
  keysB = generateDeviceKeyPair();
  activate(DEVICE_A, "user-a", keysA.publicKeyBase64url);
  activate(DEVICE_B, "user-b", keysB.publicKeyBase64url);
  tracker.adoptEpoch(DEVICE_A, 1);
  tracker.adoptEpoch(DEVICE_B, 1);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function issue(deviceId = DEVICE_A, ttlMs?: number) {
  return tracker.issueCommand(deviceId, {
    action: { type: "navigate", args: { url: "https://example.test" } },
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  });
}

function resultFor(
  envelope: ReturnType<typeof issue>,
  overrides: Partial<ChannelResultEnvelope> = {},
): ChannelResultEnvelope {
  return {
    v: 1,
    kind: "result",
    commandId: envelope.commandId,
    deviceId: envelope.deviceId,
    sessionEpoch: envelope.sessionEpoch,
    seq: envelope.seq,
    status: "ok",
    result: { title: "done" },
    completedAt: now + 1_000,
    ...overrides,
  };
}

function signedResult(
  envelope: ReturnType<typeof issue>,
  keys: DeviceKeyPair,
  overrides: Partial<ChannelResultEnvelope> = {},
) {
  const result = resultFor(envelope, overrides);
  return { result, signature: signDevicePop(keys.privateKey, resultSigningPayload(result)) };
}

describe("server-side channel validation (T14)", () => {
  it("accepts a well-formed ack and a signed result, journaling both", () => {
    const cmd = issue();
    expect(
      tracker.submitAck(DEVICE_A, {
        commandId: cmd.commandId,
        sessionEpoch: 1,
        seq: cmd.seq,
        nonce: cmd.nonce,
      }),
    ).toEqual({ accepted: true, duplicate: false });
    const { result, signature } = signedResult(cmd, keysA);
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: true,
      duplicate: false,
    });
    const audit = store.listAudit({ deviceId: DEVICE_A });
    const resultEntry = audit.find((e) => e.action === "channel.result");
    expect(resultEntry?.resultSignatureOutcome).toBe("verified");
    expect(resultEntry?.location).toBe("browser");
    expect(resultEntry?.commandId).toBe(cmd.commandId);
    expect(audit.some((e) => e.action === "channel.ack")).toBe(true);
  });

  it("rejects a result whose epoch matches neither the current epoch nor its command's issuing epoch", () => {
    tracker.adoptEpoch(DEVICE_A, 2);
    const cmd = issue(); // issued in epoch 2
    tracker.adoptEpoch(DEVICE_A, 3);
    // The envelope claims epoch 1 — an epoch this command was never
    // issued in. That is not a late outcome; it is stale traffic.
    const { result, signature } = signedResult(cmd, keysA, { sessionEpoch: 1 });
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: false,
      reason: "stale-epoch",
    });
    const audit = store.listAudit({ deviceId: DEVICE_A });
    expect(audit.some((e) => e.outcome === "protocol-error" && e.detail === "stale-epoch")).toBe(
      true,
    );
  });

  it("rejects seq regression across results", () => {
    const first = issue();
    const second = issue();
    const r2 = signedResult(second, keysA);
    expect(tracker.submitResult(DEVICE_A, r2.result, r2.signature).accepted).toBe(true);
    const r1 = signedResult(first, keysA);
    expect(tracker.submitResult(DEVICE_A, r1.result, r1.signature)).toEqual({
      accepted: false,
      reason: "seq-regression",
    });
    expect(store.signalCount(DEVICE_A, "seq-regression")).toBe(1);
  });

  it("rejects an ack whose nonce belongs to another command (nonce-replay)", () => {
    const first = issue();
    const second = issue();
    expect(
      tracker.submitAck(DEVICE_A, {
        commandId: second.commandId,
        sessionEpoch: 1,
        seq: second.seq,
        nonce: first.nonce,
      }),
    ).toEqual({ accepted: false, reason: "nonce-replay" });
    expect(store.signalCount(DEVICE_A, "nonce-replay")).toBe(1);
  });

  it("rejects an ack with a foreign nonce for a known command (nonce-conflict)", () => {
    const cmd = issue();
    expect(
      tracker.submitAck(DEVICE_A, {
        commandId: cmd.commandId,
        sessionEpoch: 1,
        seq: cmd.seq,
        nonce: "AAAAAAAAAAAAAAAAAAAAAA",
      }),
    ).toEqual({ accepted: false, reason: "nonce-conflict" });
    expect(store.signalCount(DEVICE_A, "nonce-conflict")).toBe(1);
  });

  it("rejects a result completed after the command's expiry window", () => {
    const cmd = issue(DEVICE_A, 5_000);
    const { result, signature } = signedResult(cmd, keysA, {
      completedAt: cmd.issuedAt + 10_000,
    });
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: false,
      reason: "expired",
    });
  });

  it("rejects a result with an invalid signature as a protocol error, never an outcome", () => {
    const cmd = issue();
    const { result } = signedResult(cmd, keysA);
    const outcome = tracker.submitResult(
      DEVICE_A,
      result,
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    );
    expect(outcome).toEqual({ accepted: false, reason: "bad-signature" });
    const audit = store.listAudit({ deviceId: DEVICE_A });
    const entry = audit.find((e) => e.detail === "bad-signature");
    expect(entry?.outcome).toBe("protocol-error");
    expect(entry?.resultSignatureOutcome).toBe("invalid");
    expect(audit.some((e) => e.action === "channel.result")).toBe(false);
    expect(store.signalCount(DEVICE_A, "bad-signature")).toBe(1);
  });

  it("a re-sent result is a duplicate answered from the journal, in its own epoch and across epochs", () => {
    const cmd = issue();
    const { result, signature } = signedResult(cmd, keysA);
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: true,
      duplicate: false,
    });
    // Same-epoch re-send:
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: true,
      duplicate: true,
    });
    // The device re-sends its cached result after a reconnect, during
    // reconciliation; the envelope still names epoch 1. The outcome
    // is already on record, so the journal answers it — the command
    // is not re-opened and the execution is not counted twice.
    tracker.adoptEpoch(DEVICE_A, 2);
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: true,
      duplicate: true,
    });
    const results = store
      .listAudit({ deviceId: DEVICE_A })
      .filter((e) => e.action === "channel.result");
    expect(results).toHaveLength(1);
  });

  it("T8: a result signed by account B's key for account A's device is not an outcome", () => {
    const cmd = issue(DEVICE_A);
    const { result, signature } = signedResult(cmd, keysB);
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: false,
      reason: "bad-signature",
    });
    // And an envelope naming B's device submitted on A's channel dies too.
    const foreign = resultFor({ ...cmd, deviceId: DEVICE_B });
    expect(tracker.submitResult(DEVICE_A, foreign, signature)).toEqual({
      accepted: false,
      reason: "unknown-device",
    });
  });

  it("R5.3: repeated bad signatures auto-revoke the device at the threshold", () => {
    for (let i = 0; i < 5; i++) {
      const cmd = issue();
      const { result } = signedResult(cmd, keysA);
      tracker.submitResult(
        DEVICE_A,
        result,
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      );
    }
    expect(store.getDevice(DEVICE_A)?.state).toBe("revoked");
  });
});

describe("abort closure", () => {
  function issueAbort(targetId: string) {
    return tracker.issueCommand(DEVICE_A, {
      kind: "abort",
      action: { type: "abort", args: { commandId: targetId } },
    });
  }

  function resultEntry(commandId: string) {
    return store
      .listAudit({ deviceId: DEVICE_A })
      .find((e) => e.action === "channel.result" && e.commandId === commandId);
  }

  it("the abort's accepted result closes its target as aborted; the target's own result is then a duplicate, never a signal", async () => {
    const target = issue();
    const abort = issueAbort(target.commandId);
    const abortResult = signedResult(abort, keysA);
    expect(tracker.submitResult(DEVICE_A, abortResult.result, abortResult.signature)).toEqual({
      accepted: true,
      duplicate: false,
    });
    // The target closed at the abort's record, exactly once.
    const closure = resultEntry(target.commandId);
    expect(closure?.outcome).toBe("aborted");
    expect(closure?.detail).toBe("closed-by-abort");
    // The target's own aborted result arrives afterwards (its seq
    // is below the abort's): answered from the journal as a
    // duplicate — no rejection, no compromise signal, no second
    // outcome entry.
    const own = signedResult(target, keysA, { status: "aborted" });
    expect(tracker.submitResult(DEVICE_A, own.result, own.signature)).toEqual({
      accepted: true,
      duplicate: true,
    });
    expect(store.signalCount(DEVICE_A, "seq-regression")).toBe(0);
    expect(
      store
        .listAudit({ deviceId: DEVICE_A })
        .filter((e) => e.action === "channel.result" && e.commandId === target.commandId),
    ).toHaveLength(1);
    expect(
      store
        .listAudit({ deviceId: DEVICE_A })
        .some((e) => e.action === "channel.message.rejected" && e.commandId === target.commandId),
    ).toBe(false);
    // A closed command is never re-delivered, and the device that
    // used the designed stop feature stays active.
    const poll = await tracker.pollCommands(DEVICE_A, { timeoutMs: 0 });
    expect(poll.envelopes).toEqual([]);
    expect(store.getDevice(DEVICE_A)?.state).toBe("active");
  });

  it("the target's own aborted result closes it when it arrives after the abort was issued but overtaken in seq", () => {
    const target = issue();
    const other = issue();
    const abort = issueAbort(target.commandId);
    // Another command's result lands first, passing the target's
    // seq in the session high-water mark; the abort's own result
    // has not been recorded yet.
    const otherResult = signedResult(other, keysA);
    expect(tracker.submitResult(DEVICE_A, otherResult.result, otherResult.signature).accepted).toBe(
      true,
    );
    // The target's aborted result is its legitimate terminal
    // outcome: accepted as the closer, not a seq regression.
    const own = signedResult(target, keysA, { status: "aborted" });
    expect(tracker.submitResult(DEVICE_A, own.result, own.signature)).toEqual({
      accepted: true,
      duplicate: false,
    });
    const entry = resultEntry(target.commandId);
    expect(entry?.outcome).toBe("aborted");
    expect(entry?.detail).toBe("abort-outcome");
    expect(store.signalCount(DEVICE_A, "seq-regression")).toBe(0);
    // The abort's own result still records normally afterwards and
    // does not double-close the target.
    const abortResult = signedResult(abort, keysA);
    expect(tracker.submitResult(DEVICE_A, abortResult.result, abortResult.signature)).toEqual({
      accepted: true,
      duplicate: false,
    });
    expect(
      store
        .listAudit({ deviceId: DEVICE_A })
        .filter((e) => e.action === "channel.result" && e.commandId === target.commandId),
    ).toHaveLength(1);
  });

  it("an abort result that is not ok does not close its target; the target's genuine outcome still records", () => {
    const target = issue();
    const abort = issueAbort(target.commandId);
    const abortResult = signedResult(abort, keysA, { status: "error" });
    expect(tracker.submitResult(DEVICE_A, abortResult.result, abortResult.signature).accepted).toBe(
      true,
    );
    expect(resultEntry(target.commandId)).toBeUndefined();
    // The abort was not applied, the work ran to completion, and
    // its authentic result (echoing its own seq, abort-marked) is
    // the outcome of record.
    const own = signedResult(target, keysA, { status: "ok" });
    expect(tracker.submitResult(DEVICE_A, own.result, own.signature)).toEqual({
      accepted: true,
      duplicate: false,
    });
    expect(resultEntry(target.commandId)?.outcome).toBe("ok");
  });

  it("seq-regression reports naming an abort-closed command do not count; reports naming an open command still do", () => {
    const target = issue();
    const abort = issueAbort(target.commandId);
    const abortResult = signedResult(abort, keysA);
    tracker.submitResult(DEVICE_A, abortResult.result, abortResult.signature);
    tracker.submitRejectionReport(DEVICE_A, {
      reason: "seq-regression",
      commandId: target.commandId,
      sessionEpoch: 1,
      seq: target.seq,
    });
    expect(store.signalCount(DEVICE_A, "seq-regression")).toBe(0);
    const open = issue();
    tracker.submitRejectionReport(DEVICE_A, {
      reason: "seq-regression",
      commandId: open.commandId,
      sessionEpoch: 1,
      seq: open.seq,
    });
    expect(store.signalCount(DEVICE_A, "seq-regression")).toBe(1);
  });
});

describe("command delivery via long-poll (slice 5)", () => {
  it("delivers pending envelopes in epoch/seq order and marks nothing executed", async () => {
    const first = issue();
    const second = issue();
    const third = issue();
    const poll = await tracker.pollCommands(DEVICE_A, { timeoutMs: 0 });
    expect(poll.sessionOpen).toBe(true);
    expect(poll.deviceActive).toBe(true);
    expect(poll.envelopes.map((e) => e.commandId)).toEqual([
      first.commandId,
      second.commandId,
      third.commandId,
    ]);
    expect(poll.envelopes.map((e) => e.seq)).toEqual([1, 2, 3]);
    // Delivery is not execution: the first signed result is still
    // the outcome of record, not a duplicate.
    const { result, signature } = signedResult(first, keysA);
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: true,
      duplicate: false,
    });
    // First delivery of each command is journaled (R6).
    const deliveries = store
      .listAudit({ deviceId: DEVICE_A })
      .filter((e) => e.action === "channel.deliver");
    expect(deliveries.map((e) => e.commandId)).toEqual([
      first.commandId,
      second.commandId,
      third.commandId,
    ]);
    expect(deliveries[0].location).toBe("browser");
  });

  it("re-delivers an unanswered envelope verbatim; an ack alone does not close it either", async () => {
    const cmd = issue();
    const first = await tracker.pollCommands(DEVICE_A, { timeoutMs: 0 });
    expect(first.envelopes).toHaveLength(1);
    // Envelope-only redelivery: the client's receiver dedupes, so
    // the same envelope (same nonce, same seq) is handed over again.
    const second = await tracker.pollCommands(DEVICE_A, { timeoutMs: 0 });
    expect(second.envelopes).toEqual(first.envelopes);
    expect(
      tracker.submitAck(DEVICE_A, {
        commandId: cmd.commandId,
        sessionEpoch: 1,
        seq: cmd.seq,
        nonce: cmd.nonce,
      }),
    ).toEqual({ accepted: true, duplicate: false });
    const third = await tracker.pollCommands(DEVICE_A, { timeoutMs: 0 });
    expect(third.envelopes.map((e) => e.commandId)).toEqual([cmd.commandId]);
    // Only the signed result closes it.
    const { result, signature } = signedResult(cmd, keysA);
    expect(tracker.submitResult(DEVICE_A, result, signature).accepted).toBe(true);
    const fourth = await tracker.pollCommands(DEVICE_A, { timeoutMs: 0 });
    expect(fourth.envelopes).toEqual([]);
  });

  it("does not deliver commands whose execution window has closed", async () => {
    issue(DEVICE_A, 5_000);
    now += 10_000; // past the envelope's expiresAt
    const poll = await tracker.pollCommands(DEVICE_A, { timeoutMs: 60 });
    expect(poll.envelopes).toEqual([]);
    expect(poll.sessionOpen).toBe(true);
  });

  it("reports sessionOpen false when no channel session is open", async () => {
    const fresh = new DeviceChannelTracker({ store, now: () => now });
    const poll = await fresh.pollCommands(DEVICE_A, { timeoutMs: 0 });
    expect(poll).toEqual({ sessionOpen: false, deviceActive: true, envelopes: [] });
  });

  it("waits for a command issued after the poll started", async () => {
    const started = Date.now();
    const pending = tracker.pollCommands(DEVICE_A, { timeoutMs: 5_000 });
    setTimeout(() => issue(), 50);
    const poll = await pending;
    expect(poll.envelopes).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("returns empty when the wait elapses with nothing pending", async () => {
    const started = Date.now();
    const poll = await tracker.pollCommands(DEVICE_A, { timeoutMs: 80 });
    expect(poll.envelopes).toEqual([]);
    expect(poll.sessionOpen).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(60);
  });

  it("a revoked device's in-flight poll ends promptly, not at the deadline", async () => {
    const started = Date.now();
    const pending = tracker.pollCommands(DEVICE_A, { timeoutMs: 5_000 });
    setTimeout(() => {
      store.revokeDevice(DEVICE_A, { actor: "user-settings", reason: "test", now });
      tracker.closeSession(DEVICE_A);
    }, 50);
    const poll = await pending;
    expect(poll.deviceActive).toBe(false);
    expect(poll.envelopes).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("a store-level revocation without a session close is caught while waiting", async () => {
    const started = Date.now();
    const pending = tracker.pollCommands(DEVICE_A, { timeoutMs: 5_000 });
    setTimeout(() => {
      store.revokeDevice(DEVICE_A, { actor: "admin", reason: "test", now });
    }, 50);
    const poll = await pending;
    expect(poll.deviceActive).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("client protocol-error reports (slice 5)", () => {
  it("journals a report with location browser and never closes the named command", () => {
    const cmd = issue();
    expect(
      tracker.submitRejectionReport(DEVICE_A, {
        reason: "unauthorized-tab",
        commandId: cmd.commandId,
        sessionEpoch: 1,
        seq: cmd.seq,
      }),
    ).toEqual({ accepted: true, duplicate: false });
    const audit = store.listAudit({ deviceId: DEVICE_A });
    const entry = audit.find((e) => e.action === "channel.rejection.report");
    expect(entry?.outcome).toBe("protocol-error");
    expect(entry?.detail).toBe("unauthorized-tab");
    expect(entry?.location).toBe("browser");
    expect(entry?.commandId).toBe(cmd.commandId);
    // The command is still open: a genuine signed result is its
    // first outcome, not a duplicate.
    const { result, signature } = signedResult(cmd, keysA);
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: true,
      duplicate: false,
    });
  });

  it("replay-class reports feed the compromise-signal counters (R5.3)", () => {
    tracker.submitRejectionReport(DEVICE_A, { reason: "nonce-replay", commandId: "cmd-x" });
    tracker.submitRejectionReport(DEVICE_A, { reason: "seq-regression" });
    expect(store.signalCount(DEVICE_A, "nonce-replay")).toBe(1);
    expect(store.signalCount(DEVICE_A, "seq-regression")).toBe(1);
    // A non-signal class does not count.
    tracker.submitRejectionReport(DEVICE_A, { reason: "expired" });
    expect(store.signalCount(DEVICE_A, "expired")).toBe(0);
  });

  it("journals a report about traffic the server no longer tracks", () => {
    expect(
      tracker.submitRejectionReport(DEVICE_A, { reason: "stale-epoch", sessionEpoch: 7 }),
    ).toEqual({ accepted: true, duplicate: false });
    const entry = store
      .listAudit({ deviceId: DEVICE_A })
      .find((e) => e.action === "channel.rejection.report");
    expect(entry?.sessionEpoch).toBe(7);
    expect(entry?.commandId).toBeNull();
  });

  it("rejects a malformed report", () => {
    expect(tracker.submitRejectionReport(DEVICE_A, { reason: "bogus" })).toEqual({
      accepted: false,
      reason: "malformed",
    });
    expect(tracker.submitRejectionReport(DEVICE_A, { commandId: "x" })).toEqual({
      accepted: false,
      reason: "malformed",
    });
    expect(
      store.listAudit({ deviceId: DEVICE_A }).some((e) => e.action === "channel.rejection.report"),
    ).toBe(false);
  });
});

describe("cross-epoch late outcomes (slice 5)", () => {
  it("accepts a signed result for a prior-epoch command once, journaled as a late outcome", () => {
    const cmd = issue(); // epoch 1
    tracker.adoptEpoch(DEVICE_A, 2); // reconnect before the result arrives
    const { result, signature } = signedResult(cmd, keysA);
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: true,
      duplicate: false,
      late: true,
    });
    const entry = store
      .listAudit({ deviceId: DEVICE_A })
      .find((e) => e.action === "channel.result");
    expect(entry?.detail).toBe("late-outcome");
    expect(entry?.sessionEpoch).toBe(1);
    expect(entry?.outcome).toBe("ok");
    expect(entry?.resultSignatureOutcome).toBe("verified");
    expect(entry?.location).toBe("browser");
  });

  it("a duplicate late result is answered from the journal", () => {
    const cmd = issue();
    tracker.adoptEpoch(DEVICE_A, 2);
    const { result, signature } = signedResult(cmd, keysA);
    expect(tracker.submitResult(DEVICE_A, result, signature).accepted).toBe(true);
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: true,
      duplicate: true,
    });
    const results = store
      .listAudit({ deviceId: DEVICE_A })
      .filter((e) => e.action === "channel.result");
    expect(results).toHaveLength(1);
  });

  it("a late outcome is not counted as current-epoch execution", async () => {
    const old = issue(); // epoch 1, seq 1
    tracker.adoptEpoch(DEVICE_A, 2);
    const late = signedResult(old, keysA);
    expect(tracker.submitResult(DEVICE_A, late.result, late.signature).accepted).toBe(true);
    // The new epoch's seq space is untouched: its first command is
    // seq 1 and its result is no seq regression.
    const current = issue();
    expect(current.seq).toBe(1);
    expect(current.sessionEpoch).toBe(2);
    const r = signedResult(current, keysA);
    expect(tracker.submitResult(DEVICE_A, r.result, r.signature)).toEqual({
      accepted: true,
      duplicate: false,
    });
    // And the late command is never re-issued or re-delivered: the
    // only pending envelope is the current epoch's open command.
    const other = issue();
    const poll = await tracker.pollCommands(DEVICE_A, { timeoutMs: 0 });
    expect(poll.envelopes.map((e) => e.commandId)).toEqual([other.commandId]);
  });

  it("a late result with an invalid signature is a protocol error and the command stays open", () => {
    const cmd = issue();
    tracker.adoptEpoch(DEVICE_A, 2);
    const { result, signature } = signedResult(cmd, keysA);
    expect(
      tracker.submitResult(
        DEVICE_A,
        result,
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      ),
    ).toEqual({
      accepted: false,
      reason: "bad-signature",
    });
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: true,
      duplicate: false,
      late: true,
    });
  });

  it("a late result claiming completion after the command's expiry is refused as expired", () => {
    const cmd = issue(DEVICE_A, 5_000);
    tracker.adoptEpoch(DEVICE_A, 2);
    const { result, signature } = signedResult(cmd, keysA, {
      completedAt: cmd.issuedAt + 10_000,
    });
    expect(tracker.submitResult(DEVICE_A, result, signature)).toEqual({
      accepted: false,
      reason: "expired",
    });
  });
});

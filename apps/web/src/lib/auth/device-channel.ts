import { randomBytes, randomUUID } from "node:crypto";
import { verifyDevicePopSignature } from "./device-pop";
import type { DeviceRecord, DeviceStore } from "./device-store";

/**
 * Server side of the device command channel (EXTENSION-DESIGN §4,
 * EXTENSION-AUTH-DECISION R3/R5.3/R6, test T14).
 *
 * The client-side CommandReceiver enforces the §4.2 rejection classes
 * on envelopes it receives; this tracker is the server's half for
 * acknowledgements and results. Acks echo the command envelope's
 * nonce, so nonce replay/conflict are checked here; results echo the
 * command's seq and are signature-verified against the registered
 * device key BEFORE an outcome is journaled — an unverifiable result
 * is journaled as a protocol error, never as an execution outcome
 * (decision §3.2). Every rejection class is journaled, and the
 * replay-class rejections feed the compromise-signal counters that
 * can auto-revoke a device (R5.3).
 *
 * Channel sessions are per-process (a restart closes every channel;
 * the reconnect handshake opens a new epoch and old-epoch traffic is
 * dead by construction). Durable facts — issued commands' outcomes,
 * protocol errors, signals, revocations — go to the device store's
 * journal as they happen.
 *
 * Delivery (slice 5): issued commands are queued per device and
 * delivered by the long-poll route (`pollCommands`). Delivery is
 * bookkeeping only — it never marks a command executed or acked;
 * only a signature-verified result closes a command. An envelope
 * that has been delivered but not yet answered is delivered AGAIN by
 * later polls (envelope-only redelivery): the client's receiver is
 * the dedupe authority, answering a re-delivered envelope from its
 * outcome cache or its in-flight state, so redelivery can never
 * cause a second execution.
 *
 * Reconciliation (slice 5): a signed result for a command issued in
 * a PRIOR epoch is accepted once as a late outcome (journaled with
 * detail "late-outcome") instead of being refused stale-epoch: the
 * execution genuinely happened, and refusing it would leave the
 * command open forever. A late outcome never touches the current
 * epoch's sequence state and is never re-issued. Results whose epoch
 * matches neither the current epoch nor the epoch the named command
 * was issued in remain stale-epoch protocol errors.
 *
 * Abort closure: an abort envelope names its target in
 * `action.args.commandId`, and issuing one marks the target. The
 * target then closes exactly once, by whichever legitimate terminal
 * record arrives first: the abort's own accepted "ok" result closes
 * the target as "aborted" (journaled with detail "closed-by-abort"),
 * or the target's own signature-verified result closes it — that
 * result legitimately arrives out of seq order (the abort's result
 * overtook it), so for an abort-marked command a result echoing the
 * command's own seq is accepted despite the session's result-seq
 * high-water mark. The second arrival is answered from the journal
 * as a duplicate, never as an error. A closed command leaves the
 * pending set and is never re-delivered. Seq-regression rejections
 * that name an abort-marked or already-closed command are journaled
 * but do NOT feed the R5.3 compromise-signal counters: they are the
 * expected residue of a designed stop, not evidence of compromise.
 * Seq regression on any other (open, never-aborted) command counts
 * exactly as before.
 */

export const CHANNEL_PROTOCOL_VERSION = 1;
export const DEFAULT_COMMAND_TTL_MS = 30_000;

export interface ChannelCommandEnvelope {
  v: typeof CHANNEL_PROTOCOL_VERSION;
  kind: "command" | "abort";
  commandId: string;
  deviceId: string;
  sessionEpoch: number;
  seq: number;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  action: { type: string; tabId?: number; args?: Record<string, unknown> };
  idempotencyKey: string;
}

export interface ChannelResultEnvelope {
  v: number;
  kind: "result";
  commandId: string;
  deviceId: string;
  sessionEpoch: number;
  seq: number;
  status: "ok" | "error" | "denied" | "aborted";
  result?: unknown;
  error?: string;
  completedAt: number;
}

export interface ChannelAck {
  commandId: string;
  sessionEpoch: number;
  seq: number;
  nonce: string;
}

/**
 * Canonical payload the device key signs over a result (design §4.3).
 * Byte-identical to the extension client's resultSigningPayload:
 * fixed key order, absent result/error encoded as null.
 */
export function resultSigningPayload(result: ChannelResultEnvelope): string {
  return JSON.stringify({
    v: result.v,
    kind: result.kind,
    commandId: result.commandId,
    deviceId: result.deviceId,
    sessionEpoch: result.sessionEpoch,
    seq: result.seq,
    status: result.status,
    result: result.result ?? null,
    error: result.error ?? null,
    completedAt: result.completedAt,
  });
}

export type ChannelRejectReason =
  | "malformed"
  | "unknown-device"
  | "unknown-command"
  | "stale-epoch"
  | "nonce-conflict"
  | "nonce-replay"
  | "seq-regression"
  | "expired"
  | "bad-signature";

export type SubmitOutcome =
  | { accepted: true; duplicate: boolean; late?: boolean }
  | { accepted: false; reason: ChannelRejectReason };

interface TrackedCommand {
  nonce: string;
  seq: number;
  epoch: number;
  expiresAt: number;
  /** The issued envelope, retained for poll (re)delivery. */
  envelope: ChannelCommandEnvelope;
  outcome?: { status: string };
  acked?: boolean;
  /**
   * The commandId of an abort envelope issued against this command,
   * if any. Set at issuance; an abort-marked command closes by the
   * abort-closure rules in the header instead of the plain seq
   * high-water mark.
   */
  abortedBy?: string;
  /** Delivery bookkeeping only — never an execution signal. */
  deliveries: number;
  lastDeliveredAt?: number;
}

interface DeviceSession {
  epoch: number;
  lastIssuedSeq: number;
  lastResultSeq: number;
  lastAckSeq: number;
  /** nonce -> commandId, current epoch. */
  nonces: Map<string, string>;
  /** commandId -> tracked command; survives epoch changes (duplicate path). */
  commands: Map<string, TrackedCommand>;
}

export interface DeviceChannelDeps {
  store: DeviceStore;
  now?: () => number;
}

/** Rejection classes that count as compromise signals (R5.3). */
const SIGNAL_REASONS: ReadonlySet<ChannelRejectReason> = new Set([
  "nonce-conflict",
  "nonce-replay",
  "seq-regression",
  "bad-signature",
]);

/** Long-poll bounds: the route caps the client's requested wait here. */
export const MAX_POLL_WAIT_MS = 25_000;
export const DEFAULT_POLL_BATCH = 50;
const POLL_TICK_MS = 250;

export class DeviceChannelTracker {
  private readonly store: DeviceStore;
  private readonly now: () => number;
  private readonly sessions = new Map<string, DeviceSession>();
  /** Long-poll waiters per device, woken by issue/epoch/close events. */
  private readonly waiters = new Map<string, Set<() => void>>();

  constructor(deps: DeviceChannelDeps) {
    this.store = deps.store;
    this.now = deps.now ?? (() => Date.now());
  }

  private notify(deviceId: string): void {
    const set = this.waiters.get(deviceId);
    if (!set) return;
    for (const wake of [...set]) wake();
  }

  private waitForNotify(deviceId: string, ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.waiters.get(deviceId);
        if (set) {
          set.delete(finish);
          if (set.size === 0) this.waiters.delete(deviceId);
        }
        resolve();
      };
      const timer = setTimeout(finish, ms);
      const set = this.waiters.get(deviceId) ?? new Set<() => void>();
      set.add(finish);
      this.waiters.set(deviceId, set);
    });
  }

  /**
   * Adopt an epoch opened by the upgrade handshake (the store's
   * confirmUpgradeNonce is the authority that increments it). Seq and
   * nonce state reset; the command/outcome cache survives so a
   * re-issued command hits the duplicate path instead of re-executing.
   */
  adoptEpoch(deviceId: string, epoch: number): void {
    const prior = this.sessions.get(deviceId);
    this.sessions.set(deviceId, {
      epoch,
      lastIssuedSeq: 0,
      lastResultSeq: 0,
      lastAckSeq: 0,
      nonces: new Map(),
      commands: prior?.commands ?? new Map(),
    });
    this.notify(deviceId);
  }

  /** Drop all session state (revocation, channel close). */
  closeSession(deviceId: string): void {
    this.sessions.delete(deviceId);
    this.notify(deviceId);
  }

  currentEpoch(deviceId: string): number | null {
    return this.sessions.get(deviceId)?.epoch ?? null;
  }

  /** Issue a command envelope for an open channel session. */
  issueCommand(
    deviceId: string,
    input: {
      action: ChannelCommandEnvelope["action"];
      kind?: "command" | "abort";
      idempotencyKey?: string;
      ttlMs?: number;
    },
  ): ChannelCommandEnvelope {
    const session = this.sessions.get(deviceId);
    if (!session) throw new Error("No open channel session for this device");
    const now = this.now();
    const commandId = randomUUID();
    const seq = session.lastIssuedSeq + 1;
    session.lastIssuedSeq = seq;
    const nonce = randomBytes(16).toString("base64url");
    const envelope: ChannelCommandEnvelope = {
      v: CHANNEL_PROTOCOL_VERSION,
      kind: input.kind ?? "command",
      commandId,
      deviceId,
      sessionEpoch: session.epoch,
      seq,
      nonce,
      issuedAt: now,
      expiresAt: now + (input.ttlMs ?? DEFAULT_COMMAND_TTL_MS),
      action: input.action,
      idempotencyKey: input.idempotencyKey ?? commandId,
    };
    session.nonces.set(nonce, commandId);
    session.commands.set(commandId, {
      nonce,
      seq,
      epoch: session.epoch,
      expiresAt: envelope.expiresAt,
      envelope,
      deliveries: 0,
    });
    if (envelope.kind === "abort") {
      // Mark the abort's target so its closure follows the
      // abort-closure rules (see the header): the target's own
      // result may legitimately arrive out of seq order, and the
      // abort's accepted result closes it if that result never
      // arrives (or arrives later, as a duplicate).
      const targetId = input.action.args?.commandId;
      if (typeof targetId === "string" && targetId !== commandId) {
        const target = session.commands.get(targetId);
        if (target && !target.outcome) target.abortedBy = commandId;
      }
    }
    const device = this.store.getDevice(deviceId);
    if (device) {
      this.store.recordAudit(
        {
          tenantId: device.tenantId,
          userId: device.userId,
          deviceId,
          clientType: "extension",
          route: "/api/device/channel",
          action: "channel.command.issue",
          commandId,
          idempotencyKey: envelope.idempotencyKey,
          sessionEpoch: session.epoch,
          seq,
          location: "browser",
          outcome: "issued",
        },
        now,
      );
    }
    this.notify(deviceId);
    return envelope;
  }

  /**
   * Pending delivery for one device: current-epoch commands with no
   * recorded outcome whose execution window is still open, in seq
   * order. Pure read — marking delivery is `pollCommands`' job.
   */
  private pendingEnvelopes(session: DeviceSession): ChannelCommandEnvelope[] {
    const now = this.now();
    return [...session.commands.values()]
      .filter(
        (tracked) =>
          tracked.epoch === session.epoch && !tracked.outcome && tracked.expiresAt > now,
      )
      .sort((a, b) => a.seq - b.seq)
      .map((tracked) => tracked.envelope);
  }

  /**
   * Long-poll delivery: wait until at least one command is pending
   * for the device (or the wait elapses), then return the pending
   * batch in epoch/seq order. Delivery increments bookkeeping only;
   * a command stays pending until a signed result closes it, so a
   * later poll re-delivers its envelope (see the header: the client
   * receiver dedupes). The wait wakes early when the session closes
   * or the device leaves `active`, and the registry row is re-read
   * on every wake — a revoked device's poll ends promptly rather
   * than at the deadline (R4.1).
   */
  async pollCommands(
    deviceId: string,
    options: { timeoutMs: number; maxCommands?: number },
  ): Promise<{ sessionOpen: boolean; deviceActive: boolean; envelopes: ChannelCommandEnvelope[] }> {
    const timeoutMs = Math.max(0, Math.min(options.timeoutMs, MAX_POLL_WAIT_MS));
    const maxCommands = options.maxCommands ?? DEFAULT_POLL_BATCH;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const device = this.store.getDevice(deviceId);
      if (!device || device.state !== "active")
        return { sessionOpen: false, deviceActive: false, envelopes: [] };
      const session = this.sessions.get(deviceId);
      if (!session) return { sessionOpen: false, deviceActive: true, envelopes: [] };
      const pending = this.pendingEnvelopes(session);
      if (pending.length > 0) {
        const batch = pending.slice(0, maxCommands);
        const now = this.now();
        for (const envelope of batch) {
          const tracked = session.commands.get(envelope.commandId);
          if (!tracked) continue;
          tracked.deliveries += 1;
          tracked.lastDeliveredAt = now;
          if (tracked.deliveries === 1) {
            this.store.recordAudit(
              {
                tenantId: device.tenantId,
                userId: device.userId,
                deviceId,
                clientType: "extension",
                route: "/api/device/channel/poll",
                action: "channel.deliver",
                commandId: envelope.commandId,
                idempotencyKey: envelope.idempotencyKey,
                sessionEpoch: envelope.sessionEpoch,
                seq: envelope.seq,
                location: "browser",
                outcome: "delivered",
              },
              now,
            );
          }
        }
        return { sessionOpen: true, deviceActive: true, envelopes: batch };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { sessionOpen: true, deviceActive: true, envelopes: [] };
      await this.waitForNotify(deviceId, Math.min(remaining, POLL_TICK_MS));
    }
  }

  /**
   * True when the named command is abort-marked or already closed.
   * Seq-regression traffic about such a command is the expected
   * residue of a designed stop (or of a late ack for finished
   * work), never evidence of compromise: it is journaled for the
   * record but must not feed the R5.3 counters, or a healthy device
   * that uses the stop feature auto-revokes itself. Every other
   * signal class, and seq regression naming an open never-aborted
   * command (or no command at all), counts exactly as before.
   */
  private isAbortSettledCommand(
    deviceId: string,
    commandId: string | null | undefined,
  ): boolean {
    if (!commandId) return false;
    const tracked = this.sessions.get(deviceId)?.commands.get(commandId);
    return Boolean(tracked && (tracked.outcome || tracked.abortedBy));
  }

  private countsAsSignal(
    deviceId: string,
    reason: ChannelRejectReason,
    commandId: string | null | undefined,
  ): boolean {
    if (!SIGNAL_REASONS.has(reason)) return false;
    if (reason === "seq-regression" && this.isAbortSettledCommand(deviceId, commandId))
      return false;
    return true;
  }

  private journalRejection(
    deviceId: string,
    reason: ChannelRejectReason,
    fields: { commandId?: string | null; sessionEpoch?: number | null; seq?: number | null },
    signatureOutcome: string | null,
  ): void {
    const device = this.store.getDevice(deviceId);
    if (!device) return;
    const now = this.now();
    this.store.recordAudit(
      {
        tenantId: device.tenantId,
        userId: device.userId,
        deviceId,
        clientType: "extension",
        route: "/api/device/channel/results",
        action: "channel.message.rejected",
        commandId: fields.commandId ?? null,
        sessionEpoch: fields.sessionEpoch ?? null,
        seq: fields.seq ?? null,
        resultSignatureOutcome: signatureOutcome,
        location: "browser",
        outcome: "protocol-error",
        detail: reason,
      },
      now,
    );
    if (this.countsAsSignal(deviceId, reason, fields.commandId))
      this.store.recordSignal(deviceId, reason, now);
  }

  private reject(
    deviceId: string,
    reason: ChannelRejectReason,
    fields: { commandId?: string | null; sessionEpoch?: number | null; seq?: number | null },
    signatureOutcome: string | null = null,
  ): SubmitOutcome {
    this.journalRejection(deviceId, reason, fields, signatureOutcome);
    return { accepted: false, reason };
  }

  private sessionFor(
    deviceId: string,
    sessionEpoch: number,
  ): { session: DeviceSession } | { reason: ChannelRejectReason } {
    const device = this.store.getDevice(deviceId);
    if (!device || device.state !== "active") return { reason: "unknown-device" };
    const session = this.sessions.get(deviceId);
    if (!session || sessionEpoch !== session.epoch) return { reason: "stale-epoch" };
    return { session };
  }

  /**
   * Validate and journal an acknowledgement. Acks echo the command
   * envelope's nonce, which is what makes nonce replay/conflict
   * checkable in this direction.
   */
  submitAck(deviceId: string, raw: unknown): SubmitOutcome {
    if (!isAck(raw)) return this.reject(deviceId, "malformed", {});
    const ack = raw;
    const fields = { commandId: ack.commandId, sessionEpoch: ack.sessionEpoch, seq: ack.seq };
    const gate = this.sessionFor(deviceId, ack.sessionEpoch);
    if ("reason" in gate) return this.reject(deviceId, gate.reason, fields);
    const session = gate.session;

    const tracked = session.commands.get(ack.commandId);
    if (!tracked || tracked.epoch !== session.epoch)
      return this.reject(deviceId, "unknown-command", fields);
    if (tracked.nonce !== ack.nonce) {
      const owner = session.nonces.get(ack.nonce);
      if (owner !== undefined && owner !== ack.commandId)
        return this.reject(deviceId, "nonce-replay", fields);
      return this.reject(deviceId, "nonce-conflict", fields);
    }
    if (tracked.acked) return { accepted: true, duplicate: true };
    if (ack.seq <= session.lastAckSeq)
      return this.reject(deviceId, "seq-regression", fields);

    tracked.acked = true;
    session.lastAckSeq = ack.seq;
    const device = this.store.getDevice(deviceId);
    if (device) {
      this.store.recordAudit(
        {
          tenantId: device.tenantId,
          userId: device.userId,
          deviceId,
          clientType: "extension",
          route: "/api/device/channel/results",
          action: "channel.ack",
          commandId: ack.commandId,
          sessionEpoch: ack.sessionEpoch,
          seq: ack.seq,
          location: "browser",
          outcome: "acked",
        },
        this.now(),
      );
    }
    return { accepted: true, duplicate: false };
  }

  /**
   * Journal a client-side protocol-error report (slice 5): the
   * device refused an envelope its receiver would not execute —
   * replay, seq regression, expiry, an unauthorized tab — and says
   * so. The report is evidence, not an outcome: it never closes the
   * named command, never marks it acked and never advances sequence
   * state, so a command the client refused can still be closed by a
   * genuine signed result (or expire open). Replay-class reasons
   * feed the compromise-signal counters exactly as server-detected
   * rejections do (R5.3 counts signals "against one account", and a
   * device under replay attack is the case that matters).
   */
  submitRejectionReport(deviceId: string, raw: unknown): SubmitOutcome {
    if (!isRejectionReport(raw)) return this.reject(deviceId, "malformed", {});
    const device = this.store.getDevice(deviceId);
    if (!device || device.state !== "active")
      return this.reject(deviceId, "unknown-device", {});
    const now = this.now();
    this.store.recordAudit(
      {
        tenantId: device.tenantId,
        userId: device.userId,
        deviceId,
        clientType: "extension",
        route: "/api/device/channel/results",
        action: "channel.rejection.report",
        commandId: raw.commandId ?? null,
        sessionEpoch: raw.sessionEpoch ?? null,
        seq: raw.seq ?? null,
        location: "browser",
        outcome: "protocol-error",
        detail: raw.reason,
      },
      now,
    );
    if (this.countsAsSignal(deviceId, raw.reason as ChannelRejectReason, raw.commandId))
      this.store.recordSignal(deviceId, raw.reason, now);
    return { accepted: true, duplicate: false };
  }

  /** Journal an accepted result (signature already verified). */
  private recordResultAudit(
    device: DeviceRecord,
    envelope: ChannelResultEnvelope,
    outcome: string,
    detail?: string,
  ): void {
    this.store.recordAudit(
      {
        tenantId: device.tenantId,
        userId: device.userId,
        deviceId: device.deviceId,
        clientType: "extension",
        route: "/api/device/channel/results",
        action: "channel.result",
        commandId: envelope.commandId,
        idempotencyKey: envelope.commandId,
        sessionEpoch: envelope.sessionEpoch,
        seq: envelope.seq,
        resultSignatureOutcome: "verified",
        location: "browser",
        outcome,
        ...(detail ? { detail } : {}),
      },
      this.now(),
    );
  }

  /**
   * Abort closure, second half: when an abort envelope's own result
   * is accepted as "ok" (the client applied the abort), its target
   * closes as "aborted" if it is still open — the target's own
   * result, whenever it arrives afterwards, is answered from the
   * journal as a duplicate. A target that already recorded an
   * outcome keeps it: whichever legitimate record arrived first is
   * the closure, exactly once.
   */
  private closeAbortTarget(
    device: DeviceRecord,
    session: DeviceSession,
    accepted: TrackedCommand,
  ): void {
    if (accepted.envelope.kind !== "abort") return;
    // Only an "ok" abort result means the client applied the abort;
    // any other abort outcome leaves the target to its own result.
    if (accepted.outcome?.status !== "ok") return;
    const targetId = accepted.envelope.action.args?.commandId;
    if (typeof targetId !== "string") return;
    const target = session.commands.get(targetId);
    if (!target || target.outcome || target.abortedBy !== accepted.envelope.commandId)
      return;
    target.outcome = { status: "aborted" };
    this.store.recordAudit(
      {
        tenantId: device.tenantId,
        userId: device.userId,
        deviceId: device.deviceId,
        clientType: "extension",
        route: "/api/device/channel/results",
        action: "channel.result",
        commandId: targetId,
        idempotencyKey: target.envelope.idempotencyKey,
        sessionEpoch: target.epoch,
        seq: target.seq,
        location: "browser",
        outcome: "aborted",
        detail: "closed-by-abort",
      },
      this.now(),
    );
  }

  /**
   * Validate and journal a result envelope. Order: shape → device →
   * signature → duplicate → epoch branch → accept. The signature is
   * verified before the duplicate path can accept anything, so a
   * forged re-send is a protocol error, not a cached outcome. The
   * epoch branch then splits: a result for the current epoch goes
   * through the seq/expiry checks; a result naming the epoch its
   * command was actually issued in, when that epoch has since been
   * superseded, is accepted once as a late outcome (see the header);
   * anything else is a stale-epoch protocol error.
   */
  submitResult(deviceId: string, raw: unknown, signature: string): SubmitOutcome {
    if (!isResultEnvelope(raw)) return this.reject(deviceId, "malformed", {});
    const envelope = raw;
    const fields = {
      commandId: envelope.commandId,
      sessionEpoch: envelope.sessionEpoch,
      seq: envelope.seq,
    };
    if (envelope.deviceId !== deviceId)
      return this.reject(deviceId, "unknown-device", fields);
    const device = this.store.getDevice(deviceId);
    if (!device || device.state !== "active")
      return this.reject(deviceId, "unknown-device", fields);

    const signatureOk = verifyDevicePopSignature(
      device.publicKey,
      resultSigningPayload(envelope),
      signature,
    );
    if (!signatureOk) return this.reject(deviceId, "bad-signature", fields, "invalid");

    const session = this.sessions.get(deviceId);
    const tracked = session?.commands.get(envelope.commandId);
    // An outcome already on record answers every re-send, from any
    // epoch, out of the journal — the execution is never repeated
    // and never double-counted.
    if (tracked?.outcome) return { accepted: true, duplicate: true };

    if (session && envelope.sessionEpoch === session.epoch) {
      if (!tracked || tracked.epoch !== session.epoch)
        return this.reject(deviceId, "unknown-command", fields);
      if (envelope.seq <= session.lastResultSeq) {
        // Abort closure: an abort's result legitimately overtakes
        // its target's own result, passing the session's result-seq
        // high-water mark before the target settles. A
        // signature-verified result echoing the abort-marked
        // command's own seq is that command's legitimate terminal
        // outcome — accept it as the closer (journaled
        // "abort-outcome") instead of rejecting it as a regression,
        // which would leave the command open for endless redelivery
        // and feed the R5.3 counters on every re-send. The
        // high-water mark itself does not move.
        const abortOvertaken =
          tracked.abortedBy !== undefined && envelope.seq === tracked.seq;
        if (!abortOvertaken) return this.reject(deviceId, "seq-regression", fields);
        if (envelope.completedAt > tracked.expiresAt)
          return this.reject(deviceId, "expired", fields);
        tracked.outcome = { status: envelope.status };
        this.recordResultAudit(device, envelope, envelope.status, "abort-outcome");
        this.closeAbortTarget(device, session, tracked);
        return { accepted: true, duplicate: false };
      }
      if (envelope.completedAt > tracked.expiresAt)
        return this.reject(deviceId, "expired", fields);

      tracked.outcome = { status: envelope.status };
      session.lastResultSeq = envelope.seq;
      this.recordResultAudit(device, envelope, envelope.status);
      this.closeAbortTarget(device, session, tracked);
      return { accepted: true, duplicate: false };
    }

    // Late outcome: the command was issued in the epoch the envelope
    // names, that epoch is superseded, and no outcome is on record.
    // Accept it once, journaled as late; the current epoch's seq and
    // nonce state are untouched and the command is never re-issued.
    if (
      session &&
      tracked &&
      tracked.epoch === envelope.sessionEpoch &&
      envelope.sessionEpoch < session.epoch
    ) {
      if (envelope.completedAt > tracked.expiresAt)
        return this.reject(deviceId, "expired", fields);
      tracked.outcome = { status: envelope.status };
      this.recordResultAudit(device, envelope, envelope.status, "late-outcome");
      this.closeAbortTarget(device, session, tracked);
      return { accepted: true, duplicate: false, late: true };
    }

    return this.reject(deviceId, "stale-epoch", fields);
  }
}

/**
 * A client protocol-error report (slice 5). The reason vocabulary is
 * the client receiver's §4.2 rejection set (shared/command-protocol
 * `RejectReason`) plus `unauthorized-tab`, the executor's refusal
 * class from slice 4. The report carries only what the client can
 * honestly claim: the refused envelope's identifiers where it could
 * read them — a malformed envelope may yield none of them.
 */
export type ClientRejectReason =
  | "malformed"
  | "wrong-device"
  | "stale-epoch"
  | "nonce-conflict"
  | "nonce-replay"
  | "seq-regression"
  | "expired"
  | "not-yet-valid"
  | "unauthorized-tab";

export interface ChannelRejectionReport {
  reason: ClientRejectReason;
  commandId?: string;
  sessionEpoch?: number;
  seq?: number;
}

const CLIENT_REJECT_REASONS: ReadonlySet<string> = new Set<ClientRejectReason>([
  "malformed",
  "wrong-device",
  "stale-epoch",
  "nonce-conflict",
  "nonce-replay",
  "seq-regression",
  "expired",
  "not-yet-valid",
  "unauthorized-tab",
]);

function isRejectionReport(raw: unknown): raw is ChannelRejectionReport {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.reason !== "string" || !CLIENT_REJECT_REASONS.has(r.reason)) return false;
  if (
    r.commandId !== undefined &&
    (typeof r.commandId !== "string" || r.commandId.length === 0 || r.commandId.length > 128)
  )
    return false;
  if (
    r.sessionEpoch !== undefined &&
    (typeof r.sessionEpoch !== "number" || !Number.isInteger(r.sessionEpoch) || r.sessionEpoch < 0)
  )
    return false;
  if (r.seq !== undefined && (typeof r.seq !== "number" || !Number.isInteger(r.seq) || r.seq < 0))
    return false;
  return true;
}

function isAck(raw: unknown): raw is ChannelAck {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.commandId === "string" && r.commandId.length > 0 &&
    typeof r.sessionEpoch === "number" && Number.isInteger(r.sessionEpoch) &&
    typeof r.seq === "number" && Number.isInteger(r.seq) && (r.seq as number) >= 1 &&
    typeof r.nonce === "string" && r.nonce.length > 0
  );
}

function isResultEnvelope(raw: unknown): raw is ChannelResultEnvelope {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    r.v === CHANNEL_PROTOCOL_VERSION &&
    r.kind === "result" &&
    typeof r.commandId === "string" && r.commandId.length > 0 &&
    typeof r.deviceId === "string" && r.deviceId.length > 0 &&
    typeof r.sessionEpoch === "number" && Number.isInteger(r.sessionEpoch) &&
    typeof r.seq === "number" && Number.isInteger(r.seq) && (r.seq as number) >= 1 &&
    (r.status === "ok" || r.status === "error" || r.status === "denied" || r.status === "aborted") &&
    typeof r.completedAt === "number" && Number.isFinite(r.completedAt)
  );
}

// --- Process-wide tracker -------------------------------------------------

let cachedTracker: DeviceChannelTracker | null = null;

export function getDeviceChannelTracker(store: DeviceStore): DeviceChannelTracker {
  if (!cachedTracker) cachedTracker = new DeviceChannelTracker({ store });
  return cachedTracker;
}

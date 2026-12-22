/**
 * Command channel protocol — device side (EXTENSION-DESIGN.md §4).
 *
 * The server sends command envelopes over the authenticated device
 * channel; this module is the replay-protection state machine that
 * decides whether an envelope may execute. It is deliberately pure
 * (no chrome.* APIs, injectable clock) so it can be unit-tested and
 * reused by any future client (Firefox/Safari ports included).
 *
 * Validation order (design §4.2): shape → device → epoch → duplicate →
 * nonce → sequence → expiry. Receiver state mutates ONLY after every
 * check passes, so a rejected envelope can never poison the sequence
 * or nonce state.
 */

export const PROTOCOL_VERSION = 1;
export const DEFAULT_MAX_CLOCK_SKEW_MS = 30_000;
export const DEFAULT_OUTCOME_CACHE_SIZE = 1_000;

export type CommandKind = "command" | "abort";

export interface BrowserAction {
  type: string;
  tabId?: number;
  args?: Record<string, unknown>;
}

export interface CommandEnvelope {
  v: typeof PROTOCOL_VERSION;
  kind: CommandKind;
  commandId: string;
  deviceId: string;
  sessionEpoch: number;
  seq: number;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  action: BrowserAction;
  idempotencyKey: string;
}

export type CommandOutcomeStatus = "ok" | "error" | "denied" | "aborted";

export interface CommandOutcome {
  status: CommandOutcomeStatus;
  result?: unknown;
  error?: string;
  completedAt: number;
}

export type RejectReason =
  | "malformed"
  | "wrong-device"
  | "stale-epoch"
  | "nonce-conflict"
  | "nonce-replay"
  | "seq-regression"
  | "expired"
  | "not-yet-valid";

export type ReceiveOutcome =
  | { status: "accepted"; envelope: CommandEnvelope }
  | { status: "duplicate"; envelope: CommandEnvelope; cached: CommandOutcome }
  | { status: "in-flight"; envelope: CommandEnvelope }
  | { status: "rejected"; reason: RejectReason };

export interface ResultEnvelope {
  v: typeof PROTOCOL_VERSION;
  kind: "result";
  commandId: string;
  deviceId: string;
  sessionEpoch: number;
  seq: number;
  status: CommandOutcomeStatus;
  result?: unknown;
  error?: string;
  completedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isCommandEnvelope(raw: unknown): raw is CommandEnvelope {
  if (!isRecord(raw)) return false;
  if (raw.v !== PROTOCOL_VERSION) return false;
  if (raw.kind !== "command" && raw.kind !== "abort") return false;
  if (!isNonEmptyString(raw.commandId)) return false;
  if (!isNonEmptyString(raw.deviceId)) return false;
  if (!isFiniteNumber(raw.sessionEpoch) || !Number.isInteger(raw.sessionEpoch) || raw.sessionEpoch < 0)
    return false;
  if (!isFiniteNumber(raw.seq) || !Number.isInteger(raw.seq) || raw.seq < 1) return false;
  if (!isNonEmptyString(raw.nonce)) return false;
  if (!isFiniteNumber(raw.issuedAt) || !isFiniteNumber(raw.expiresAt)) return false;
  if (!isNonEmptyString(raw.idempotencyKey)) return false;
  if (!isRecord(raw.action)) return false;
  if (!isNonEmptyString(raw.action.type)) return false;
  if (raw.action.tabId !== undefined && !isFiniteNumber(raw.action.tabId)) return false;
  return true;
}

interface SeenCommand {
  nonce: string;
  outcome?: CommandOutcome;
}

export interface CommandReceiverOptions {
  deviceId: string;
  now?: () => number;
  maxClockSkewMs?: number;
  outcomeCacheSize?: number;
}

export class CommandReceiver {
  private readonly deviceId: string;
  private readonly now: () => number;
  private readonly maxClockSkewMs: number;
  private readonly outcomeCacheSize: number;

  private epoch: number | null = null;
  private lastSeq = 0;
  /** nonce -> commandId, scoped to the current epoch. */
  private nonces = new Map<string, string>();
  /** commandId -> seen record; survives epoch changes (duplicate path, §4.4). */
  private seen = new Map<string, SeenCommand>();

  constructor(options: CommandReceiverOptions) {
    this.deviceId = options.deviceId;
    this.now = options.now ?? (() => Date.now());
    this.maxClockSkewMs = options.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS;
    this.outcomeCacheSize = options.outcomeCacheSize ?? DEFAULT_OUTCOME_CACHE_SIZE;
  }

  /**
   * Open a new session epoch (registration or reconnect handshake, §4.4).
   * Sequence and nonce state reset; the executed-command cache is kept so
   * re-issued commands from the previous epoch hit the duplicate path
   * instead of re-executing.
   */
  beginEpoch(epoch: number): void {
    this.epoch = epoch;
    this.lastSeq = 0;
    this.nonces = new Map();
  }

  get currentEpoch(): number | null {
    return this.epoch;
  }

  get lastAcceptedSeq(): number {
    return this.lastSeq;
  }

  receive(raw: unknown): ReceiveOutcome {
    if (!isCommandEnvelope(raw)) return { status: "rejected", reason: "malformed" };
    const envelope = raw;

    if (envelope.deviceId !== this.deviceId)
      return { status: "rejected", reason: "wrong-device" };

    if (this.epoch === null || envelope.sessionEpoch !== this.epoch)
      return { status: "rejected", reason: "stale-epoch" };

    const prior = this.seen.get(envelope.commandId);
    if (prior) {
      if (prior.nonce !== envelope.nonce)
        return { status: "rejected", reason: "nonce-conflict" };
      if (prior.outcome)
        return { status: "duplicate", envelope, cached: prior.outcome };
      return { status: "in-flight", envelope };
    }

    const nonceOwner = this.nonces.get(envelope.nonce);
    if (nonceOwner !== undefined && nonceOwner !== envelope.commandId)
      return { status: "rejected", reason: "nonce-replay" };

    if (envelope.seq <= this.lastSeq)
      return { status: "rejected", reason: "seq-regression" };

    const now = this.now();
    if (envelope.expiresAt <= now) return { status: "rejected", reason: "expired" };
    if (envelope.issuedAt > now + this.maxClockSkewMs)
      return { status: "rejected", reason: "not-yet-valid" };

    // All checks passed — commit state.
    this.lastSeq = envelope.seq;
    this.nonces.set(envelope.nonce, envelope.commandId);
    this.seen.set(envelope.commandId, { nonce: envelope.nonce });
    this.trimSeen();
    return { status: "accepted", envelope };
  }

  /** Record the outcome of an accepted envelope after execution. */
  complete(envelope: CommandEnvelope, outcome: CommandOutcome): void {
    const prior = this.seen.get(envelope.commandId);
    if (!prior || prior.nonce !== envelope.nonce) return;
    prior.outcome = outcome;
  }

  /** Look up a previously recorded outcome (reconnect reconciliation, §4.4). */
  outcomeFor(commandId: string): CommandOutcome | undefined {
    return this.seen.get(commandId)?.outcome;
  }

  private trimSeen(): void {
    while (this.seen.size > this.outcomeCacheSize) {
      const oldest = this.seen.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }
}

export function buildResultEnvelope(
  envelope: CommandEnvelope,
  outcome: CommandOutcome,
): ResultEnvelope {
  const result: ResultEnvelope = {
    v: PROTOCOL_VERSION,
    kind: "result",
    commandId: envelope.commandId,
    deviceId: envelope.deviceId,
    sessionEpoch: envelope.sessionEpoch,
    seq: envelope.seq,
    status: outcome.status,
    completedAt: outcome.completedAt,
  };
  if (outcome.result !== undefined) result.result = outcome.result;
  if (outcome.error !== undefined) result.error = outcome.error;
  return result;
}

/**
 * Canonical payload the device key signs (§4.3). Fixed key order, no
 * optional-field ambiguity: absent result/error are encoded as null.
 */
export function resultSigningPayload(result: ResultEnvelope): string {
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

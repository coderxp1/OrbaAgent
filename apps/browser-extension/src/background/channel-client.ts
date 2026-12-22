/**
 * Command channel client (design §4, EXTENSION-AUTH-DECISION R3/R6).
 *
 * The service worker's half of the device command channel, wired to
 * the slice-2 server endpoints through the api-client:
 *  - connect = the upgrade handshake (GET nonce → PoP-signed POST
 *    confirm) which opens a NEW session epoch server-side; the
 *    epoch is handed to the CommandReceiver, whose state machine
 *    (§4.2) remains the only authority on whether an envelope may
 *    execute;
 *  - every accepted envelope is acked, executed exactly once through
 *    the injected executor, and answered with a result envelope
 *    signed by the device key (resultSigningPayload, §4.3) and
 *    submitted to /api/device/channel/results;
 *  - duplicates are answered from the receiver's cached outcome —
 *    re-signed and re-submitted, NEVER re-executed;
 *  - an abort envelope (same validation path) aborts the named
 *    in-flight command; the panel stop aborts ALL in-flight work
 *    and halts the executor until the next connect (§4.5).
 *
 * Inbound delivery is abstracted behind CommandTransport. Since
 * slice 5 the server delivers over the long-poll route
 * (GET /api/device/channel/poll) and the production worker wires
 * PollCommandTransport (slice 6); the protocol handling here does
 * not depend on which transport carries the envelopes, and tests
 * drive the manual transport through the same interface.
 *
 * Protocol rejections (§4.2 refusals, plus the executor's
 * unauthorized-tab refusal) are reported to the server as
 * kind "rejection" messages on the results endpoint (slice 5):
 * best-effort and fire-and-forget — a failed report never blocks,
 * delays or retries an execution path, and the local journal entry
 * written at refusal time remains the fallback record.
 *
 * Reconnect (§4.4): the transport closing marks every in-flight
 * command UNCERTAIN in the journal — local execution is not killed
 * by a transport drop, and nothing is ever resubmitted for
 * execution. When an execution settles, its signed result is
 * submitted; if submission fails (or the channel is down), the
 * result is queued and re-sent once after the next successful
 * upgrade. A result the server refuses for a stale epoch is
 * terminal: it stays in the journal as unacknowledged, because the
 * server tracker accepts outcomes only for its current epoch.
 */

import {
  buildResultEnvelope,
  CommandReceiver,
  resultSigningPayload,
  type CommandEnvelope,
  type CommandOutcome,
  type RejectReason,
  type ResultEnvelope,
} from "../shared/command-protocol";
import type { DevicePopSigner } from "../shared/device-auth";
import type { ClientJournal } from "./client-journal";
import type { CommandExecutor } from "./command-executor";

/** The slice of the device api-client the channel consumes. */
export interface ChannelApi {
  channelUpgradeNonce(): Promise<{ upgradeNonce: string; expiresAt: number }>;
  channelUpgrade(upgradeNonce: string): Promise<{ epoch: number; deviceId: string }>;
  submitChannelMessage(message: Record<string, unknown>): Promise<unknown>;
}

export interface TransportHandlers {
  onEnvelope(raw: unknown): void;
  onClose(): void;
}

/**
 * Inbound envelope delivery. `open` registers the handlers and
 * starts delivery; `close` stops it (and must invoke onClose when
 * the underlying connection drops on its own).
 */
export interface CommandTransport {
  open(handlers: TransportHandlers): void;
  close(): void;
}

/**
 * A transport with no network source: envelopes are delivered by
 * hand via `deliver()`. This is what tests drive — the production
 * worker wires PollCommandTransport instead (slice 6). `open`
 * simply registers the handlers, so the upgrade handshake,
 * receiver wiring and result submission run identically against
 * either transport.
 */
export class ManualCommandTransport implements CommandTransport {
  private handlers: TransportHandlers | null = null;

  open(handlers: TransportHandlers): void {
    this.handlers = handlers;
  }

  close(): void {
    const handlers = this.handlers;
    this.handlers = null;
    handlers?.onClose();
  }

  deliver(raw: unknown): void {
    this.handlers?.onEnvelope(raw);
  }

  /** Simulate the connection dropping on its own. */
  drop(): void {
    const handlers = this.handlers;
    this.handlers = null;
    handlers?.onClose();
  }

  get isOpen(): boolean {
    return this.handlers !== null;
  }
}

export type ChannelConnectionState = "disconnected" | "connecting" | "connected";

export interface ChannelStatus {
  state: ChannelConnectionState;
  epoch: number | null;
  halted: boolean;
  inFlight: string[];
  queuedResults: number;
}

interface InFlight {
  envelope: CommandEnvelope;
  controller: AbortController;
  uncertain: boolean;
}

interface QueuedResult {
  envelope: ResultEnvelope;
  signature: string;
}

export interface ChannelClientDeps {
  api: ChannelApi;
  signResult: DevicePopSigner;
  executor: CommandExecutor;
  journal: ClientJournal;
  transport: CommandTransport;
  receiver: CommandReceiver;
  now?: () => number;
}

export class ChannelClient {
  private readonly now: () => number;
  private state: ChannelConnectionState = "disconnected";
  private halted = false;
  private readonly inFlight = new Map<string, InFlight>();
  private queuedResults: QueuedResult[] = [];
  private connecting: Promise<{ epoch: number }> | null = null;

  constructor(private readonly deps: ChannelClientDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  get receiver(): CommandReceiver {
    return this.deps.receiver;
  }

  get journal(): ClientJournal {
    return this.deps.journal;
  }

  status(): ChannelStatus {
    return {
      state: this.state,
      epoch: this.deps.receiver.currentEpoch,
      halted: this.halted,
      inFlight: [...this.inFlight.keys()],
      queuedResults: this.queuedResults.length,
    };
  }

  /**
   * The upgrade handshake (§4.4/R3.2): nonce, PoP-signed confirm,
   * new epoch into the receiver, transport open, then any results
   * queued from a previous epoch are re-sent exactly once.
   */
  connect(): Promise<{ epoch: number }> {
    if (this.state === "connected") {
      return Promise.resolve({ epoch: this.deps.receiver.currentEpoch as number });
    }
    if (this.connecting) return this.connecting;
    this.state = "connecting";
    this.connecting = (async () => {
      try {
        const { upgradeNonce } = await this.deps.api.channelUpgradeNonce();
        const { epoch } = await this.deps.api.channelUpgrade(upgradeNonce);
        this.deps.receiver.beginEpoch(epoch);
        this.halted = false;
        this.state = "connected";
        this.deps.transport.open({
          onEnvelope: (raw) => void this.handleEnvelope(raw),
          onClose: () => this.handleTransportClose(),
        });
        this.deps.journal.add("channel-connected", { detail: `epoch ${epoch}` });
        await this.flushQueuedResults();
        return { epoch };
      } catch (error) {
        this.state = "disconnected";
        throw error;
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }

  disconnect(): void {
    this.deps.transport.close();
  }

  /**
   * Panel stop + the local half of §4.5: abort every in-flight
   * command and refuse new executions until the next connect. The
   * server half (run cancel) travels the runs endpoint, not here.
   */
  stopAll(reason = "panel-stop"): void {
    this.halted = true;
    for (const flight of this.inFlight.values()) flight.controller.abort();
    this.deps.journal.add("stop-all", { detail: reason });
  }

  /** Feed one inbound envelope through the §4.2 state machine. */
  async handleEnvelope(raw: unknown): Promise<void> {
    const received = this.deps.receiver.receive(raw);

    if (received.status === "rejected") {
      // Journaled locally with the rejection class, then reported
      // to the server best-effort (kind "rejection", slice 5). The
      // report is fire-and-forget: it never delays the refusal, and
      // the journal entry above stands if the report cannot ride.
      const commandId =
        typeof raw === "object" && raw !== null && "commandId" in raw
          ? String((raw as { commandId: unknown }).commandId)
          : undefined;
      this.deps.journal.add("command-rejected", {
        ...(commandId ? { commandId } : {}),
        detail: received.reason,
      });
      void this.reportRejection(raw, received.reason);
      return;
    }

    const { envelope } = received;

    if (received.status === "duplicate") {
      this.deps.journal.add("command-duplicate", { commandId: envelope.commandId });
      await this.submitResult(envelope, received.cached, { resend: true });
      return;
    }

    if (received.status === "in-flight") {
      // The original execution is still running; its settle will
      // produce the one result. A second execution never starts.
      this.deps.journal.add("command-in-flight", { commandId: envelope.commandId });
      return;
    }

    // Accepted: ack first (the ack echoes the envelope's nonce),
    // then execute.
    await this.submitAck(envelope);

    if (envelope.kind === "abort") {
      await this.applyAbort(envelope);
      return;
    }

    if (this.halted) {
      const outcome: CommandOutcome = {
        status: "aborted",
        error: "stopped",
        completedAt: this.now(),
      };
      this.deps.receiver.complete(envelope, outcome);
      await this.submitResult(envelope, outcome);
      return;
    }

    const controller = new AbortController();
    this.inFlight.set(envelope.commandId, { envelope, controller, uncertain: false });
    this.deps.journal.add("command-accepted", {
      commandId: envelope.commandId,
      ...(typeof envelope.action.tabId === "number" ? { tabId: envelope.action.tabId } : {}),
    });
    void this.deps.executor
      .execute(envelope, controller.signal)
      .then((outcome) => {
        // The executor's unauthorized-tab refusal is also a
        // protocol-error report for the server (slice 5's
        // vocabulary names the class). The signed denied result
        // still follows and closes the command; the report only
        // journals the refusal server-side.
        if (outcome.status === "denied" && outcome.error === "tab-not-authorized") {
          void this.reportRejection(envelope, "unauthorized-tab");
        }
        return this.settle(envelope, outcome);
      })
      .catch((error: unknown) =>
        this.settle(envelope, {
          status: "error",
          error: error instanceof Error ? error.message : "executor-failure",
          completedAt: this.now(),
        }),
      );
  }

  /** An abort envelope: validated like any envelope, applied to the named command. */
  private async applyAbort(envelope: CommandEnvelope): Promise<void> {
    const target =
      typeof envelope.action.args?.commandId === "string"
        ? envelope.action.args.commandId
        : null;
    const flight = target ? this.inFlight.get(target) : undefined;
    if (flight) flight.controller.abort();
    this.deps.journal.add("abort-applied", {
      commandId: envelope.commandId,
      detail: target ? `target ${target}` : "no-target",
    });
    const outcome: CommandOutcome = {
      status: "ok",
      result: { aborted: target, wasInFlight: Boolean(flight) },
      completedAt: this.now(),
    };
    this.deps.receiver.complete(envelope, outcome);
    await this.submitResult(envelope, outcome);
  }

  private async settle(envelope: CommandEnvelope, outcome: CommandOutcome): Promise<void> {
    const flight = this.inFlight.get(envelope.commandId);
    this.inFlight.delete(envelope.commandId);
    this.deps.receiver.complete(envelope, outcome);
    this.deps.journal.add("command-completed", {
      commandId: envelope.commandId,
      detail: flight?.uncertain ? `${outcome.status} (was uncertain)` : outcome.status,
    });
    await this.submitResult(envelope, outcome);
  }

  private handleTransportClose(): void {
    if (this.state === "disconnected") return;
    this.state = "disconnected";
    this.deps.journal.add("channel-disconnected");
    for (const flight of this.inFlight.values()) {
      if (!flight.uncertain) {
        flight.uncertain = true;
        this.deps.journal.add("command-uncertain", { commandId: flight.envelope.commandId });
      }
    }
  }

  /**
   * Transmit one protocol-error report (slice 5: kind "rejection"
   * on the results endpoint). The reason vocabulary is the
   * receiver's §4.2 set plus the executor's `unauthorized-tab`
   * refusal. Identifiers are carried only where they could be read
   * honestly and pass the server's shape checks — a malformed
   * envelope may yield none of them.
   *
   * Best-effort by contract: only attempted while connected, never
   * awaited by an execution path, never retried. The outcome is
   * journaled either way; the refusal's own journal entry (written
   * before this runs) is the fallback record.
   */
  private async reportRejection(
    raw: unknown,
    reason: RejectReason | "unauthorized-tab",
  ): Promise<void> {
    if (this.state !== "connected") return;
    const report: { reason: string; commandId?: string; sessionEpoch?: number; seq?: number } = {
      reason,
    };
    if (typeof raw === "object" && raw !== null) {
      const fields = raw as { commandId?: unknown; sessionEpoch?: unknown; seq?: unknown };
      if (
        typeof fields.commandId === "string" &&
        fields.commandId.length > 0 &&
        fields.commandId.length <= 128
      ) {
        report.commandId = fields.commandId;
      }
      if (
        typeof fields.sessionEpoch === "number" &&
        Number.isInteger(fields.sessionEpoch) &&
        fields.sessionEpoch >= 0
      ) {
        report.sessionEpoch = fields.sessionEpoch;
      }
      if (typeof fields.seq === "number" && Number.isInteger(fields.seq) && fields.seq >= 0) {
        report.seq = fields.seq;
      }
    }
    const journalFields = {
      ...(report.commandId ? { commandId: report.commandId } : {}),
      detail: reason,
    };
    try {
      await this.deps.api.submitChannelMessage({ kind: "rejection", report });
      this.deps.journal.add("rejection-reported", journalFields);
    } catch {
      this.deps.journal.add("rejection-report-failed", journalFields);
    }
  }

  private async submitAck(envelope: CommandEnvelope): Promise<void> {
    try {
      await this.deps.api.submitChannelMessage({
        kind: "ack",
        ack: {
          commandId: envelope.commandId,
          sessionEpoch: envelope.sessionEpoch,
          seq: envelope.seq,
          nonce: envelope.nonce,
        },
      });
    } catch {
      // Acks are best-effort: the result that follows is the
      // outcome of record; a lost ack never blocks execution.
      this.deps.journal.add("command-unacknowledged", {
        commandId: envelope.commandId,
        detail: "ack-submission-failed",
      });
    }
  }

  private async submitResult(
    envelope: CommandEnvelope,
    outcome: CommandOutcome,
    options: { resend?: boolean } = {},
  ): Promise<void> {
    const result = buildResultEnvelope(envelope, outcome);
    const signature = await this.deps.signResult(resultSigningPayload(result));
    await this.deliverResult({ envelope: result, signature }, options);
  }

  private async deliverResult(
    queued: QueuedResult,
    options: { resend?: boolean } = {},
  ): Promise<void> {
    if (this.state !== "connected") {
      this.queuedResults.push(queued);
      return;
    }
    try {
      const response = (await this.deps.api.submitChannelMessage({
        kind: "result",
        envelope: queued.envelope,
        signature: queued.signature,
      })) as { recorded?: boolean; reason?: string } | null;
      if (response && response.recorded === false) {
        // Terminal refusal (e.g. stale epoch after a reconnect):
        // keep the honest local record, never retry-loop.
        this.deps.journal.add("command-unacknowledged", {
          commandId: queued.envelope.commandId,
          detail: response.reason ?? "not-recorded",
        });
        return;
      }
      this.deps.journal.add(options.resend ? "result-resent" : "result-submitted", {
        commandId: queued.envelope.commandId,
      });
    } catch {
      this.queuedResults.push(queued);
    }
  }

  private async flushQueuedResults(): Promise<void> {
    const pending = this.queuedResults;
    this.queuedResults = [];
    for (const queued of pending) {
      await this.deliverResult(queued, { resend: true });
    }
  }
}

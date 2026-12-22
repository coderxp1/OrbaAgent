/**
 * Poll command transport (slice 6) — the production
 * CommandTransport, wired to the slice-5 server poll route through
 * the api-client's channelPoll.
 *
 * The loop is a plain long-poll: each iteration asks the server to
 * hold the request for `waitMs` and hands every returned envelope
 * to the channel client's handlers, untouched — the
 * CommandReceiver remains the only authority on whether an envelope
 * may execute, and the server's redelivery semantics (an
 * unanswered envelope is re-delivered verbatim) are answered by
 * the receiver's cache, never by re-execution.
 *
 * Failure discipline:
 *  - Transient errors back off exponentially (initialBackoffMs,
 *    doubling to maxBackoffMs, reset by the next success). The
 *    loop can never tight-loop: errors always sleep, and a
 *    successful poll that returns empty also sleeps a short floor
 *    (emptyPollPaceMs), so even a server that answers instantly
 *    with nothing cannot spin the client.
 *  - A 401 (or a missing token) is terminal, not transient: the
 *    registry row is gone. Polling stops immediately, local state
 *    is cleared through the pairing manager's slice-3 revocation
 *    path (the injected onUnauthorized), and the close is then
 *    reported to the channel client, which marks in-flight work
 *    uncertain and renders the device unpaired.
 *  - close() stops the loop at its next checkpoint and reports the
 *    close exactly once, matching ManualCommandTransport.
 */

import { DeviceApiError, NotPairedError, type ChannelPollBatch } from "./api-client";
import type { CommandTransport, TransportHandlers } from "./channel-client";

export interface PollTransportDeps {
  /** One long-poll round trip (the api-client's channelPoll). */
  poll: (waitMs: number) => Promise<ChannelPollBatch>;
  /**
   * Terminal-auth handler: clears local pairing state through the
   * slice-3 revocation path. Awaited before the close is reported,
   * so by the time the channel renders disconnected the device is
   * already unpaired.
   */
  onUnauthorized?: () => void | Promise<void>;
  /** Server hold budget per poll; the server caps it at 25 s. */
  waitMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  /** Floor slept after a successful poll that delivered nothing. */
  emptyPollPaceMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_WAIT_MS = 20_000;
const DEFAULT_INITIAL_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_EMPTY_POLL_PACE_MS = 250;

function isTerminalAuthError(error: unknown): boolean {
  if (error instanceof NotPairedError) return true;
  if (error instanceof DeviceApiError) return error.status === 401;
  // Structural fallback, for fakes crossing module copies.
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { status?: unknown; name?: unknown };
  return candidate.status === 401 || candidate.name === "NotPairedError";
}

export class PollCommandTransport implements CommandTransport {
  private readonly waitMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly emptyPollPaceMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  private handlers: TransportHandlers | null = null;
  private generation = 0;
  private closeNotified = false;

  constructor(private readonly deps: PollTransportDeps) {
    this.waitMs = deps.waitMs ?? DEFAULT_WAIT_MS;
    this.initialBackoffMs = deps.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.maxBackoffMs = deps.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.emptyPollPaceMs = deps.emptyPollPaceMs ?? DEFAULT_EMPTY_POLL_PACE_MS;
    this.sleep =
      deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  open(handlers: TransportHandlers): void {
    if (this.handlers) return;
    this.handlers = handlers;
    this.closeNotified = false;
    const generation = ++this.generation;
    void this.loop(generation);
  }

  close(): void {
    if (!this.handlers) return;
    // Stop the loop at its next checkpoint; a poll or sleep already
    // in flight resolves into a stale generation and delivers
    // nothing further.
    this.generation += 1;
    this.notifyClose();
  }

  get isOpen(): boolean {
    return this.handlers !== null;
  }

  private notifyClose(): void {
    const handlers = this.handlers;
    this.handlers = null;
    if (handlers && !this.closeNotified) {
      this.closeNotified = true;
      handlers.onClose();
    }
  }

  private live(generation: number): boolean {
    return this.generation === generation && this.handlers !== null;
  }

  private async loop(generation: number): Promise<void> {
    let backoffMs = this.initialBackoffMs;
    while (this.live(generation)) {
      let batch: ChannelPollBatch;
      try {
        batch = await this.deps.poll(this.waitMs);
      } catch (error) {
        if (!this.live(generation)) return;
        if (isTerminalAuthError(error)) {
          // Revoked (or unpaired): stop first so no further poll
          // can race the wipe, clear local state via the slice-3
          // path, then report the close.
          this.generation += 1;
          try {
            await this.deps.onUnauthorized?.();
          } catch {
            // The wipe is best-effort at this layer; the close
            // still lands and the panel re-reads pairing state.
          }
          this.notifyClose();
          return;
        }
        await this.sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, this.maxBackoffMs);
        continue;
      }
      if (!this.live(generation)) return;
      backoffMs = this.initialBackoffMs;
      for (const raw of batch.commands) {
        if (!this.live(generation)) return;
        (this.handlers as TransportHandlers).onEnvelope(raw);
      }
      if (batch.commands.length === 0 && this.emptyPollPaceMs > 0) {
        await this.sleep(this.emptyPollPaceMs);
      }
    }
  }
}

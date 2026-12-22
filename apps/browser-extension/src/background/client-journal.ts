/**
 * Client-side execution journal (design §4.2/§4.4, §7).
 *
 * The worker's local, bounded record of everything the command
 * channel did or refused to do: accepted executions, protocol
 * rejections, denials, aborts, reconnect uncertainty, and tab
 * grant/revoke actions taken in the panel. It is the device-side
 * half of the audit story — the server journals what it receives
 * (R6.1); this journal is what lets the device state honestly what
 * happened to work the server may never have heard about (an
 * execution that settled while the channel was down is "uncertain"
 * here until its cached result is acknowledged).
 *
 * In-memory and bounded: a service-worker restart loses it, which
 * the reconnect path treats as further uncertainty, never as a
 * clean slate to re-execute from.
 *
 * Since slice 6, protocol rejections are also transmitted to the
 * server (best-effort, kind "rejection" on the results endpoint);
 * this journal remains the fallback record — a rejection whose
 * report could not be delivered is still recorded here, with a
 * "rejection-report-failed" entry naming the loss.
 */

export type JournalEvent =
  | "channel-connected"
  | "channel-disconnected"
  | "command-accepted"
  | "command-duplicate"
  | "command-in-flight"
  | "command-rejected"
  | "rejection-reported"
  | "rejection-report-failed"
  | "command-denied"
  | "command-completed"
  | "command-uncertain"
  | "command-unacknowledged"
  | "result-submitted"
  | "result-resent"
  | "abort-applied"
  | "stop-all"
  | "tab-granted"
  | "tab-revoked"
  | "origin-revoked";

export interface JournalEntry {
  at: number;
  event: JournalEvent;
  commandId?: string;
  tabId?: number;
  origin?: string;
  detail?: string;
}

const DEFAULT_CAPACITY = 200;

export class ClientJournal {
  private entries: JournalEntry[] = [];

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly capacity: number = DEFAULT_CAPACITY,
  ) {}

  add(event: JournalEvent, fields: Omit<JournalEntry, "at" | "event"> = {}): JournalEntry {
    const entry: JournalEntry = { at: this.now(), event, ...fields };
    this.entries.push(entry);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
    return entry;
  }

  list(): JournalEntry[] {
    return [...this.entries];
  }

  /** Entries for one command, in order — the per-command audit trail. */
  forCommand(commandId: string): JournalEntry[] {
    return this.entries.filter((entry) => entry.commandId === commandId);
  }
}

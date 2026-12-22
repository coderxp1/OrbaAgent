import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Durable journal + live registry for chat runs.
 *
 * Until 2026-12-07 a chat run lived and died with its HTTP stream:
 * closing or refreshing the browser cancelled the run, and because
 * conversation history is kept client-side, the work simply vanished.
 * Product requirement (paul, 2026-12-07): long-running tasks continue
 * server-side when the browser is refreshed or closed; the user can
 * monitor, cancel and resume them, and returning to the conversation
 * shows the completed work.
 *
 * The journal (SQLite, next to the projects database like the other
 * durable stores) records each run's identity, status and the
 * assistant text it produced, so a later client can fold the result
 * back into the conversation. The registry holds the live
 * AbortController per run so cancellation is an explicit, authorized
 * action (POST /api/chat/runs) instead of a side effect of a socket
 * closing. Runs that were still marked running when the process
 * started are recorded as interrupted — the process that owned them
 * is gone. Since cycle 103 they are not terminal: the resume driver
 * (lib/run-resume) re-drives an interrupted run once, from the
 * journaled conversation, with an instruction to check what already
 * happened and continue without duplicating completed work — a
 * platform restart must never be the reason a customer's long
 * assignment (a video render above all) dies with RUN_FAILED.
 */

export type ChatRunStatus = "running" | "completed" | "cancelled" | "failed" | "interrupted";

/** The finalize payload a live client would have received, journaled
 *  so a reconnected or returning client rebuilds the identical
 *  message (answer/narration split, measured duration, attribution). */
export interface ChatRunResult {
  durationMs?: number;
  narration?: string;
  agentLabel?: string;
}

export interface ChatRunRecord {
  runId: string;
  traceId: string;
  conversationId: string;
  tenantId: string;
  userId: string;
  /** The client-chosen idempotency key of the turn that started
   *  this run (run-concurrency guard), or null for runs that were
   *  not started from a client turn (resume-driver records carry
   *  the interrupted run's key; permission-dispatch notes carry
   *  none). Optional because records fabricated outside the store
   *  (tests, projections) may not know it; store rows always map
   *  it (null when the column is NULL). */
  clientRequestId?: string | null;
  status: ChatRunStatus;
  text: string;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  resumeCount: number;
  trace?: RunTrace;
  result?: ChatRunResult;
}

/**
 * Durable structured execution trace for one run (paul, 2026-12-08):
 * the container log rotates and is capped, so post-hoc diagnosis of a
 * failed run must not depend on it. A trace records the intelligence
 * configuration and every tool outcome — names, success and exit codes
 * only. Tool arguments, tool outputs and message text are never
 * recorded here, so no credential or user content can leak into it.
 */
export interface RunTraceTool {
  name: string;
  success: boolean;
  exitCode?: number | null;
}

export interface RunTrace {
  profile?: string;
  model?: string;
  reasoning?: string;
  tools: RunTraceTool[];
}

/**
 * Aggregate usage over one owner's journaled runs (Settings →
 * Analytics). Every number is counted from the journal itself —
 * durations are the measured finalize durations, never estimates.
 * `averageDurationMs` covers at most the newest MEASURED_SAMPLE runs
 * so the aggregate stays bounded on a large journal.
 */
export interface ChatRunUsageSummary {
  totalRuns: number;
  runningRuns: number;
  completedRuns: number;
  /** failed + cancelled + interrupted. */
  unsuccessfulRuns: number;
  /** completed + unsuccessful: runs that reached a terminal state. */
  finishedRuns: number;
  runsLast30Days: number;
  averageDurationMs: number | null;
  /** How many completed runs carried a measured duration. */
  measuredRuns: number;
  lastRunAt: number | null;
  runsByProfile: Record<string, number>;
}

/**
 * How long an interrupted run stays resumable — and therefore
 * "active" for admission and delivery reconciliation alike. One
 * definition, shared by listInterruptedResumable and the
 * run-concurrency guard's in-flight test.
 */
export const INTERRUPTED_RESUME_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Run admission outcome (run-concurrency guard). "start": the run
 * record has been inserted and the caller proceeds. "attach": the
 * same turn is already recorded — the caller streams that run's
 * journal and starts nothing. "conflict": a different turn's run
 * is active in the conversation — the caller refuses the start
 * and names the active run.
 */
export type RunAdmission =
  | { action: "start" }
  | { action: "attach"; runId: string; traceId: string }
  | { action: "conflict"; runId: string; traceId: string; startedAt: number };

/**
 * The single admission helper every run-starting route goes
 * through (spec §3): decides start / attach / conflict for one
 * client turn and, on "start", inserts the run record inside the
 * same transaction (see ChatRunStore.admitStart). The resume
 * driver and the permission-dispatch notes never pass through
 * here by construction — they write store records directly.
 */
export function admitRun(
  store: ChatRunStore,
  input: {
    runId: string;
    traceId: string;
    conversationId: string;
    tenantId: string;
    userId: string;
    clientRequestId: string | null;
  },
): RunAdmission {
  return store.admitStart(input);
}

export function chatRunsDbFile(): string | undefined {
  const explicit = process.env.ORBA_CHAT_RUNS_DB_FILE?.trim();
  if (explicit) return explicit;
  const projects = process.env.ORBA_PROJECT_DB_FILE?.trim();
  if (projects) return path.join(path.dirname(projects), "orba-chat-runs.sqlite");
  return undefined;
}

export class ChatRunStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_runs (
        run_id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS chat_runs_conversation ON chat_runs (conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS chat_runs_trace ON chat_runs (trace_id);
      CREATE TABLE IF NOT EXISTS run_traces (
        run_id TEXT PRIMARY KEY,
        trace TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    // Older journals predate the finalize-payload column.
    try {
      this.db.exec("ALTER TABLE chat_runs ADD COLUMN result_json TEXT");
    } catch {}
    // Cycle 103: how many times an interrupted run has been resumed.
    try {
      this.db.exec("ALTER TABLE chat_runs ADD COLUMN resume_count INTEGER NOT NULL DEFAULT 0");
    } catch {}
    // Run-concurrency guard (security program): the client-chosen
    // idempotency key of the turn that started the run. Persisted
    // so a client retry of the same turn is recognised as the same
    // turn (admitRun's attach), never as a second execution.
    try {
      this.db.exec("ALTER TABLE chat_runs ADD COLUMN client_request_id TEXT");
    } catch {}
    // A previous process died with runs in flight: those runs are not
    // recoverable (their orchestrator is gone), so record them honestly
    // as interrupted instead of leaving them "running" forever.
    // Cycle 126: permission requests those runs created are NOT
    // expired here — the permission lifecycle is independent of the
    // run lifecycle now (24 h TTL; an approval after the run ends is
    // executed by the resumption dispatcher). Cycle 115 coupled the
    // two, which made every late-run card expire undecided.
    this.db
      .prepare(
        "UPDATE chat_runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'",
      )
      .run(Date.now());
    // The guard's uniqueness backstop, created only AFTER the sweep
    // above: at this point no pre-existing row can still read
    // 'running', so building the index cannot fail on journal
    // history (a journal written by the pre-guard code may hold two
    // same-turn rows from the attempt-10 incident). The index is
    // deliberately scoped to status='running' rows: the resume
    // driver legitimately inserts a NEW running record reusing an
    // interrupted run's client_request_id, and an index over all
    // rows would refuse that insert. Terminal-state dedupe does
    // not need the index — it is decided by admitStart's
    // transactional read, and the index only has to make two
    // CONCURRENT starts of one turn impossible.
    try {
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS chat_runs_client_request_running
        ON chat_runs (tenant_id, user_id, conversation_id, client_request_id)
        WHERE client_request_id IS NOT NULL AND status = 'running';
      `);
    } catch {}
  }

  start(record: {
    runId: string;
    traceId: string;
    conversationId: string;
    tenantId: string;
    userId: string;
    clientRequestId?: string | null;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO chat_runs (run_id, trace_id, conversation_id, tenant_id, user_id, status, text, created_at, updated_at, client_request_id)
         VALUES (?, ?, ?, ?, ?, 'running', '', ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET status = 'running', updated_at = excluded.updated_at`,
      )
      .run(
        record.runId,
        record.traceId,
        record.conversationId,
        record.tenantId,
        record.userId,
        now,
        now,
        record.clientRequestId ?? null,
      );
  }

  /**
   * Run admission (run-concurrency guard; spec:
   * run-concurrency-guard-SPEC.md). The transactional
   * check-and-start behind admitRun(): inside ONE write
   * transaction it decides whether the turn may start, and on
   * "start" the run record is already inserted when this returns —
   * check-and-start is a single conditional operation, never a
   * read followed by a write another request can slip between.
   *
   * Two mechanisms, in order:
   * (a) Idempotent turn identity: a run already recorded under the
   *     same (tenant, user, conversation, clientRequestId) — in
   *     ANY status — means this POST is the same turn arriving
   *     again (client retry, double submit): attach to the newest
   *     such record, start nothing.
   * (b) Single active run per conversation: a DIFFERENT turn's
   *     run still active (per the shared in-flight definition in
   *     admissionDecision) refuses the start as a conflict naming
   *     the active run. No queueing: a queued turn would execute
   *     later against conversation state the user never saw.
   *
   * The partial unique index on running rows is the backstop: if
   * a concurrent start wins it, the INSERT raises a uniqueness
   * error, the transaction rolls back, and the decision is
   * re-read from the journal — attach or conflict, never a 500
   * and never a second execution.
   */
  admitStart(record: {
    runId: string;
    traceId: string;
    conversationId: string;
    tenantId: string;
    userId: string;
    clientRequestId: string | null;
  }): RunAdmission {
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const decision = this.admissionDecision(record);
      if (decision.action !== "start") {
        db.exec("COMMIT");
        return decision;
      }
      const now = Date.now();
      db.prepare(
        `INSERT INTO chat_runs (run_id, trace_id, conversation_id, tenant_id, user_id, status, text, created_at, updated_at, client_request_id)
         VALUES (?, ?, ?, ?, ?, 'running', '', ?, ?, ?)`,
      ).run(
        record.runId,
        record.traceId,
        record.conversationId,
        record.tenantId,
        record.userId,
        now,
        now,
        record.clientRequestId,
      );
      db.exec("COMMIT");
      return { action: "start" };
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) {
        const decision = this.admissionDecision(record);
        if (decision.action !== "start") return decision;
      }
      throw error;
    }
  }

  /**
   * The read-only half of admission, shared by admitStart's
   * transaction and its uniqueness-backstop re-read. "Active"
   * reuses the platform's single in-flight definition (the same
   * one the delivery reconciliation's chatRunInFlight encodes):
   * status 'running', plus an interrupted run the resume driver
   * will re-drive (resume_count = 0, finished within the resume
   * window) — such a run is owned by the resume driver, and a new
   * turn starting beside it would race the resumption.
   */
  private admissionDecision(record: {
    conversationId: string;
    tenantId: string;
    userId: string;
    clientRequestId: string | null;
  }): RunAdmission {
    const { tenantId, userId, conversationId, clientRequestId } = record;
    if (clientRequestId) {
      const same = this.db
        .prepare(
          `SELECT run_id, trace_id FROM chat_runs
           WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? AND client_request_id = ?
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(tenantId, userId, conversationId, clientRequestId) as
        | Record<string, unknown>
        | undefined;
      if (same)
        return { action: "attach", runId: String(same.run_id), traceId: String(same.trace_id) };
    }
    const active = this.db
      .prepare(
        `SELECT run_id, trace_id, created_at FROM chat_runs
         WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?
           AND (status = 'running'
             OR (status = 'interrupted' AND resume_count = 0 AND finished_at IS NOT NULL AND finished_at > ?))
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(tenantId, userId, conversationId, Date.now() - INTERRUPTED_RESUME_WINDOW_MS) as
      | Record<string, unknown>
      | undefined;
    if (active) {
      return {
        action: "conflict",
        runId: String(active.run_id),
        traceId: String(active.trace_id),
        startedAt: Number(active.created_at),
      };
    }
    return { action: "start" };
  }

  appendText(runId: string, delta: string): void {
    if (!delta) return;
    this.db
      .prepare(
        "UPDATE chat_runs SET text = text || ?, updated_at = ? WHERE run_id = ? AND status = 'running'",
      )
      .run(delta, Date.now(), runId);
  }

  /**
   * Record the run's profile at start (cycle 103): a run killed
   * mid-flight never reaches finalize, so without this early write
   * the resume driver cannot know which agent to re-drive it with.
   * Insert-only: a full trace recorded later must not be clobbered,
   * and this early write must not clobber an existing trace either.
   */
  recordProfile(runId: string, profile: string): void {
    const trace: RunTrace = { profile, tools: [] };
    this.db
      .prepare(
        `INSERT INTO run_traces (run_id, trace, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(run_id) DO NOTHING`,
      )
      .run(runId, JSON.stringify(trace), Date.now());
  }

  /**
   * Interrupted runs eligible for exactly one automatic resume:
   * interrupted by a process death, never resumed, and recent
   * (a day-old interruption is history, not work in flight).
   */
  listInterruptedResumable(
    tenantId: string,
    userId: string,
    conversationId: string,
  ): ChatRunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT chat_runs.*, run_traces.trace AS trace_json FROM chat_runs
         LEFT JOIN run_traces ON run_traces.run_id = chat_runs.run_id
         WHERE chat_runs.conversation_id = ? AND chat_runs.tenant_id = ? AND chat_runs.user_id = ?
           AND chat_runs.status = 'interrupted' AND chat_runs.resume_count = 0
           AND chat_runs.finished_at IS NOT NULL AND chat_runs.finished_at > ?
         ORDER BY chat_runs.created_at ASC`,
      )
      .all(
        conversationId,
        tenantId,
        userId,
        Date.now() - INTERRUPTED_RESUME_WINDOW_MS,
      ) as unknown as Record<string, unknown>[];
    return rows.map(toRecord);
  }

  /** Atomically claim the single resume of an interrupted run. */
  claimResume(runId: string): boolean {
    const outcome = this.db
      .prepare(
        "UPDATE chat_runs SET resume_count = resume_count + 1 WHERE run_id = ? AND status = 'interrupted' AND resume_count = 0",
      )
      .run(runId) as { changes?: number };
    return (outcome.changes ?? 0) > 0;
  }

  recordResult(runId: string, result: ChatRunResult): void {
    const bounded: ChatRunResult = {
      ...(typeof result.durationMs === "number" ? { durationMs: result.durationMs } : {}),
      ...(result.narration ? { narration: result.narration.slice(0, 20_000) } : {}),
      ...(result.agentLabel ? { agentLabel: result.agentLabel.slice(0, 200) } : {}),
    };
    this.db
      .prepare("UPDATE chat_runs SET result_json = ? WHERE run_id = ?")
      .run(JSON.stringify(bounded), runId);
  }

  finish(runId: string, status: Exclude<ChatRunStatus, "running">): void {
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE chat_runs SET status = ?, updated_at = ?, finished_at = ? WHERE run_id = ? AND status = 'running'",
      )
      .run(status, now, now, runId);
    // Cycle 126: closing a run no longer expires its undecided
    // permission requests. Cycle 115 bound the card's life to the
    // run's; the audit (cycle126 report §3) showed that coupling is
    // what made late-run, other-conversation and disconnect-window
    // approvals structurally undecidable. Requests now end by
    // decision or by their own 24 h TTL, and a post-run approval
    // takes effect through the resumption dispatcher.
  }

  recordTrace(runId: string, trace: RunTrace): void {
    const bounded: RunTrace = {
      profile: trace.profile,
      model: trace.model,
      reasoning: trace.reasoning,
      tools: trace.tools.slice(0, 500).map((tool) => ({
        name: String(tool.name).slice(0, 120),
        success: tool.success === true,
        ...(tool.exitCode === undefined ? {} : { exitCode: tool.exitCode }),
      })),
    };
    this.db
      .prepare(
        `INSERT INTO run_traces (run_id, trace, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET trace = excluded.trace, updated_at = excluded.updated_at`,
      )
      .run(runId, JSON.stringify(bounded), Date.now());
  }

  /**
   * Unscoped lookup by run id — internal use only. This exists for
   * the cancel endpoint's ownership check (security register
   * Entry 20): the endpoint must learn who a runId belongs to
   * before it may act on it. Every other reader uses the
   * tenant-scoped queries, and this record must never be returned
   * to a caller who has not been verified as its owner.
   */
  getByRunId(runId: string): ChatRunRecord | undefined {
    const row = this.db.prepare("SELECT * FROM chat_runs WHERE run_id = ?").get(runId) as
      | Record<string, unknown>
      | undefined;
    return row ? toRecord(row) : undefined;
  }

  getByTrace(traceId: string, tenantId: string, userId: string): ChatRunRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM chat_runs WHERE trace_id = ? AND tenant_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(traceId, tenantId, userId) as Record<string, unknown> | undefined;
    return row ? toRecord(row) : undefined;
  }

  listForConversation(conversationId: string, tenantId: string, userId: string): ChatRunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT chat_runs.*, run_traces.trace AS trace_json FROM chat_runs
         LEFT JOIN run_traces ON run_traces.run_id = chat_runs.run_id
         WHERE chat_runs.conversation_id = ? AND chat_runs.tenant_id = ? AND chat_runs.user_id = ? ORDER BY chat_runs.created_at ASC`,
      )
      .all(conversationId, tenantId, userId) as unknown as Record<string, unknown>[];
    return rows.map(toRecord);
  }

  /**
   * Count this owner's journaled runs for Settings → Analytics.
   * Status counts and the 30-day window are exact SQL aggregates;
   * durations and profiles are parsed from a bounded newest-first
   * sample of the finalize payloads / traces (see MEASURED_SAMPLE).
   */
  usageSummary(tenantId: string, userId: string, now: number = Date.now()): ChatRunUsageSummary {
    const MEASURED_SAMPLE = 1000;
    const statusRows = this.db
      .prepare(
        "SELECT status, COUNT(*) AS n FROM chat_runs WHERE tenant_id = ? AND user_id = ? GROUP BY status",
      )
      .all(tenantId, userId) as unknown as Array<{ status: string; n: number }>;
    const byStatus = new Map(statusRows.map((row) => [row.status, Number(row.n)]));
    const completedRuns = byStatus.get("completed") ?? 0;
    const unsuccessfulRuns =
      (byStatus.get("failed") ?? 0) +
      (byStatus.get("cancelled") ?? 0) +
      (byStatus.get("interrupted") ?? 0);
    const totalRuns = statusRows.reduce((sum, row) => sum + Number(row.n), 0);

    const windowRow = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM chat_runs WHERE tenant_id = ? AND user_id = ? AND created_at >= ?",
      )
      .get(tenantId, userId, now - 30 * 24 * 60 * 60_000) as { n: number };
    const lastRow = this.db
      .prepare("SELECT MAX(created_at) AS last FROM chat_runs WHERE tenant_id = ? AND user_id = ?")
      .get(tenantId, userId) as { last: number | null };

    const durationRows = this.db
      .prepare(
        `SELECT result_json FROM chat_runs WHERE tenant_id = ? AND user_id = ? AND status = 'completed'
         AND result_json IS NOT NULL ORDER BY created_at DESC LIMIT ?`,
      )
      .all(tenantId, userId, MEASURED_SAMPLE) as unknown as Array<{ result_json: string }>;
    let durationTotal = 0;
    let measuredRuns = 0;
    for (const row of durationRows) {
      const result = parseResult(row.result_json);
      if (result && typeof result.durationMs === "number" && result.durationMs >= 0) {
        durationTotal += result.durationMs;
        measuredRuns += 1;
      }
    }

    const traceRows = this.db
      .prepare(
        `SELECT run_traces.trace AS trace_json FROM run_traces
         JOIN chat_runs ON chat_runs.run_id = run_traces.run_id
         WHERE chat_runs.tenant_id = ? AND chat_runs.user_id = ?
         ORDER BY chat_runs.created_at DESC LIMIT ?`,
      )
      .all(tenantId, userId, MEASURED_SAMPLE) as unknown as Array<{ trace_json: string }>;
    const runsByProfile: Record<string, number> = {};
    for (const row of traceRows) {
      const trace = parseTrace(row.trace_json);
      if (trace?.profile) runsByProfile[trace.profile] = (runsByProfile[trace.profile] ?? 0) + 1;
    }

    return {
      totalRuns,
      runningRuns: byStatus.get("running") ?? 0,
      completedRuns,
      unsuccessfulRuns,
      finishedRuns: completedRuns + unsuccessfulRuns,
      runsLast30Days: Number(windowRow.n),
      averageDurationMs: measuredRuns > 0 ? Math.round(durationTotal / measuredRuns) : null,
      measuredRuns,
      lastRunAt: lastRow.last == null ? null : Number(lastRow.last),
      runsByProfile,
    };
  }
}

function toRecord(row: Record<string, unknown>): ChatRunRecord {
  return {
    runId: String(row.run_id),
    traceId: String(row.trace_id),
    conversationId: String(row.conversation_id),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    status: String(row.status) as ChatRunStatus,
    text: String(row.text ?? ""),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    resumeCount: Number(row.resume_count ?? 0),
    clientRequestId: typeof row.client_request_id === "string" ? row.client_request_id : null,
    ...(typeof row.trace_json === "string" ? { trace: parseTrace(row.trace_json) } : {}),
    ...(typeof row.result_json === "string" ? { result: parseResult(row.result_json) } : {}),
  };
}

function parseResult(json: string): ChatRunResult | undefined {
  try {
    const parsed = JSON.parse(json) as ChatRunResult;
    if (!parsed || typeof parsed !== "object") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function parseTrace(json: string): RunTrace | undefined {
  try {
    const parsed = JSON.parse(json) as RunTrace;
    if (!parsed || !Array.isArray(parsed.tools)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

type StoreCache = Map<string, ChatRunStore>;
const cacheKey = Symbol.for("orba.chatRunStores");
function cache(): StoreCache {
  const g = globalThis as unknown as Record<symbol, StoreCache | undefined>;
  if (!g[cacheKey]) g[cacheKey] = new Map();
  return g[cacheKey] as StoreCache;
}

/**
 * Run-journal state (security register GUARD-JOURNAL-DEGRADE,
 * verdict CHANGE). The journal is the run-concurrency guard's
 * admission ledger, so "no store" has two very different meanings
 * that callers must not conflate:
 *
 * - "unconfigured": no journal file is configured (neither
 *   ORBA_CHAT_RUNS_DB_FILE nor ORBA_PROJECT_DB_FILE set). A
 *   deliberate dev/local configuration; chat turns execute
 *   unguarded, exactly as they did before the guard existed.
 * - "unavailable": a journal file IS configured but the store
 *   failed to construct (disk full, corruption, permissions). A
 *   configured-but-broken mandated control is an integrity
 *   failure: the admission decision point fails closed (503)
 *   rather than silently executing unguarded.
 * - "ready": admission is enforced against the returned store.
 */
export type ChatRunJournalState = "ready" | "unconfigured" | "unavailable";

export type ChatRunStoreResolution =
  | { state: "ready"; store: ChatRunStore }
  | { state: "unconfigured" }
  | { state: "unavailable"; error: unknown };

export function resolveChatRunStore(): ChatRunStoreResolution {
  const file = chatRunsDbFile();
  if (!file) return { state: "unconfigured" };
  const existing = cache().get(file);
  if (existing) return { state: "ready", store: existing };
  try {
    const store = new ChatRunStore(file);
    cache().set(file, store);
    return { state: "ready", store };
  } catch (error) {
    // Never cached: a later call retries construction, so a
    // repaired journal recovers without a process restart.
    return { state: "unavailable", error };
  }
}

export function getChatRunStore(): ChatRunStore | undefined {
  const resolution = resolveChatRunStore();
  if (resolution.state === "ready") return resolution.store;
  if (resolution.state === "unavailable") {
    // Read-side callers (journal folds, usage counts) keep their
    // degrade-to-absent contract, but the failure is surfaced at
    // error level — never the pre-verdict silent swallow. The
    // admission path does not use this accessor; it resolves the
    // tri-state itself and fails closed.
    console.error(
      `[CHAT-RUNS] run journal unavailable (configured but broken): ${resolution.error instanceof Error ? resolution.error.message : String(resolution.error)}`,
    );
  }
  return undefined;
}

/**
 * Startup surfacing for the journal state (called once from
 * instrumentation.register). The deliberately-unconfigured state
 * is legitimate, but it means the mandated duplicate-submission
 * control is off, so it is announced at error level rather than
 * left silent; the configured-but-broken state is announced the
 * same way (the chat route additionally fails closed per turn).
 * The same state is exposed to operators on the Settings →
 * Workspace overview (`usage.runJournal`).
 */
export function reportChatRunJournalStateAtStartup(): ChatRunJournalState {
  const resolution = resolveChatRunStore();
  if (resolution.state === "unconfigured") {
    console.error(
      "[CHAT-RUNS] run journal NOT CONFIGURED: chat turns will execute without duplicate-submission admission. " +
        "Set ORBA_CHAT_RUNS_DB_FILE (or ORBA_PROJECT_DB_FILE) to enable the run-concurrency guard.",
    );
  } else if (resolution.state === "unavailable") {
    console.error(
      `[CHAT-RUNS] run journal configured but UNAVAILABLE: ${resolution.error instanceof Error ? resolution.error.message : String(resolution.error)} New chat turns fail closed with 503 RUN_JOURNAL_UNAVAILABLE until the journal is repaired.`,
    );
  }
  return resolution.state;
}

// --- Live run registry (cancellation) -------------------------------------

const registryKey = Symbol.for("orba.chatRunControllers");
function registry(): Map<string, AbortController> {
  const g = globalThis as unknown as Record<symbol, Map<string, AbortController> | undefined>;
  if (!g[registryKey]) g[registryKey] = new Map();
  return g[registryKey] as Map<string, AbortController>;
}

export function registerRunController(runId: string, controller: AbortController): void {
  registry().set(runId, controller);
}

export function unregisterRunController(runId: string): void {
  registry().delete(runId);
}

export function hasRegisteredRun(runId: string): boolean {
  return registry().has(runId);
}

export function cancelRegisteredRun(runId: string): boolean {
  const controller = registry().get(runId);
  if (!controller) return false;
  controller.abort();
  return true;
}

/**
 * The live abort signal of a registered run, if this process owns
 * it. Delegated execution (lib/delegation) composes this signal
 * into the nested run so stopping the parent run aborts the
 * child's in-flight work too, not just the parent's own stream
 * (Workstream 02: cancellation propagation).
 */
export function getRegisteredRunSignal(runId: string): AbortSignal | undefined {
  return registry().get(runId)?.signal;
}

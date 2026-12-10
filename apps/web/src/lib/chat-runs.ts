import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expirePendingPermissionRequests } from "./permissions-store";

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
    try { this.db.exec("ALTER TABLE chat_runs ADD COLUMN result_json TEXT"); } catch {}
    // Cycle 103: how many times an interrupted run has been resumed.
    try { this.db.exec("ALTER TABLE chat_runs ADD COLUMN resume_count INTEGER NOT NULL DEFAULT 0"); } catch {}
    // A previous process died with runs in flight: those runs are not
    // recoverable (their orchestrator is gone), so record them honestly
    // as interrupted instead of leaving them "running" forever.
    const orphaned = this.db
      .prepare(
        "SELECT tenant_id, user_id, conversation_id FROM chat_runs WHERE status = 'running'",
      )
      .all() as unknown as Array<{ tenant_id: string; user_id: string; conversation_id: string }>;
    this.db
      .prepare("UPDATE chat_runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'")
      .run(Date.now());
    // Cycle 115: an interrupted run is a closed run — its undecided
    // permission cards expire with it (see expireRunPermissions).
    const seen = new Set<string>();
    for (const row of orphaned) {
      const key = `${row.tenant_id}\n${row.user_id}\n${row.conversation_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      expireRunPermissions({
        tenantId: row.tenant_id,
        userId: row.user_id,
        conversationId: row.conversation_id,
      });
    }
  }

  start(record: { runId: string; traceId: string; conversationId: string; tenantId: string; userId: string }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO chat_runs (run_id, trace_id, conversation_id, tenant_id, user_id, status, text, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'running', '', ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET status = 'running', updated_at = excluded.updated_at`,
      )
      .run(record.runId, record.traceId, record.conversationId, record.tenantId, record.userId, now, now);
  }

  appendText(runId: string, delta: string): void {
    if (!delta) return;
    this.db
      .prepare("UPDATE chat_runs SET text = text || ?, updated_at = ? WHERE run_id = ? AND status = 'running'")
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
  listInterruptedResumable(tenantId: string, userId: string, conversationId: string): ChatRunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT chat_runs.*, run_traces.trace AS trace_json FROM chat_runs
         LEFT JOIN run_traces ON run_traces.run_id = chat_runs.run_id
         WHERE chat_runs.conversation_id = ? AND chat_runs.tenant_id = ? AND chat_runs.user_id = ?
           AND chat_runs.status = 'interrupted' AND chat_runs.resume_count = 0
           AND chat_runs.finished_at IS NOT NULL AND chat_runs.finished_at > ?
         ORDER BY chat_runs.created_at ASC`,
      )
      .all(conversationId, tenantId, userId, Date.now() - 24 * 60 * 60_000) as unknown as Record<string, unknown>[];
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
    const before = this.db
      .prepare("SELECT tenant_id, user_id, conversation_id, status FROM chat_runs WHERE run_id = ?")
      .get(runId) as
      | { tenant_id: string; user_id: string; conversation_id: string; status: string }
      | undefined;
    this.db
      .prepare("UPDATE chat_runs SET status = ?, updated_at = ?, finished_at = ? WHERE run_id = ? AND status = 'running'")
      .run(status, now, now, runId);
    // Cycle 115: every run close path funnels through here (both
    // chat-route execution paths, the cancel endpoint, the resume
    // driver) — expiring the run's undecided permission cards here
    // binds them to the run lifecycle in exactly one place.
    if (before && before.status === "running") {
      expireRunPermissions(
        { tenantId: before.tenant_id, userId: before.user_id, conversationId: before.conversation_id },
        runId,
        status,
      );
    }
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

  getByTrace(traceId: string, tenantId: string, userId: string): ChatRunRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM chat_runs WHERE trace_id = ? AND tenant_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1")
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
      (byStatus.get("failed") ?? 0) + (byStatus.get("cancelled") ?? 0) + (byStatus.get("interrupted") ?? 0);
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

/**
 * Cycle 115: expire a closed run's undecided permission requests
 * (lib/permissions-store). Best-effort by design — permission
 * expiry must never break a run close path, and the permission
 * store is simply absent in contexts without a worker state DB.
 */
function expireRunPermissions(
  scope: { tenantId: string; userId: string; conversationId: string },
  runId?: string,
  status?: string,
): void {
  try {
    const expired = expirePendingPermissionRequests(
      { tenantId: scope.tenantId, userId: scope.userId },
      scope.conversationId,
    );
    if (expired.length) {
      const context = runId ? `run=${runId} closed${status ? ` (${status})` : ""}` : "run interrupted";
      console.info(
        `[PERMISSIONS] expired pending request(s) ${expired.join(", ")} conversation=${scope.conversationId} ${context}`,
      );
    }
  } catch {
    // The journal close already happened; a failed expiry is
    // retried by the next run close in the same conversation.
  }
}

type StoreCache = Map<string, ChatRunStore>;
const cacheKey = Symbol.for("orba.chatRunStores");
function cache(): StoreCache {
  const g = globalThis as unknown as Record<symbol, StoreCache | undefined>;
  if (!g[cacheKey]) g[cacheKey] = new Map();
  return g[cacheKey] as StoreCache;
}

export function getChatRunStore(): ChatRunStore | undefined {
  const file = chatRunsDbFile();
  if (!file) return undefined;
  const existing = cache().get(file);
  if (existing) return existing;
  try {
    const store = new ChatRunStore(file);
    cache().set(file, store);
    return store;
  } catch {
    return undefined;
  }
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

export function cancelRegisteredRun(runId: string): boolean {
  const controller = registry().get(runId);
  if (!controller) return false;
  controller.abort();
  return true;
}

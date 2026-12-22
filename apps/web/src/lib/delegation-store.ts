import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/**
 * Durable delegation records (paul, 2026-12-09): every agent-to-
 * agent delegation through the Orba MCP bridge is journaled in the
 * worker state database — who delegated, to which profile, the
 * task, the outcome, the assets produced and the usage (duration,
 * tool calls, images). The journal is the audit trail AND the
 * duplicate-prevention source: a repeated delegation of the same
 * task to the same profile inside one parent run returns the
 * existing record instead of executing twice.
 */

export type DelegationStatus = "running" | "completed" | "failed" | "refused" | "cancelled";

export interface DelegationRecord {
  id: string;
  tenantId: string;
  userId: string;
  conversationId: string;
  parentRunId: string;
  callerProfile: string;
  targetProfile: string;
  taskHash: string;
  task: string;
  status: DelegationStatus;
  resultText: string | null;
  assets: string[];
  toolCalls: number;
  images: number;
  durationMs: number | null;
  error: string | null;
  createdAt: number;
  finishedAt: number | null;
}

export function delegationTaskHash(task: string): string {
  return createHash("sha256").update(task.trim().replace(/\s+/g, " ")).digest("hex");
}

function dbPath(): string | null {
  const path = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  return path?.trim() ? path : null;
}

function open(): DatabaseSync | null {
  const path = dbPath();
  if (!path) return null;
  try {
    const db = new DatabaseSync(path);
    db.exec(
      `CREATE TABLE IF NOT EXISTS delegations (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        parent_run_id TEXT NOT NULL,
        caller_profile TEXT NOT NULL,
        target_profile TEXT NOT NULL,
        task_hash TEXT NOT NULL,
        task TEXT NOT NULL,
        status TEXT NOT NULL,
        result_text TEXT,
        assets TEXT NOT NULL DEFAULT '[]',
        tool_calls INTEGER NOT NULL DEFAULT 0,
        images INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER,
        error TEXT,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      )`,
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS delegations_lookup
       ON delegations (conversation_id, parent_run_id, target_profile, task_hash)`,
    );
    return db;
  } catch {
    return null;
  }
}

interface DelegationRow {
  id: string;
  tenant_id: string;
  user_id: string;
  conversation_id: string;
  parent_run_id: string;
  caller_profile: string;
  target_profile: string;
  task_hash: string;
  task: string;
  status: string;
  result_text: string | null;
  assets: string;
  tool_calls: number;
  images: number;
  duration_ms: number | null;
  error: string | null;
  created_at: number;
  finished_at: number | null;
}

function toRecord(row: DelegationRow): DelegationRecord {
  let assets: string[] = [];
  try {
    const parsed = JSON.parse(row.assets) as unknown;
    if (Array.isArray(parsed)) assets = parsed.filter((a): a is string => typeof a === "string");
  } catch {
    /* keep empty */
  }
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    conversationId: row.conversation_id,
    parentRunId: row.parent_run_id,
    callerProfile: row.caller_profile,
    targetProfile: row.target_profile,
    taskHash: row.task_hash,
    task: row.task,
    status: row.status as DelegationStatus,
    resultText: row.result_text,
    assets,
    toolCalls: row.tool_calls,
    images: row.images,
    durationMs: row.duration_ms,
    error: row.error,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

export function startDelegation(
  record: Omit<
    DelegationRecord,
    | "status"
    | "resultText"
    | "assets"
    | "toolCalls"
    | "images"
    | "durationMs"
    | "error"
    | "finishedAt"
  > & { status?: DelegationStatus },
): boolean {
  const db = open();
  if (!db) return false;
  try {
    db.prepare(
      `INSERT INTO delegations (id, tenant_id, user_id, conversation_id, parent_run_id,
        caller_profile, target_profile, task_hash, task, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.tenantId,
      record.userId,
      record.conversationId,
      record.parentRunId,
      record.callerProfile,
      record.targetProfile,
      record.taskHash,
      record.task.slice(0, 8000),
      record.status ?? "running",
      record.createdAt,
    );
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/**
 * Finish a delegation exactly once. The update applies only
 * while the record is unfinished and not cancelled: a parent run
 * that was stopped marks its children cancelled (see
 * cancelRunningDelegations), and a child that completes late —
 * its execution was detached from the stream that started it —
 * must never resurrect the record into completed/failed over the
 * cancellation. Returns whether the update applied, so the
 * executor can report the journal's verdict instead of its own.
 */
export function finishDelegation(
  id: string,
  patch: {
    status: DelegationStatus;
    resultText?: string;
    assets?: string[];
    toolCalls?: number;
    images?: number;
    durationMs?: number;
    error?: string;
  },
): boolean {
  const db = open();
  if (!db) return false;
  try {
    const outcome = db
      .prepare(
        `UPDATE delegations SET status = ?, result_text = ?, assets = ?, tool_calls = ?,
        images = ?, duration_ms = ?, error = ?, finished_at = ? WHERE id = ?
        AND status != 'cancelled' AND finished_at IS NULL`,
      )
      .run(
        patch.status,
        patch.resultText ? patch.resultText.slice(0, 8000) : null,
        JSON.stringify(patch.assets ?? []),
        patch.toolCalls ?? 0,
        patch.images ?? 0,
        patch.durationMs ?? null,
        patch.error ? patch.error.slice(0, 500) : null,
        Date.now(),
        id,
      ) as { changes?: number };
    return (outcome.changes ?? 0) > 0;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/** One delegation record by id, or null when the journal is
 *  unconfigured / the id is unknown. */
export function getDelegation(id: string): DelegationRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db.prepare("SELECT * FROM delegations WHERE id = ?").get(id) as
      | DelegationRow
      | undefined;
    return row ? toRecord(row) : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * Mark every still-running delegation of one parent run cancelled
 * (Workstream 02: cancellation propagation). Called from the chat
 * runs cancel path when the user stops the parent run; the
 * executor side also receives the parent run's abort signal, and
 * the finishDelegation guard keeps a late child outcome from
 * overwriting these rows. Idempotent: a second call finds no
 * running rows and changes nothing. Returns the number of
 * delegations marked.
 */
export function cancelRunningDelegations(input: {
  tenantId: string;
  userId: string;
  conversationId: string;
  parentRunId: string;
}): number {
  const db = open();
  if (!db) return 0;
  try {
    const outcome = db
      .prepare(
        `UPDATE delegations SET status = 'cancelled', error = ?, finished_at = ?
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?
         AND parent_run_id = ? AND status = 'running'`,
      )
      .run(
        "Cancelled: the parent run was stopped.",
        Date.now(),
        input.tenantId,
        input.userId,
        input.conversationId,
        input.parentRunId,
      ) as { changes?: number };
    return outcome.changes ?? 0;
  } catch {
    return 0;
  } finally {
    db.close();
  }
}

/**
 * The latest delegation for the same parent run, target profile
 * and task — the duplicate-prevention lookup. A "running" record
 * older than the nested-execution cap is stale (its process died
 * with the request) and does not block a fresh attempt.
 */
export function findDelegation(input: {
  conversationId: string;
  parentRunId: string;
  targetProfile: string;
  taskHash: string;
  staleAfterMs?: number;
}): DelegationRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        `SELECT * FROM delegations
       WHERE conversation_id = ? AND parent_run_id = ? AND target_profile = ? AND task_hash = ?
       ORDER BY created_at DESC LIMIT 1`,
      )
      .get(input.conversationId, input.parentRunId, input.targetProfile, input.taskHash) as
      | DelegationRow
      | undefined;
    if (!row) return null;
    const record = toRecord(row);
    const staleAfterMs = input.staleAfterMs ?? 600_000;
    if (record.status === "running" && Date.now() - record.createdAt > staleAfterMs) return null;
    return record;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * Count one owner's journaled delegations for Settings → Analytics.
 * Returns null when the delegation journal is not configured in
 * this deployment, so the UI can say "not recorded" instead of
 * presenting an invented zero.
 */
export function countDelegations(input: {
  tenantId: string;
  userId: string;
}): { total: number; completed: number } | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS completed
         FROM delegations WHERE tenant_id = ? AND user_id = ?`,
      )
      .get(input.tenantId, input.userId) as { total: number; completed: number };
    return { total: Number(row.total), completed: Number(row.completed) };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

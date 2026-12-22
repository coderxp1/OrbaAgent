import { DatabaseSync } from "node:sqlite";

/**
 * Run-join keys for connector jobs (core engine F3, design §3.4).
 *
 * The Supabase connector records (`orba_connector_jobs`,
 * `orba_connector_execution`) carry no run or conversation key:
 * an execution could be attributed to an owner and a moment, but
 * never to the chat run that caused it. Design §3.4 closes that
 * gap with additive nullable keys populated at enqueue time. The
 * schema change itself is a coordinated Supabase migration; this
 * module is the same additive discipline applied to the store
 * this codebase bootstraps itself — the worker state database,
 * `CREATE TABLE IF NOT EXISTS`, no numbered migration — so the
 * join exists from this slice forward without waiting on the
 * migration, and the Supabase columns remain the long-term home
 * the migration will add.
 *
 * A link is recorded only when the enqueueing caller actually
 * knows the run/conversation. Callers that do not (today's tool
 * handlers) record nothing, and the audit read model marks the
 * join for those jobs and their executions as absent — never
 * approximate, never reconstructed from timing.
 */

export interface ConnectorRunLink {
  jobId: string;
  tenantId: string;
  userId: string;
  conversationId: string | null;
  runId: string | null;
  createdAt: number;
}

function dbPath(): string | null {
  const path = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  return path && path.trim() ? path : null;
}

function open(): DatabaseSync | null {
  const path = dbPath();
  if (!path) return null;
  try {
    const db = new DatabaseSync(path);
    db.exec(
      `CREATE TABLE IF NOT EXISTS connector_run_links (
        job_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        conversation_id TEXT,
        run_id TEXT,
        created_at INTEGER NOT NULL
      )`,
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS connector_run_links_run
       ON connector_run_links (tenant_id, user_id, run_id)`,
    );
    return db;
  } catch {
    return null;
  }
}

function rowToLink(row: Record<string, unknown>): ConnectorRunLink {
  return {
    jobId: String(row.job_id),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    conversationId: typeof row.conversation_id === "string" ? row.conversation_id : null,
    runId: typeof row.run_id === "string" ? row.run_id : null,
    createdAt: Number(row.created_at),
  };
}

/**
 * Record the run/conversation a connector job was enqueued for.
 * First writer wins: a job id is server-generated and enqueued
 * exactly once, so a second record for the same id is a duplicate
 * delivery, not new information. Returns false when there is
 * nothing to record (no run and no conversation known) or the
 * journal is not configured — recording a link must never fail
 * the enqueue it annotates.
 */
export function recordConnectorJobRunLink(input: {
  jobId: string;
  tenantId: string;
  userId: string;
  conversationId?: string | null;
  runId?: string | null;
}): boolean {
  const conversationId = input.conversationId?.trim() ? input.conversationId : null;
  const runId = input.runId?.trim() ? input.runId : null;
  if (!conversationId && !runId) return false;
  const db = open();
  if (!db) return false;
  try {
    db.prepare(
      `INSERT OR IGNORE INTO connector_run_links
       (job_id, tenant_id, user_id, conversation_id, run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(input.jobId, input.tenantId, input.userId, conversationId, runId, Date.now());
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

export function getConnectorJobRunLink(jobId: string): ConnectorRunLink | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare("SELECT * FROM connector_run_links WHERE job_id = ?")
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? rowToLink(row) : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/** Links for a set of job ids, scoped to one owner. */
export function listConnectorJobRunLinks(
  identity: { tenantId: string; userId: string },
  jobIds: string[],
): Map<string, ConnectorRunLink> {
  const links = new Map<string, ConnectorRunLink>();
  if (!jobIds.length) return links;
  const db = open();
  if (!db) return links;
  try {
    const placeholders = jobIds.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT * FROM connector_run_links
         WHERE tenant_id = ? AND user_id = ? AND job_id IN (${placeholders})`,
      )
      .all(identity.tenantId, identity.userId, ...jobIds) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const link = rowToLink(row);
      links.set(link.jobId, link);
    }
    return links;
  } catch {
    return links;
  } finally {
    db.close();
  }
}

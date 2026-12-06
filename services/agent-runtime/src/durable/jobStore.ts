import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { JobRecord, JobStatus } from "@orbaagent/shared";

/**
 * Durable, tenant-scoped background job journal.
 *
 * Backs the in-process background executor (jobs/manager.ts). It follows the
 * same patterns as MediaJobStore: its own SQLite file, WAL mode, a
 * per-process `serverInstance`, idempotency keys enforced by a unique index,
 * and orphan marking on open.
 *
 * Lifecycle: QUEUED -> RUNNING (claimed under a lease) -> COMPLETED /
 * FAILED / CANCELLED. QUEUED jobs may be PAUSED and resumed.
 *
 * Restart semantics: a job still RUNNING under a different server instance
 * when the store is opened has an unknown outcome — the process that owned
 * it is gone — so it is marked FAILED with an `interrupted` error and is
 * never silently re-executed, matching the media and plan journals.
 */
export interface BackgroundJobScope {
  tenantId: string;
  userId: string;
}

export interface EnqueueJobInput extends BackgroundJobScope {
  name: string;
  payload?: Record<string, unknown>;
  idempotencyKey?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS background_jobs (
  job_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','WAITING','COMPLETED','FAILED','CANCELLED','PAUSED')),
  progress INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT,
  result_json TEXT,
  error TEXT,
  idempotency_key TEXT,
  server_instance TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS background_jobs_scope ON background_jobs(tenant_id, user_id, created_at);
CREATE INDEX IF NOT EXISTS background_jobs_claim ON background_jobs(status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS background_jobs_idempotency
  ON background_jobs(tenant_id, user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
`;

const TERMINAL: readonly JobStatus[] = ["COMPLETED", "FAILED", "CANCELLED"];

export class BackgroundJobStore {
  private readonly db: DatabaseSync;
  readonly serverInstance: string;

  private constructor(db: DatabaseSync, serverInstance: string) {
    this.db = db;
    this.serverInstance = serverInstance;
  }

  static open(file: string, options: { serverInstance?: string } = {}): BackgroundJobStore {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA busy_timeout=5000");
    db.exec("PRAGMA foreign_keys=ON");
    db.exec(SCHEMA);
    const store = new BackgroundJobStore(db, options.serverInstance ?? `web_${randomUUID()}`);
    store.markOrphansInterrupted();
    return store;
  }

  close() {
    this.db.close();
  }

  private markOrphansInterrupted() {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE background_jobs SET status='FAILED',
           error='interrupted: the process executing this job restarted; its outcome is unknown and it was not re-executed',
           lease_owner=NULL, lease_expires_at=NULL, finished_at=?, updated_at=?
         WHERE status='RUNNING' AND server_instance<>?`,
      )
      .run(now, now, this.serverInstance);
  }

  /**
   * Insert a QUEUED job. With an idempotency key, a duplicate enqueue for
   * the same tenant/user returns the existing job instead of creating a
   * second one.
   */
  enqueue(input: EnqueueJobInput): { job: JobRecord; created: boolean } {
    if (input.idempotencyKey) {
      const existing = this.db
        .prepare(
          "SELECT * FROM background_jobs WHERE tenant_id=? AND user_id=? AND idempotency_key=?",
        )
        .get(input.tenantId, input.userId, input.idempotencyKey) as Row | undefined;
      if (existing) return { job: toRecord(existing), created: false };
    }
    const now = Date.now();
    const jobId = `job_${randomUUID()}`;
    try {
      this.db
        .prepare(
          `INSERT INTO background_jobs (job_id, tenant_id, user_id, name, status, progress,
             payload_json, idempotency_key, server_instance, created_at, updated_at)
           VALUES (?,?,?,?,'QUEUED',0,?,?,?,?,?)`,
        )
        .run(
          jobId,
          input.tenantId,
          input.userId,
          input.name,
          input.payload ? JSON.stringify(input.payload) : null,
          input.idempotencyKey ?? null,
          this.serverInstance,
          now,
          now,
        );
    } catch (err) {
      // Lost a race against a concurrent enqueue with the same key.
      if (input.idempotencyKey) {
        const existing = this.db
          .prepare(
            "SELECT * FROM background_jobs WHERE tenant_id=? AND user_id=? AND idempotency_key=?",
          )
          .get(input.tenantId, input.userId, input.idempotencyKey) as Row | undefined;
        if (existing) return { job: toRecord(existing), created: false };
      }
      throw err;
    }
    return { job: this.get(jobId)!, created: true };
  }

  get(jobId: string): JobRecord | undefined {
    const row = this.db.prepare("SELECT * FROM background_jobs WHERE job_id=?").get(jobId) as
      | Row
      | undefined;
    return row ? toRecord(row) : undefined;
  }

  /** Job visible to its owner only (same tenant AND same user). */
  getForOwner(scope: BackgroundJobScope, jobId: string): JobRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM background_jobs WHERE job_id=? AND tenant_id=? AND user_id=?")
      .get(jobId, scope.tenantId, scope.userId) as Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  listForOwner(scope: BackgroundJobScope, statusFilter?: JobStatus): JobRecord[] {
    const rows = (
      statusFilter
        ? this.db
            .prepare(
              "SELECT * FROM background_jobs WHERE tenant_id=? AND user_id=? AND status=? ORDER BY created_at ASC",
            )
            .all(scope.tenantId, scope.userId, statusFilter)
        : this.db
            .prepare(
              "SELECT * FROM background_jobs WHERE tenant_id=? AND user_id=? ORDER BY created_at ASC",
            )
            .all(scope.tenantId, scope.userId)
    ) as Row[];
    return rows.map(toRecord);
  }

  /**
   * Atomically claim the oldest claimable QUEUED job under a lease. Returns
   * undefined when nothing is claimable. A job whose lease expired without a
   * recorded outcome becomes claimable again only while its owner instance
   * is this one; jobs owned by a dead instance were already failed at open.
   */
  claimNext(leaseMs: number): JobRecord | undefined {
    const now = Date.now();
    const row = this.db
      .prepare(
        `UPDATE background_jobs SET status='RUNNING', lease_owner=?, lease_expires_at=?,
           server_instance=?, started_at=?, updated_at=?
         WHERE job_id = (
           SELECT job_id FROM background_jobs
           WHERE status='QUEUED' OR (status='RUNNING' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?)
           ORDER BY created_at ASC LIMIT 1
         )
         RETURNING *`,
      )
      .get(this.serverInstance, now + leaseMs, this.serverInstance, now, now, now) as
      | Row
      | undefined;
    return row ? toRecord(row) : undefined;
  }

  complete(jobId: string, result?: unknown): JobRecord | undefined {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE background_jobs SET status='COMPLETED', progress=100, result_json=?,
           lease_owner=NULL, lease_expires_at=NULL, finished_at=?, updated_at=?
         WHERE job_id=? AND status='RUNNING'`,
      )
      .run(result === undefined ? null : JSON.stringify(result), now, now, jobId);
    return this.get(jobId);
  }

  fail(jobId: string, error: string): JobRecord | undefined {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE background_jobs SET status='FAILED', error=?,
           lease_owner=NULL, lease_expires_at=NULL, finished_at=?, updated_at=?
         WHERE job_id=? AND status IN ('QUEUED','RUNNING','PAUSED')`,
      )
      .run(error.slice(0, 2000), now, now, jobId);
    return this.get(jobId);
  }

  cancel(jobId: string): JobRecord | undefined {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE background_jobs SET status='CANCELLED',
           lease_owner=NULL, lease_expires_at=NULL, finished_at=?, updated_at=?
         WHERE job_id=? AND status IN ('QUEUED','RUNNING','PAUSED','WAITING')`,
      )
      .run(now, now, jobId);
    return this.get(jobId);
  }

  pause(jobId: string): JobRecord | undefined {
    this.db
      .prepare(
        "UPDATE background_jobs SET status='PAUSED', updated_at=? WHERE job_id=? AND status='QUEUED'",
      )
      .run(Date.now(), jobId);
    return this.get(jobId);
  }

  resume(jobId: string): JobRecord | undefined {
    this.db
      .prepare(
        "UPDATE background_jobs SET status='QUEUED', updated_at=? WHERE job_id=? AND status='PAUSED'",
      )
      .run(Date.now(), jobId);
    return this.get(jobId);
  }

  isTerminal(job: JobRecord): boolean {
    return TERMINAL.includes(job.status);
  }
}

type Row = Record<string, string | number | null>;

function toRecord(row: Row): JobRecord {
  const parse = (raw: string | number | null): unknown => {
    if (raw == null) return undefined;
    try {
      return JSON.parse(String(raw));
    } catch {
      return undefined;
    }
  };
  const record: JobRecord = {
    id: String(row.job_id),
    name: String(row.name),
    status: String(row.status) as JobStatus,
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
    progress: Number(row.progress ?? 0),
  };
  const payload = parse(row.payload_json);
  if (payload !== undefined) record.payload = payload as Record<string, unknown>;
  const result = parse(row.result_json);
  if (result !== undefined) record.result = result;
  if (row.error != null) record.error = String(row.error);
  return record;
}

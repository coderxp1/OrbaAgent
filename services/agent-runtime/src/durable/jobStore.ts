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
  /** Initial status. Scheduler-materialized device jobs enter as
   *  WAITING (bound to a device channel); everything else QUEUED. */
  status?: "QUEUED" | "WAITING";
  /** Execution location (F4): a security property of the job,
   *  never a routing hint. Defaults to "cloud". */
  location?: ScheduleLocation;
  /** Scheduler provenance, for the audit join (F3/F4). */
  scheduleId?: string;
  occurrenceEpoch?: number;
}

/** Where a scheduled job may execute (design §4.4). */
export type ScheduleLocation = "cloud" | "device:browser" | "device:desktop";

/** What happens to occurrences the materializer slept through
 *  (design §4.3). There is no replay-everything policy. */
export type MissedRunPolicy = "skip" | "catch_up_once";

export interface ScheduleRecord {
  id: string;
  tenantId: string;
  userId: string;
  /** 5-field cron, evaluated in `timezone`. */
  cron: string;
  /** IANA timezone name. */
  timezone: string;
  /** BackgroundJob kind/name the occurrence materializes as. */
  jobKind: string;
  /** Stored payload reference (never inline secrets). */
  payloadRef: string;
  payload?: Record<string, unknown>;
  location: ScheduleLocation;
  deviceId?: string;
  missedPolicy: MissedRunPolicy;
  /** Device schedules: how long an occurrence may wait for its
   *  device before it is marked missed. */
  deviceGraceMs: number;
  enabled: boolean;
  nextRunAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface CreateScheduleInput extends BackgroundJobScope {
  id?: string;
  cron: string;
  timezone?: string;
  jobKind: string;
  payload?: Record<string, unknown>;
  payloadRef?: string;
  location?: ScheduleLocation;
  deviceId?: string;
  missedPolicy?: MissedRunPolicy;
  deviceGraceMs?: number;
  enabled?: boolean;
  /** First occurrence epoch (ms); the materializer advances it. */
  nextRunAt: number;
}

export interface MissedOccurrenceRecord {
  scheduleId: string;
  tenantId: string;
  userId: string;
  occurrenceEpoch: number;
  reason: string;
  recordedAt: number;
}

export interface PendingOccurrenceRecord {
  scheduleId: string;
  occurrenceEpoch: number;
  /** When the occurrence matured and began waiting (ms). */
  since: number;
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
CREATE TABLE IF NOT EXISTS schedules (
  schedule_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  job_kind TEXT NOT NULL,
  payload_ref TEXT NOT NULL,
  payload_json TEXT,
  location TEXT NOT NULL DEFAULT 'cloud',
  device_id TEXT,
  missed_policy TEXT NOT NULL DEFAULT 'skip',
  device_grace_ms INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS schedules_due ON schedules(enabled, next_run_at);
CREATE TABLE IF NOT EXISTS schedule_pending_occurrences (
  schedule_id TEXT NOT NULL,
  occurrence_epoch INTEGER NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY (schedule_id, occurrence_epoch)
);
CREATE TABLE IF NOT EXISTS schedule_missed_occurrences (
  schedule_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  occurrence_epoch INTEGER NOT NULL,
  reason TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (schedule_id, occurrence_epoch)
);
`;

/**
 * Additive F4 columns on background_jobs (design §4.5):
 * `location` plus the `schedule_id` / `occurrence_epoch` audit
 * join. CREATE TABLE IF NOT EXISTS does not add columns to a
 * database that predates them, so the bootstrap checks and
 * alters — additive and default-preserving, exactly like the
 * rest of this store's self-migration style.
 */
function migrateJobColumns(db: DatabaseSync) {
  const columns = new Set(
    (db.prepare("PRAGMA table_info(background_jobs)").all() as Array<Record<string, unknown>>).map(
      (row) => String(row.name),
    ),
  );
  if (!columns.has("location")) {
    db.exec("ALTER TABLE background_jobs ADD COLUMN location TEXT NOT NULL DEFAULT 'cloud'");
  }
  if (!columns.has("schedule_id")) {
    db.exec("ALTER TABLE background_jobs ADD COLUMN schedule_id TEXT");
  }
  if (!columns.has("occurrence_epoch")) {
    db.exec("ALTER TABLE background_jobs ADD COLUMN occurrence_epoch INTEGER");
  }
}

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
    migrateJobColumns(db);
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
    return this.insertJob(input);
  }

  private insertJob(input: EnqueueJobInput): { job: JobRecord; created: boolean } {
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
             payload_json, idempotency_key, server_instance, created_at, updated_at,
             location, schedule_id, occurrence_epoch)
           VALUES (?,?,?,?,?,0,?,?,?,?,?,?,?,?)`,
        )
        .run(
          jobId,
          input.tenantId,
          input.userId,
          input.name,
          input.status ?? "QUEUED",
          input.payload ? JSON.stringify(input.payload) : null,
          input.idempotencyKey ?? null,
          this.serverInstance,
          now,
          now,
          input.location ?? "cloud",
          input.scheduleId ?? null,
          input.occurrenceEpoch ?? null,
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

  // ----------------------------------------------------------------
  // Schedules (F4): the materializer's durable state. Schedules,
  // pending (device-waiting) occurrences and the missed-occurrence
  // journal live in this store's database so materialization and
  // the schedule advance commit in ONE transaction (§4.2).
  // ----------------------------------------------------------------

  createSchedule(input: CreateScheduleInput): ScheduleRecord {
    const now = Date.now();
    const id = input.id ?? `sched_${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO schedules (schedule_id, tenant_id, user_id, cron, timezone, job_kind,
           payload_ref, payload_json, location, device_id, missed_policy, device_grace_ms,
           enabled, next_run_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        input.tenantId,
        input.userId,
        input.cron,
        input.timezone ?? "UTC",
        input.jobKind,
        input.payloadRef ?? `sched-payload:${id}`,
        input.payload ? JSON.stringify(input.payload) : null,
        input.location ?? "cloud",
        input.deviceId ?? null,
        input.missedPolicy ?? "skip",
        input.deviceGraceMs ?? 0,
        input.enabled === false ? 0 : 1,
        input.nextRunAt,
        now,
        now,
      );
    return this.getSchedule(id)!;
  }

  getSchedule(scheduleId: string): ScheduleRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM schedules WHERE schedule_id=?")
      .get(scheduleId) as Row | undefined;
    return row ? toScheduleRecord(row) : undefined;
  }

  listSchedulesForOwner(scope: BackgroundJobScope): ScheduleRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM schedules WHERE tenant_id=? AND user_id=? ORDER BY created_at ASC",
      )
      .all(scope.tenantId, scope.userId) as Row[];
    return rows.map(toScheduleRecord);
  }

  listEnabledSchedules(): ScheduleRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM schedules WHERE enabled=1 ORDER BY next_run_at ASC")
      .all() as Row[];
    return rows.map(toScheduleRecord);
  }

  setScheduleEnabled(scheduleId: string, enabled: boolean): ScheduleRecord | undefined {
    this.db
      .prepare("UPDATE schedules SET enabled=?, updated_at=? WHERE schedule_id=?")
      .run(enabled ? 1 : 0, Date.now(), scheduleId);
    return this.getSchedule(scheduleId);
  }

  setScheduleNextRunAt(scheduleId: string, nextRunAt: number): void {
    this.db
      .prepare("UPDATE schedules SET next_run_at=?, updated_at=? WHERE schedule_id=?")
      .run(nextRunAt, Date.now(), scheduleId);
  }

  addPendingOccurrence(scheduleId: string, occurrenceEpoch: number, since: number): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO schedule_pending_occurrences (schedule_id, occurrence_epoch, since) VALUES (?,?,?)",
      )
      .run(scheduleId, occurrenceEpoch, since);
  }

  listPendingOccurrences(scheduleId: string): PendingOccurrenceRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM schedule_pending_occurrences WHERE schedule_id=? ORDER BY occurrence_epoch ASC",
      )
      .all(scheduleId) as Row[];
    return rows.map((row) => ({
      scheduleId: String(row.schedule_id),
      occurrenceEpoch: Number(row.occurrence_epoch),
      since: Number(row.since),
    }));
  }

  removePendingOccurrence(scheduleId: string, occurrenceEpoch: number): void {
    this.db
      .prepare(
        "DELETE FROM schedule_pending_occurrences WHERE schedule_id=? AND occurrence_epoch=?",
      )
      .run(scheduleId, occurrenceEpoch);
  }

  /** Journals a missed occurrence (design §4.3). Idempotent per
   *  (schedule, occurrence): returns false when already journaled. */
  recordMissedOccurrence(input: {
    scheduleId: string;
    tenantId: string;
    userId: string;
    occurrenceEpoch: number;
    reason: string;
  }): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO schedule_missed_occurrences
           (schedule_id, tenant_id, user_id, occurrence_epoch, reason, recorded_at)
         VALUES (?,?,?,?,?,?)`,
      )
      .run(
        input.scheduleId,
        input.tenantId,
        input.userId,
        input.occurrenceEpoch,
        input.reason.slice(0, 500),
        Date.now(),
      );
    return Number(result.changes) > 0;
  }

  listMissedOccurrences(scheduleId: string): MissedOccurrenceRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM schedule_missed_occurrences WHERE schedule_id=? ORDER BY occurrence_epoch ASC",
      )
      .all(scheduleId) as Row[];
    return rows.map((row) => ({
      scheduleId: String(row.schedule_id),
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      occurrenceEpoch: Number(row.occurrence_epoch),
      reason: String(row.reason),
      recordedAt: Number(row.recorded_at),
    }));
  }

  /** Jobs materialized from one schedule, oldest first. */
  listJobsForSchedule(scheduleId: string): JobRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM background_jobs WHERE schedule_id=? ORDER BY created_at ASC")
      .all(scheduleId) as Row[];
    return rows.map(toRecord);
  }

  /**
   * Materialize one occurrence AND advance the schedule in a
   * single transaction (§4.2): a crash between the two would
   * otherwise either lose the occurrence or, on the next tick,
   * re-materialize it — the idempotency key is the second line
   * of defense, this transaction is the first. Optionally clears
   * a pending (device-waiting) occurrence in the same commit.
   */
  materializeScheduledJob(input: {
    schedule: ScheduleRecord;
    occurrenceEpoch: number;
    newNextRunAt: number;
    clearPendingEpoch?: number;
  }): { job: JobRecord; created: boolean } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.insertJob({
        tenantId: input.schedule.tenantId,
        userId: input.schedule.userId,
        name: input.schedule.jobKind,
        payload: input.schedule.payload,
        idempotencyKey: `sched:${input.schedule.id}:${input.occurrenceEpoch}`,
        status: input.schedule.location === "cloud" ? "QUEUED" : "WAITING",
        location: input.schedule.location,
        scheduleId: input.schedule.id,
        occurrenceEpoch: input.occurrenceEpoch,
      });
      this.db
        .prepare("UPDATE schedules SET next_run_at=?, updated_at=? WHERE schedule_id=?")
        .run(input.newNextRunAt, Date.now(), input.schedule.id);
      if (input.clearPendingEpoch !== undefined) {
        this.db
          .prepare(
            "DELETE FROM schedule_pending_occurrences WHERE schedule_id=? AND occurrence_epoch=?",
          )
          .run(input.schedule.id, input.clearPendingEpoch);
      }
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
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

function toScheduleRecord(row: Row): ScheduleRecord {
  const record: ScheduleRecord = {
    id: String(row.schedule_id),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    cron: String(row.cron),
    timezone: String(row.timezone),
    jobKind: String(row.job_kind),
    payloadRef: String(row.payload_ref),
    location: String(row.location ?? "cloud") as ScheduleLocation,
    missedPolicy: String(row.missed_policy ?? "skip") as MissedRunPolicy,
    deviceGraceMs: Number(row.device_grace_ms ?? 0),
    enabled: Number(row.enabled ?? 1) !== 0,
    nextRunAt: Number(row.next_run_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
  if (row.device_id != null) record.deviceId = String(row.device_id);
  if (row.payload_json != null) {
    try {
      record.payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
    } catch {}
  }
  return record;
}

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

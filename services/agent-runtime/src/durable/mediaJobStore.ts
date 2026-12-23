import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Durable, tenant-scoped media job journal.
 *
 * A media job is created the moment a media tool call is accepted by the chat
 * route (before any provider submission) and lives in its own SQLite file so
 * that it survives browser disconnects, web server restarts and worker
 * interruptions. It is deliberately separate from the Projects store
 * (SqliteProjectStore): that store records verified outcomes, this one records
 * the lifecycle of a request so that an outcome can be recovered later.
 *
 * Status model
 *   running      the tool call was accepted and generation is in flight
 *   delivered    the GPU worker pushed the raw artifact through the internal
 *                ingest endpoint; the finalising web process may still be
 *                running (or may have died)
 *   completed    the final artifact is verified and retained in Projects
 *   failed       the tool reported a failure
 *   interrupted  the web process that owned the job restarted before a result
 *                was recorded; the job may still become `delivered`
 */
export type MediaJobStatus = "running" | "delivered" | "completed" | "failed" | "interrupted";
export type MediaJobRecoveryState =
  | "client_connected"
  | "client_disconnected"
  | "server_restarted"
  | "recovered_from_ingest";
export type MediaJobKind = "image" | "video";

export interface MediaJobScope {
  tenantId: string;
  userId: string;
}

export interface MediaJobArtifact {
  url: string;
  sha256?: string;
  bytes?: number;
  mediaType?: string;
}

export interface MediaJobProvenance {
  projectId?: string;
  taskId?: string;
  artifactRecordId?: string;
  artifactCaptureExecutionId?: string;
}

export interface MediaJob extends MediaJobScope {
  jobId: string;
  traceId: string;
  requestId: string | null;
  toolCallId: string;
  conversationId: string | null;
  agentRunId: string | null;
  executionSessionId: string | null;
  toolName: string;
  kind: MediaJobKind;
  provider: string | null;
  model: string | null;
  prompt: string | null;
  arguments: Record<string, unknown>;
  status: MediaJobStatus;
  recoveryState: MediaJobRecoveryState;
  serverInstance: string;
  workerJobId: string | null;
  providerSessionId: string | null;
  /** Provider-reported render progress (0-100), when the provider reports it. */
  progress: number | null;
  rawArtifact: MediaJobArtifact | null;
  artifact: MediaJobArtifact | null;
  verified: boolean;
  retained: boolean;
  finalized: boolean;
  provenance: MediaJobProvenance;
  result: Record<string, unknown> | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
  deliveredAt: number | null;
  completedAt: number | null;
  failedAt: number | null;
}

export interface CreateMediaJobInput extends MediaJobScope {
  traceId: string;
  requestId?: string | null;
  toolCallId: string;
  conversationId?: string | null;
  agentRunId?: string | null;
  executionSessionId?: string | null;
  toolName: string;
  provider?: string | null;
  model?: string | null;
  arguments: Record<string, unknown>;
}

export interface CompleteMediaJobInput {
  artifact: MediaJobArtifact;
  verified: boolean;
  retained: boolean;
  finalized?: boolean;
  provider?: string | null;
  model?: string | null;
  workerJobId?: string | null;
  provenance?: MediaJobProvenance;
  result?: Record<string, unknown> | null;
  /** Provider-measured media duration in seconds, when known (audit use). */
  durationSeconds?: number;
}

/**
 * One audit-grade usage event for a media job. Facts only — timestamps,
 * scopes, provider identifiers, requested parameters, media duration and
 * artifact size. The journal deliberately records NO monetary cost: the
 * providers reachable through these tools do not return a per-render price,
 * so any figure stored here would be invented.
 */
export type MediaJobEventType = "submitted" | "completed" | "failed";

export interface MediaJobEvent {
  eventId: number;
  jobId: string;
  tenantId: string;
  userId: string;
  conversationId: string | null;
  eventType: MediaJobEventType;
  provider: string | null;
  providerSessionId: string | null;
  workerJobId: string | null;
  detail: Record<string, unknown>;
  durationSeconds: number | null;
  artifactBytes: number | null;
  createdAt: number;
}

export interface RecordMediaJobEventInput {
  jobId: string;
  eventType: MediaJobEventType;
  detail?: Record<string, unknown>;
  durationSeconds?: number | null;
  artifactBytes?: number | null;
}

export interface LinkDeliveredInput {
  tenantId: string;
  kind: MediaJobKind;
  workerJobId: string;
  artifact: MediaJobArtifact;
  /** Prompt the worker reports for the delivery; disambiguates concurrent jobs. */
  promptHint?: string | null;
  /** Model the worker reports for the delivery. */
  model?: string | null;
}

/** Keys that must never be journaled (inline image payloads, credentials). */
const DROPPED_ARGUMENT_KEYS = new Set([
  "image_data",
  "image_base64",
  "imageData",
  "logo_data",
  "token",
  "authorization",
  "apiKey",
  "api_key",
]);
const MAX_JOURNALED_STRING = 20_000;

/** Strip inline payloads from tool arguments or results before journaling. */
export function sanitizeForJournal(value: unknown, depth = 0): unknown {
  if (depth > 6) return undefined;
  if (typeof value === "string") {
    if (value.startsWith("data:") && value.length > 256) return "[inline data omitted]";
    return value.length > MAX_JOURNALED_STRING
      ? `${value.slice(0, MAX_JOURNALED_STRING)}\u2026`
      : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => sanitizeForJournal(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (DROPPED_ARGUMENT_KEYS.has(key)) continue;
    const cleaned = sanitizeForJournal(entry, depth + 1);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

export function mediaJobKindForTool(toolName: string): MediaJobKind | undefined {
  if (toolName === "media_video_generate") return "video";
  if (toolName === "media_image_generate") return "image";
  return undefined;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS media_jobs (
  job_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  request_id TEXT,
  tool_call_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  conversation_id TEXT,
  agent_run_id TEXT,
  execution_session_id TEXT,
  tool_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image','video')),
  provider TEXT,
  model TEXT,
  prompt TEXT,
  arguments_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('running','delivered','completed','failed','interrupted')),
  recovery_state TEXT NOT NULL DEFAULT 'client_connected',
  server_instance TEXT NOT NULL,
  worker_job_id TEXT,
  provider_session_id TEXT,
  progress INTEGER,
  raw_artifact_url TEXT,
  raw_sha256 TEXT,
  raw_bytes INTEGER,
  raw_media_type TEXT,
  artifact_url TEXT,
  artifact_sha256 TEXT,
  artifact_bytes INTEGER,
  artifact_media_type TEXT,
  verified INTEGER NOT NULL DEFAULT 0,
  retained INTEGER NOT NULL DEFAULT 0,
  finalized INTEGER NOT NULL DEFAULT 0,
  project_id TEXT,
  task_id TEXT,
  artifact_record_id TEXT,
  capture_execution_id TEXT,
  result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  delivered_at INTEGER,
  completed_at INTEGER,
  failed_at INTEGER,
  recovery_claimed_at INTEGER,
  recovery_claimed_by TEXT,
  last_recovery_attempt_at INTEGER
);
CREATE TABLE IF NOT EXISTS media_job_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  conversation_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN ('submitted','completed','failed')),
  provider TEXT,
  provider_session_id TEXT,
  worker_job_id TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  duration_seconds REAL,
  artifact_bytes INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_job_events_job ON media_job_events(job_id, created_at);
CREATE INDEX IF NOT EXISTS media_job_events_tenant ON media_job_events(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS media_jobs_tenant_trace ON media_jobs(tenant_id, trace_id);
CREATE INDEX IF NOT EXISTS media_jobs_tenant_request ON media_jobs(tenant_id, request_id);
CREATE INDEX IF NOT EXISTS media_jobs_open ON media_jobs(tenant_id, kind, status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS media_jobs_tool_call ON media_jobs(tenant_id, trace_id, tool_call_id);
`;

const OPEN_STATUSES: readonly MediaJobStatus[] = ["running", "interrupted"];
export const MEDIA_PROVIDER = "orba-media-worker";
export const LANGDOCK_VIDEO_PROVIDER = "langdock-heygen";

export class MediaJobStore {
  private readonly db: DatabaseSync;
  readonly serverInstance: string;

  private constructor(db: DatabaseSync, serverInstance: string) {
    this.db = db;
    this.serverInstance = serverInstance;
  }

  /**
   * Open (creating if necessary) the media job journal. Jobs that were still
   * running under a different server instance are marked `interrupted`: the
   * process that owned them is gone, but a later worker delivery can still
   * move them to `delivered`.
   */
  static open(file: string, options: { serverInstance?: string } = {}): MediaJobStore {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA busy_timeout=5000");
    db.exec("PRAGMA foreign_keys=ON");
    db.exec(SCHEMA);
    MediaJobStore.migrate(db);
    const store = new MediaJobStore(db, options.serverInstance ?? `web_${randomUUID()}`);
    store.markOrphansInterrupted();
    return store;
  }

  /**
   * Additive, idempotent schema upgrades for journals created by earlier
   * builds. Historical rows are never rewritten beyond filling columns whose
   * value is unambiguous (the provider is implied by the tool name).
   */
  private static migrate(db: DatabaseSync) {
    const columns = new Set(
      (db.prepare("PRAGMA table_info(media_jobs)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!columns.has("recovery_claimed_at")) {
      db.exec("ALTER TABLE media_jobs ADD COLUMN recovery_claimed_at INTEGER");
    }
    if (!columns.has("recovery_claimed_by")) {
      db.exec("ALTER TABLE media_jobs ADD COLUMN recovery_claimed_by TEXT");
    }
    if (!columns.has("last_recovery_attempt_at")) {
      db.exec("ALTER TABLE media_jobs ADD COLUMN last_recovery_attempt_at INTEGER");
    }
    if (!columns.has("provider_session_id")) {
      db.exec("ALTER TABLE media_jobs ADD COLUMN provider_session_id TEXT");
    }
    if (!columns.has("progress")) {
      db.exec("ALTER TABLE media_jobs ADD COLUMN progress INTEGER");
    }
    db.prepare(
      `UPDATE media_jobs SET provider=? WHERE provider IS NULL AND tool_name IN ('media_image_generate','media_video_generate')`,
    ).run(MEDIA_PROVIDER);
  }

  /**
   * Atomically claim a recoverable job for finalization. Returns true for the
   * single caller that may run the (expensive, side-effecting) pipeline; a
   * claim older than `staleAfterMs` is considered abandoned and can be retaken.
   */
  claimRecovery(jobId: string, staleAfterMs: number, minIntervalMs = 0): boolean {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE media_jobs SET recovery_claimed_at=?, recovery_claimed_by=?, last_recovery_attempt_at=?
         WHERE job_id=? AND (status IN ('delivered','interrupted') OR
           (status='running' AND provider=? AND (worker_job_id IS NOT NULL OR provider_session_id IS NOT NULL)))
           AND (recovery_claimed_at IS NULL OR recovery_claimed_at <= ?)
           AND (?=0 OR last_recovery_attempt_at IS NULL OR last_recovery_attempt_at <= ?)`,
      )
      .run(
        now,
        this.serverInstance,
        now,
        jobId,
        LANGDOCK_VIDEO_PROVIDER,
        now - staleAfterMs,
        minIntervalMs,
        now - minIntervalMs,
      );
    return Number(res.changes) === 1;
  }

  /** Release a claim so a later poll can retry (e.g. bytes not on disk yet). */
  releaseRecoveryClaim(jobId: string) {
    this.db
      .prepare(
        "UPDATE media_jobs SET recovery_claimed_at=NULL, recovery_claimed_by=NULL WHERE job_id=?",
      )
      .run(jobId);
  }

  close() {
    this.db.close();
  }

  private markOrphansInterrupted() {
    this.db
      .prepare(
        `UPDATE media_jobs SET status='interrupted', recovery_state='server_restarted', updated_at=?
         WHERE status='running' AND server_instance<>?`,
      )
      .run(Date.now(), this.serverInstance);
  }

  create(input: CreateMediaJobInput): MediaJob {
    const kind = mediaJobKindForTool(input.toolName);
    if (!kind) throw new Error(`Not a media tool: ${input.toolName}`);
    const now = Date.now();
    const jobId = `mj_${randomUUID()}`;
    const args = (sanitizeForJournal(input.arguments) ?? {}) as Record<string, unknown>;
    const prompt = typeof args.prompt === "string" ? args.prompt.slice(0, 4000) : null;
    const model =
      input.model ?? (typeof args.model === "string" ? (args.model as string) : null) ?? null;
    this.db
      .prepare(
        `INSERT INTO media_jobs (job_id, trace_id, request_id, tool_call_id, tenant_id, user_id,
           conversation_id, agent_run_id, execution_session_id, tool_name, kind, provider, model,
           prompt, arguments_json, status, recovery_state, server_instance, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'running','client_connected',?,?,?)`,
      )
      .run(
        jobId,
        input.traceId,
        input.requestId ?? null,
        input.toolCallId,
        input.tenantId,
        input.userId,
        input.conversationId ?? null,
        input.agentRunId ?? null,
        input.executionSessionId ?? null,
        input.toolName,
        kind,
        input.provider ?? MEDIA_PROVIDER,
        model,
        prompt,
        JSON.stringify(args),
        this.serverInstance,
        now,
        now,
      );
    return this.get(jobId)!;
  }

  get(jobId: string): MediaJob | undefined {
    const row = this.db.prepare("SELECT * FROM media_jobs WHERE job_id=?").get(jobId);
    return row ? toJob(row as Row) : undefined;
  }

  /** Jobs visible to a principal: same tenant AND same user (owner ACL). */
  findForOwner(
    scope: MediaJobScope,
    query: { traceId?: string; requestId?: string; jobId?: string },
  ): MediaJob[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (query.jobId) {
      clauses.push("job_id=?");
      params.push(query.jobId);
    }
    if (query.traceId) {
      clauses.push("trace_id=?");
      params.push(query.traceId);
    }
    if (query.requestId) {
      clauses.push("request_id=?");
      params.push(query.requestId);
    }
    if (clauses.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM media_jobs WHERE tenant_id=? AND user_id=? AND (${clauses.join(" OR ")})
         ORDER BY created_at ASC`,
      )
      .all(scope.tenantId, scope.userId, ...params);
    return (rows as Row[]).map(toJob);
  }

  /** Bind a provider receipt to the exact owned submission, including after restart. */
  recordLangdockVideoSession(scope: MediaJobScope, jobId: string, sessionId: string): boolean {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return false;
    return Boolean(
      this.db
        .prepare(
          `UPDATE media_jobs SET provider_session_id=?, updated_at=?
       WHERE tenant_id=? AND user_id=? AND job_id=? AND provider=? AND kind='video'
         AND status IN ('running','interrupted')
         AND (provider_session_id IS NULL OR provider_session_id=?)`,
        )
        .run(
          sessionId,
          Date.now(),
          scope.tenantId,
          scope.userId,
          jobId,
          LANGDOCK_VIDEO_PROVIDER,
          sessionId,
        ).changes,
    );
  }

  recordLangdockVideoReceipt(scope: MediaJobScope, jobId: string, providerJobId: string): boolean {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(providerJobId)) return false;
    return Boolean(
      this.db
        .prepare(
          `UPDATE media_jobs SET worker_job_id=?, updated_at=?
        WHERE tenant_id=? AND user_id=? AND job_id=? AND provider=? AND kind='video'
          AND status IN ('running','interrupted')
          AND (worker_job_id IS NULL OR worker_job_id=?)`,
        )
        .run(
          providerJobId,
          Date.now(),
          scope.tenantId,
          scope.userId,
          jobId,
          LANGDOCK_VIDEO_PROVIDER,
          providerJobId,
        ).changes,
    );
  }

  /**
   * Record provider-reported render progress (0-100) for an open job.
   * Progress is monotonic: a stale or out-of-order read never moves it
   * backwards. Returns true when the stored value changed.
   */
  recordProgress(jobId: string, progress: number): boolean {
    if (!Number.isFinite(progress)) return false;
    const value = Math.max(0, Math.min(100, Math.round(progress)));
    return Boolean(
      this.db
        .prepare(
          `UPDATE media_jobs SET progress=?, updated_at=?
       WHERE job_id=? AND status IN ('running','interrupted')
         AND (progress IS NULL OR progress<?)`,
        )
        .run(value, Date.now(), jobId, value).changes,
    );
  }

  /**
   * Every open job for one provider, across tenants (background
   * reconciliation scan). Each returned job carries its own tenant/user
   * scope; callers must reconcile it under that scope, never a caller's.
   */
  listOpenByProvider(provider: string): MediaJob[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM media_jobs WHERE provider=? AND status IN ('running','interrupted') ORDER BY created_at ASC, rowid ASC",
      )
      .all(provider);
    return (rows as Row[]).map(toJob);
  }

  /** All jobs a principal owns inside one conversation, oldest first. */
  findForConversation(scope: MediaJobScope, conversationId: string): MediaJob[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM media_jobs WHERE tenant_id=? AND user_id=? AND conversation_id=?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(scope.tenantId, scope.userId, conversationId);
    return (rows as Row[]).map(toJob);
  }

  /** Submissions for one provider inside a tenant since a timestamp (limit accounting). */
  countProviderJobsSince(tenantId: string, provider: string, sinceMs: number): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM media_jobs WHERE tenant_id=? AND provider=? AND created_at>=?",
      )
      .get(tenantId, provider, sinceMs) as { n: number } | undefined;
    return row ? Number(row.n) : 0;
  }

  /**
   * Append an audit usage event for a job. Scope, conversation and provider
   * identifiers are copied from the job row itself, never from caller input,
   * so the audit trail cannot be spoofed by a mismatched caller. Facts only:
   * no cost figures are accepted or stored (see MediaJobEvent).
   */
  recordJobEvent(input: RecordMediaJobEventInput): MediaJobEvent | undefined {
    const job = this.get(input.jobId);
    if (!job) return undefined;
    const detail = (sanitizeForJournal(input.detail ?? {}) ?? {}) as Record<string, unknown>;
    const res = this.db
      .prepare(
        `INSERT INTO media_job_events (job_id, tenant_id, user_id, conversation_id, event_type,
           provider, provider_session_id, worker_job_id, detail_json, duration_seconds,
           artifact_bytes, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        job.jobId,
        job.tenantId,
        job.userId,
        job.conversationId,
        input.eventType,
        job.provider,
        job.providerSessionId,
        job.workerJobId,
        JSON.stringify(detail),
        input.durationSeconds ?? null,
        input.artifactBytes ?? null,
        Date.now(),
      );
    const row = this.db
      .prepare("SELECT * FROM media_job_events WHERE event_id=?")
      .get(Number(res.lastInsertRowid)) as Row | undefined;
    return row ? toJobEvent(row) : undefined;
  }

  /** Audit events for one job, oldest first. */
  listJobEvents(jobId: string): MediaJobEvent[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM media_job_events WHERE job_id=? ORDER BY created_at ASC, event_id ASC",
      )
      .all(jobId);
    return (rows as Row[]).map(toJobEvent);
  }

  /** Audit events inside one tenant since a timestamp (usage reporting). */
  listTenantEventsSince(tenantId: string, sinceMs: number): MediaJobEvent[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM media_job_events WHERE tenant_id=? AND created_at>=? ORDER BY created_at ASC, event_id ASC",
      )
      .all(tenantId, sinceMs);
    return (rows as Row[]).map(toJobEvent);
  }

  markClientDisconnected(traceId: string) {
    this.db
      .prepare(
        `UPDATE media_jobs SET recovery_state='client_disconnected', updated_at=?
         WHERE trace_id=? AND status IN ('running','delivered')`,
      )
      .run(Date.now(), traceId);
  }

  /**
   * Link a worker delivery (internal ingest) to the job it belongs to. The GPU
   * worker executes a single job at a time and the ingest carries the tenant,
   * so the oldest open job of that tenant and kind without a worker job id is
   * the one that produced the artifact. Returns the updated job, if any.
   */
  linkDelivered(input: LinkDeliveredInput): MediaJob | undefined {
    const existing = this.db
      .prepare(
        "SELECT job_id FROM media_jobs WHERE worker_job_id=? AND tenant_id=? AND (provider IS NULL OR provider=?)",
      )
      .get(input.workerJobId, input.tenantId, MEDIA_PROVIDER) as { job_id: string } | undefined;
    if (existing) return this.get(existing.job_id);
    const candidates = this.db
      .prepare(
        `SELECT job_id, prompt FROM media_jobs
         WHERE tenant_id=? AND kind=? AND worker_job_id IS NULL AND (provider IS NULL OR provider=?)
           AND status IN (${OPEN_STATUSES.map(() => "?").join(",")})
         ORDER BY created_at ASC`,
      )
      .all(input.tenantId, input.kind, MEDIA_PROVIDER, ...OPEN_STATUSES) as {
      job_id: string;
      prompt: string | null;
    }[];
    if (candidates.length === 0) return undefined;
    const hint = input.promptHint?.trim().toLowerCase();
    const candidate =
      (hint &&
        candidates.find((c) => {
          const p = c.prompt?.trim().toLowerCase();
          return Boolean(p) && (hint.includes(p as string) || (p as string).includes(hint));
        })) ||
      candidates[0];
    this.db
      .prepare(
        `UPDATE media_jobs SET status='delivered', worker_job_id=?, raw_artifact_url=?, raw_sha256=?,
           raw_bytes=?, raw_media_type=?, delivered_at=?, updated_at=?, model=COALESCE(?, model),
           recovery_state=CASE WHEN recovery_state='server_restarted' THEN 'recovered_from_ingest' ELSE recovery_state END
         WHERE job_id=?`,
      )
      .run(
        input.workerJobId,
        input.artifact.url,
        input.artifact.sha256 ?? null,
        input.artifact.bytes ?? null,
        input.artifact.mediaType ?? null,
        Date.now(),
        Date.now(),
        input.model ?? null,
        candidate.job_id,
      );
    return this.get(candidate.job_id);
  }

  complete(jobId: string, input: CompleteMediaJobInput): MediaJob {
    const now = Date.now();
    const result = input.result
      ? (sanitizeForJournal(input.result) as Record<string, unknown>)
      : null;
    this.db
      .prepare(
        `UPDATE media_jobs SET status='completed', artifact_url=?, artifact_sha256=?, artifact_bytes=?,
           artifact_media_type=?, verified=?, retained=?, finalized=?,
           provider=COALESCE(?, provider), model=COALESCE(?, model),
           worker_job_id=COALESCE(?, worker_job_id),
           project_id=COALESCE(?, project_id), task_id=COALESCE(?, task_id),
           artifact_record_id=COALESCE(?, artifact_record_id),
           capture_execution_id=COALESCE(?, capture_execution_id),
           result_json=COALESCE(?, result_json), error_code=NULL, error_message=NULL,
           completed_at=?, updated_at=?
         WHERE job_id=?`,
      )
      .run(
        input.artifact.url,
        input.artifact.sha256 ?? null,
        input.artifact.bytes ?? null,
        input.artifact.mediaType ?? null,
        input.verified ? 1 : 0,
        input.retained ? 1 : 0,
        input.finalized === false ? 0 : 1,
        input.provider ?? null,
        input.model ?? null,
        input.workerJobId ?? null,
        input.provenance?.projectId ?? null,
        input.provenance?.taskId ?? null,
        input.provenance?.artifactRecordId ?? null,
        input.provenance?.artifactCaptureExecutionId ?? null,
        result ? JSON.stringify(result) : null,
        now,
        now,
        jobId,
      );
    const job = this.get(jobId);
    if (!job) throw new Error("Unknown media job");
    return job;
  }

  fail(jobId: string, error: { code: string; message: string }): MediaJob {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE media_jobs SET status='failed', error_code=?, error_message=?, failed_at=?, updated_at=?
         WHERE job_id=? AND status<>'completed'`,
      )
      .run(error.code.slice(0, 64), error.message.slice(0, 2000), now, now, jobId);
    const job = this.get(jobId);
    if (!job) throw new Error("Unknown media job");
    return job;
  }

  /**
   * Fail a job only while it is still open (running, delivered or
   * interrupted). Returns true when THIS call made the transition, so
   * racing reconcilers can tell who owns the outcome (and its audit
   * event). A completed job is final and is never failed; an already
   * failed job is left exactly as it was first recorded.
   */
  failIfOpen(jobId: string, error: { code: string; message: string }): boolean {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE media_jobs SET status='failed', error_code=?, error_message=?, failed_at=?, updated_at=?
         WHERE job_id=? AND status IN ('running','delivered','interrupted')`,
      )
      .run(error.code.slice(0, 64), error.message.slice(0, 2000), now, now, jobId);
    return Number(res.changes) === 1;
  }

  /** Open jobs for a tenant (used by tests and diagnostics). */
  listOpen(tenantId: string): MediaJob[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM media_jobs WHERE tenant_id=? AND status IN ('running','delivered','interrupted') ORDER BY created_at",
      )
      .all(tenantId);
    return (rows as Row[]).map(toJob);
  }
}

type Row = Record<string, string | number | null>;

function toJobEvent(row: Row): MediaJobEvent {
  const str = (k: string) => (row[k] == null ? null : String(row[k]));
  const num = (k: string) => (row[k] == null ? null : Number(row[k]));
  let detail: Record<string, unknown> = {};
  try {
    detail = JSON.parse(str("detail_json") ?? "{}") as Record<string, unknown>;
  } catch {}
  return {
    eventId: Number(row.event_id),
    jobId: String(row.job_id),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    conversationId: str("conversation_id"),
    eventType: String(row.event_type) as MediaJobEventType,
    provider: str("provider"),
    providerSessionId: str("provider_session_id"),
    workerJobId: str("worker_job_id"),
    detail,
    durationSeconds: num("duration_seconds"),
    artifactBytes: num("artifact_bytes"),
    createdAt: Number(row.created_at),
  };
}

function toJob(row: Row): MediaJob {
  const str = (k: string) => (row[k] == null ? null : String(row[k]));
  const num = (k: string) => (row[k] == null ? null : Number(row[k]));
  const parse = (k: string) => {
    const raw = str(k);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  const artifact = (prefix: "raw" | "artifact"): MediaJobArtifact | null => {
    const url = str(prefix === "raw" ? "raw_artifact_url" : "artifact_url");
    if (!url) return null;
    return {
      url,
      sha256: str(`${prefix}_sha256`) ?? undefined,
      bytes: num(`${prefix}_bytes`) ?? undefined,
      mediaType: str(`${prefix}_media_type`) ?? undefined,
    };
  };
  return {
    jobId: String(row.job_id),
    traceId: String(row.trace_id),
    requestId: str("request_id"),
    toolCallId: String(row.tool_call_id),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    conversationId: str("conversation_id"),
    agentRunId: str("agent_run_id"),
    executionSessionId: str("execution_session_id"),
    toolName: String(row.tool_name),
    kind: String(row.kind) as MediaJobKind,
    provider: str("provider"),
    model: str("model"),
    prompt: str("prompt"),
    arguments: parse("arguments_json") ?? {},
    status: String(row.status) as MediaJobStatus,
    recoveryState: String(row.recovery_state) as MediaJobRecoveryState,
    serverInstance: String(row.server_instance),
    workerJobId: str("worker_job_id"),
    providerSessionId: str("provider_session_id"),
    progress: num("progress"),
    rawArtifact: artifact("raw"),
    artifact: artifact("artifact"),
    verified: Number(row.verified) === 1,
    retained: Number(row.retained) === 1,
    finalized: Number(row.finalized) === 1,
    provenance: {
      projectId: str("project_id") ?? undefined,
      taskId: str("task_id") ?? undefined,
      artifactRecordId: str("artifact_record_id") ?? undefined,
      artifactCaptureExecutionId: str("capture_execution_id") ?? undefined,
    },
    result: parse("result_json"),
    errorCode: str("error_code"),
    errorMessage: str("error_message"),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deliveredAt: num("delivered_at"),
    completedAt: num("completed_at"),
    failedAt: num("failed_at"),
  };
}

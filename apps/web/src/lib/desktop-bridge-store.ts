import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { PERMISSION_REQUEST_TTL_MS } from "./permissions-store";

/**
 * Durable store for the server half of the Desktop computer-use
 * bridge (COMPUTER-USE-DESIGN.md §2, core engine slice 5): the
 * `/api/desktop/bridge/*` route family's tasks, per-step results,
 * device registry and audit journal.
 *
 * The family is deliberately separate from the browser-extension
 * device family (`/api/device/*`): separate tables, separate
 * token prefix, and a `client_type` column on every credential
 * row that the verification path checks explicitly — a desktop
 * task token can never verify as a device credential and vice
 * versa (the extension decision's M3 client-type separation,
 * applied across families). Desktop grants are NOT device grants.
 *
 * Stored in the worker state database beside the permission and
 * router records, in the same self-migrating bootstrap style
 * (`CREATE TABLE IF NOT EXISTS`, no numbered migration). Task
 * tokens are stored only as SHA-256 hashes; the plaintext is
 * returned exactly once, at creation.
 *
 * Every journal row records `location: "desktop"` at the source —
 * the F3 audit read model (audit-read.ts) projects this journal
 * verbatim and never infers a location. Summaries follow the
 * bridge's labels-not-arguments rule: the store keeps the
 * summaries callers hand it and never sees screen content,
 * accessibility text or typed text (the client does not send
 * them; result payloads carry the client's own redacted summary
 * plus its derived data).
 */

export const DESKTOP_BRIDGE_CLIENT_TYPE = "desktop" as const;
/** Task tokens carry this prefix; the extension device family
 *  uses `d1.` tokens, minted and verified by a different store. */
export const DESKTOP_TASK_TOKEN_PREFIX = "dbt_";
/** A task's grant horizon: the F2 task-grant cap (24 h). A task
 *  older than this is expired — its grant is dead and no new
 *  step may be delivered under it. */
export const DESKTOP_TASK_TTL_MS = PERMISSION_REQUEST_TTL_MS;

export type BridgeTaskStatus =
  | "created"
  | "delivered"
  | "running"
  | "parked"
  | "completed"
  | "completed-with-failures"
  | "refused"
  | "failed"
  | "stopped"
  | "revoked"
  | "expired";

/** Terminal states: the task's grant is dead and no step result
 *  can move it again. */
export const BRIDGE_TASK_TERMINAL: ReadonlySet<BridgeTaskStatus> = new Set([
  "completed",
  "completed-with-failures",
  "refused",
  "failed",
  "stopped",
  "revoked",
  "expired",
]);

export interface BridgeDeviceRecord {
  tenantId: string;
  userId: string;
  deviceId: string;
  clientType: string;
  firstSeenAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
}

export interface BridgeTaskStep {
  verb: string;
  args?: Record<string, unknown>;
  idempotencyKey?: string;
}

export interface BridgeTaskRecord {
  taskId: string;
  tenantId: string;
  userId: string;
  conversationId: string;
  runId: string | null;
  deviceId: string;
  profile: string;
  summary: string;
  steps: BridgeTaskStep[];
  /** Scope class per step, derived server-side at creation. */
  stepScopes: string[];
  /** The effective grant scope the task was created under —
   *  never wider than the steps' own scopes. */
  grantScope: string[];
  routeDecisionId: string | null;
  summaryHash: string;
  idempotencyKey: string | null;
  status: BridgeTaskStatus;
  /** Highest step index the client has acknowledged starting. */
  currentStep: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  finishedAt: number | null;
}

export interface BridgeStepResult {
  taskId: string;
  stepIndex: number;
  idempotencyKey: string | null;
  outcome: string;
  summary: string;
  data: unknown;
  /** Accepted after the task's grant horizon passed, for a step
   *  that had already been delivered: the execution genuinely
   *  happened, so the outcome is recorded — marked late, never
   *  treated as fresh authorization. */
  late: boolean;
  createdAt: number;
}

export interface BridgeJournalEntry {
  seq: number;
  tenantId: string;
  userId: string;
  taskId: string | null;
  runId: string | null;
  conversationId: string | null;
  deviceId: string | null;
  actor: "user" | "agent" | "system" | "device";
  kind: string;
  /** Step index within the task, for step-scoped entries. */
  stepIndex: number | null;
  verb: string | null;
  scopeClass: string | null;
  outcome: string | null;
  summary: string;
  detail: string | null;
  idempotencyKey: string | null;
  clientSeq: number | null;
  location: string;
  createdAt: number;
}

export interface ClientJournalEntryInput {
  seq: number;
  kind?: string;
  taskId?: string | null;
  runId?: string | null;
  verb?: string | null;
  scopeClass?: string | null;
  outcome?: string | null;
  summary?: string;
  idempotencyKey?: string | null;
}

type Identity = { tenantId: string; userId: string };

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
      `CREATE TABLE IF NOT EXISTS desktop_bridge_devices (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        client_type TEXT NOT NULL DEFAULT 'desktop',
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        revoked_at INTEGER,
        PRIMARY KEY (tenant_id, user_id, device_id)
      )`,
    );
    db.exec(
      `CREATE TABLE IF NOT EXISTS desktop_bridge_tasks (
        task_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        run_id TEXT,
        device_id TEXT NOT NULL,
        profile TEXT NOT NULL,
        summary TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        step_scopes_json TEXT NOT NULL,
        grant_scope_json TEXT NOT NULL,
        route_decision_id TEXT,
        summary_hash TEXT NOT NULL,
        token_hash TEXT,
        client_type TEXT NOT NULL DEFAULT 'desktop',
        idempotency_key TEXT,
        status TEXT NOT NULL,
        current_step INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        finished_at INTEGER
      )`,
    );
    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS desktop_bridge_tasks_idempotency
       ON desktop_bridge_tasks (tenant_id, user_id, idempotency_key)
       WHERE idempotency_key IS NOT NULL`,
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS desktop_bridge_tasks_lookup
       ON desktop_bridge_tasks (tenant_id, user_id, device_id, status, created_at)`,
    );
    db.exec(
      `CREATE TABLE IF NOT EXISTS desktop_bridge_results (
        task_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        idempotency_key TEXT,
        outcome TEXT NOT NULL,
        summary TEXT NOT NULL,
        data_json TEXT,
        late INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, step_index)
      )`,
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS desktop_bridge_results_idempotency
       ON desktop_bridge_results (tenant_id, user_id, idempotency_key)
       WHERE idempotency_key IS NOT NULL`,
    );
    db.exec(
      `CREATE TABLE IF NOT EXISTS desktop_bridge_journal (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        task_id TEXT,
        run_id TEXT,
        conversation_id TEXT,
        device_id TEXT,
        actor TEXT NOT NULL,
        kind TEXT NOT NULL,
        step_index INTEGER,
        verb TEXT,
        scope_class TEXT,
        outcome TEXT,
        summary TEXT NOT NULL,
        detail TEXT,
        idempotency_key TEXT,
        client_seq INTEGER,
        location TEXT NOT NULL DEFAULT 'desktop',
        created_at INTEGER NOT NULL
      )`,
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS desktop_bridge_journal_lookup
       ON desktop_bridge_journal (tenant_id, user_id, task_id, created_at)`,
    );
    // Client journal summaries sync into the same journal (kind
    // 'client_journal'); the (device, client seq) pair is unique
    // so a re-sent outbox batch is answered from the journal
    // instead of duplicating entries.
    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS desktop_bridge_journal_client_seq
       ON desktop_bridge_journal (tenant_id, user_id, device_id, client_seq)
       WHERE kind = 'client_journal' AND client_seq IS NOT NULL`,
    );
    return db;
  } catch {
    return null;
  }
}

// --- tokens -----------------------------------------------------------------

export function mintTaskToken(): string {
  return DESKTOP_TASK_TOKEN_PREFIX + randomBytes(32).toString("base64url");
}

export function hashTaskToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Verify a presented task token against the stored hash for one
 * task, scoped to an expected client type. The client-type check
 * is explicit and runs before the hash comparison: a credential
 * minted for the device family (or any other client type) can
 * never verify here, whatever its bytes — and a desktop task
 * token presented where a device credential is expected fails
 * that family's own scoped check the same way. Only the hash is
 * ever compared; plaintext tokens are not stored.
 */
export function verifyTaskToken(
  taskId: string,
  presented: string,
  expectedClientType: string = DESKTOP_BRIDGE_CLIENT_TYPE,
): boolean {
  if (typeof presented !== "string" || !presented.startsWith(DESKTOP_TASK_TOKEN_PREFIX)) {
    return false;
  }
  const db = open();
  if (!db) return false;
  try {
    const row = db
      .prepare("SELECT token_hash, client_type FROM desktop_bridge_tasks WHERE task_id = ?")
      .get(taskId) as { token_hash: string | null; client_type: string } | undefined;
    if (!row || !row.token_hash) return false;
    if (row.client_type !== expectedClientType) return false;
    const expected = Buffer.from(row.token_hash, "hex");
    const actual = Buffer.from(hashTaskToken(presented), "hex");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } finally {
    db.close();
  }
}

// --- devices ------------------------------------------------------------------

function rowToDevice(row: Record<string, unknown>): BridgeDeviceRecord {
  return {
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    deviceId: String(row.device_id),
    clientType: String(row.client_type),
    firstSeenAt: Number(row.first_seen_at),
    lastSeenAt: Number(row.last_seen_at),
    revokedAt: typeof row.revoked_at === "number" ? row.revoked_at : null,
  }
}

/**
 * Register (or touch) a desktop client for an identity. The
 * device id is the client's own policy-store id, presented over
 * the account's authenticated session — registration binds it to
 * that identity, and another identity presenting the same id
 * gets its own row (device ids are only meaningful per owner).
 * A revoked device stays revoked: touching it updates nothing.
 */
export function registerDesktopDevice(
  identity: Identity,
  deviceId: string,
  now: number = Date.now(),
): BridgeDeviceRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const existing = getDesktopDevice(db, identity, deviceId);
    if (existing) {
      if (!existing.revokedAt) {
        db.prepare(
          "UPDATE desktop_bridge_devices SET last_seen_at = ? WHERE tenant_id = ? AND user_id = ? AND device_id = ?",
        ).run(now, identity.tenantId, identity.userId, deviceId);
        return { ...existing, lastSeenAt: now };
      }
      return existing;
    }
    db.prepare(
      `INSERT INTO desktop_bridge_devices
       (tenant_id, user_id, device_id, client_type, first_seen_at, last_seen_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    ).run(identity.tenantId, identity.userId, deviceId, DESKTOP_BRIDGE_CLIENT_TYPE, now, now);
    return {
      tenantId: identity.tenantId,
      userId: identity.userId,
      deviceId,
      clientType: DESKTOP_BRIDGE_CLIENT_TYPE,
      firstSeenAt: now,
      lastSeenAt: now,
      revokedAt: null,
    };
  } finally {
    db.close();
  }
}

function getDesktopDevice(
  db: DatabaseSync,
  identity: Identity,
  deviceId: string,
): BridgeDeviceRecord | null {
  const row = db
    .prepare(
      "SELECT * FROM desktop_bridge_devices WHERE tenant_id = ? AND user_id = ? AND device_id = ?",
    )
    .get(identity.tenantId, identity.userId, deviceId) as Record<string, unknown> | undefined;
  return row ? rowToDevice(row) : null;
}

export function findDesktopDevice(identity: Identity, deviceId: string): BridgeDeviceRecord | null {
  const db = open();
  if (!db) return null;
  try {
    return getDesktopDevice(db, identity, deviceId);
  } finally {
    db.close();
  }
}

export function listDesktopDevices(identity: Identity): BridgeDeviceRecord[] {
  const db = open();
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        "SELECT * FROM desktop_bridge_devices WHERE tenant_id = ? AND user_id = ? ORDER BY last_seen_at DESC",
      )
      .all(identity.tenantId, identity.userId) as Array<Record<string, unknown>>;
    return rows.map(rowToDevice);
  } finally {
    db.close();
  }
}

export function revokeDesktopDevice(
  identity: Identity,
  deviceId: string,
  now: number = Date.now(),
): BridgeDeviceRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const existing = getDesktopDevice(db, identity, deviceId);
    if (!existing) return null;
    if (!existing.revokedAt) {
      db.prepare(
        "UPDATE desktop_bridge_devices SET revoked_at = ? WHERE tenant_id = ? AND user_id = ? AND device_id = ?",
      ).run(now, identity.tenantId, identity.userId, deviceId);
      return { ...existing, revokedAt: now };
    }
    return existing;
  } finally {
    db.close();
  }
}

// --- tasks --------------------------------------------------------------------

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function rowToTask(row: Record<string, unknown>): BridgeTaskRecord {
  return {
    taskId: String(row.task_id),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    conversationId: String(row.conversation_id),
    runId: typeof row.run_id === "string" ? row.run_id : null,
    deviceId: String(row.device_id),
    profile: String(row.profile),
    summary: String(row.summary),
    steps: parseJson<BridgeTaskStep[]>(row.steps_json, []),
    stepScopes: parseJson<string[]>(row.step_scopes_json, []),
    grantScope: parseJson<string[]>(row.grant_scope_json, []),
    routeDecisionId: typeof row.route_decision_id === "string" ? row.route_decision_id : null,
    summaryHash: String(row.summary_hash),
    idempotencyKey: typeof row.idempotency_key === "string" ? row.idempotency_key : null,
    status: String(row.status) as BridgeTaskStatus,
    currentStep: Number(row.current_step),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt: Number(row.expires_at),
    finishedAt: typeof row.finished_at === "number" ? row.finished_at : null,
  };
}

export function insertBridgeTask(
  input: Omit<BridgeTaskRecord, "status" | "currentStep" | "updatedAt" | "finishedAt"> & {
    tokenHash: string | null;
  },
): BridgeTaskRecord {
  const db = open();
  if (!db) throw new Error("Desktop bridge store is unavailable.");
  try {
    db.prepare(
      `INSERT INTO desktop_bridge_tasks
       (task_id, tenant_id, user_id, conversation_id, run_id, device_id, profile, summary,
        steps_json, step_scopes_json, grant_scope_json, route_decision_id, summary_hash,
        token_hash, client_type, idempotency_key, status, current_step,
        created_at, updated_at, expires_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', 0, ?, ?, ?, NULL)`,
    ).run(
      input.taskId,
      input.tenantId,
      input.userId,
      input.conversationId,
      input.runId,
      input.deviceId,
      input.profile,
      input.summary,
      JSON.stringify(input.steps),
      JSON.stringify(input.stepScopes),
      JSON.stringify(input.grantScope),
      input.routeDecisionId,
      input.summaryHash,
      input.tokenHash,
      DESKTOP_BRIDGE_CLIENT_TYPE,
      input.idempotencyKey,
      input.createdAt,
      input.createdAt,
      input.expiresAt,
    );
    const created = getBridgeTaskById(db, input.taskId);
    if (!created) throw new Error("Desktop bridge task insert did not persist.");
    return created;
  } finally {
    db.close();
  }
}

function getBridgeTaskById(db: DatabaseSync, taskId: string): BridgeTaskRecord | null {
  const row = db
    .prepare("SELECT * FROM desktop_bridge_tasks WHERE task_id = ?")
    .get(taskId) as Record<string, unknown> | undefined;
  return row ? rowToTask(row) : null;
}

/** A task by id, scoped to its owning identity: another owner's
 *  task id resolves to null, never to a record. */
export function findBridgeTask(identity: Identity, taskId: string): BridgeTaskRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const task = getBridgeTaskById(db, taskId);
    if (!task || task.tenantId !== identity.tenantId || task.userId !== identity.userId) {
      return null;
    }
    return task;
  } finally {
    db.close();
  }
}

export function findBridgeTaskByIdempotencyKey(
  identity: Identity,
  idempotencyKey: string,
): BridgeTaskRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        "SELECT * FROM desktop_bridge_tasks WHERE tenant_id = ? AND user_id = ? AND idempotency_key = ?",
      )
      .get(identity.tenantId, identity.userId, idempotencyKey) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToTask(row) : null;
  } finally {
    db.close();
  }
}

export function listBridgeTasks(
  identity: Identity,
  filter: { deviceId?: string; status?: BridgeTaskStatus; limit?: number } = {},
): BridgeTaskRecord[] {
  const db = open();
  if (!db) return [];
  try {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const clauses = ["tenant_id = ?", "user_id = ?"];
    const params: unknown[] = [identity.tenantId, identity.userId];
    if (filter.deviceId) {
      clauses.push("device_id = ?");
      params.push(filter.deviceId);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const rows = db
      .prepare(
        `SELECT * FROM desktop_bridge_tasks WHERE ${clauses.join(" AND ")}
         ORDER BY created_at ASC LIMIT ?`,
      )
      .all(...(params as never[]), limit) as Array<Record<string, unknown>>;
    return rows.map(rowToTask);
  } finally {
    db.close();
  }
}

/**
 * Move a task to a new status. Terminal states are sticky: once
 * a task is finished/stopped/revoked/expired no transition out
 * is possible, which is what makes "a stopped task accepts no
 * further results and issues no further steps" a store-level
 * property rather than a caller promise. Returns the updated
 * record, or null when the transition was refused.
 */
export function transitionBridgeTask(
  taskId: string,
  status: BridgeTaskStatus,
  now: number = Date.now(),
): BridgeTaskRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const current = getBridgeTaskById(db, taskId);
    if (!current) return null;
    if (BRIDGE_TASK_TERMINAL.has(current.status)) return null;
    const finishedAt = BRIDGE_TASK_TERMINAL.has(status) ? now : null;
    db.prepare(
      "UPDATE desktop_bridge_tasks SET status = ?, updated_at = ?, finished_at = COALESCE(?, finished_at) WHERE task_id = ?",
    ).run(status, now, finishedAt, taskId);
    return getBridgeTaskById(db, taskId);
  } finally {
    db.close();
  }
}

export function setBridgeTaskCurrentStep(
  taskId: string,
  stepIndex: number,
  now: number = Date.now(),
): void {
  const db = open();
  if (!db) return;
  try {
    db.prepare(
      "UPDATE desktop_bridge_tasks SET current_step = MAX(current_step, ?), updated_at = ? WHERE task_id = ?",
    ).run(stepIndex, now, taskId);
  } finally {
    db.close();
  }
}

// --- step results ---------------------------------------------------------------

function rowToResult(row: Record<string, unknown>): BridgeStepResult {
  return {
    taskId: String(row.task_id),
    stepIndex: Number(row.step_index),
    idempotencyKey: typeof row.idempotency_key === "string" ? row.idempotency_key : null,
    outcome: String(row.outcome),
    summary: String(row.summary),
    data: parseJson<unknown>(row.data_json, null),
    late: Number(row.late) === 1,
    createdAt: Number(row.created_at),
  };
}

/**
 * Record one step's outcome. The (task, step) primary key is the
 * exactly-once mechanism: a second submission for the same step
 * inserts nothing and returns the recorded outcome as a
 * duplicate — the execution is never repeated or double-counted
 * server-side, mirroring the client's own idempotency ledger.
 */
export function recordStepResult(
  input: Omit<BridgeStepResult, "createdAt"> & { tenantId: string; userId: string },
  now: number = Date.now(),
): { recorded: boolean; result: BridgeStepResult } {
  const db = open();
  if (!db) throw new Error("Desktop bridge store is unavailable.");
  try {
    const existing = getStepResult(db, input.taskId, input.stepIndex);
    if (existing) return { recorded: false, result: existing };
    db.prepare(
      `INSERT INTO desktop_bridge_results
       (task_id, step_index, tenant_id, user_id, idempotency_key, outcome, summary, data_json, late, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.taskId,
      input.stepIndex,
      input.tenantId,
      input.userId,
      input.idempotencyKey,
      input.outcome,
      input.summary,
      input.data === undefined ? null : JSON.stringify(input.data),
      input.late ? 1 : 0,
      now,
    );
    const result = getStepResult(db, input.taskId, input.stepIndex);
    if (!result) throw new Error("Desktop bridge result insert did not persist.");
    return { recorded: true, result };
  } finally {
    db.close();
  }
}

function getStepResult(
  db: DatabaseSync,
  taskId: string,
  stepIndex: number,
): BridgeStepResult | null {
  const row = db
    .prepare("SELECT * FROM desktop_bridge_results WHERE task_id = ? AND step_index = ?")
    .get(taskId, stepIndex) as Record<string, unknown> | undefined;
  return row ? rowToResult(row) : null;
}

export function findStepResult(taskId: string, stepIndex: number): BridgeStepResult | null {
  const db = open();
  if (!db) return null;
  try {
    return getStepResult(db, taskId, stepIndex);
  } finally {
    db.close();
  }
}

export function findStepResultByIdempotencyKey(
  identity: Identity,
  idempotencyKey: string,
): BridgeStepResult | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        "SELECT * FROM desktop_bridge_results WHERE tenant_id = ? AND user_id = ? AND idempotency_key = ? ORDER BY created_at ASC LIMIT 1",
      )
      .get(identity.tenantId, identity.userId, idempotencyKey) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToResult(row) : null;
  } finally {
    db.close();
  }
}

export function listStepResults(taskId: string): BridgeStepResult[] {
  const db = open();
  if (!db) return [];
  try {
    const rows = db
      .prepare("SELECT * FROM desktop_bridge_results WHERE task_id = ? ORDER BY step_index ASC")
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map(rowToResult);
  } finally {
    db.close();
  }
}

// --- journal ----------------------------------------------------------------------

export function appendBridgeJournal(
  input: Omit<BridgeJournalEntry, "seq" | "location" | "createdAt"> & {
    location?: string;
    createdAt?: number;
  },
): void {
  const db = open();
  if (!db) return;
  try {
    db.prepare(
      `INSERT INTO desktop_bridge_journal
       (tenant_id, user_id, task_id, run_id, conversation_id, device_id, actor, kind,
        step_index, verb, scope_class, outcome, summary, detail, idempotency_key, client_seq, location, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.tenantId,
      input.userId,
      input.taskId,
      input.runId,
      input.conversationId,
      input.deviceId,
      input.actor,
      input.kind,
      input.stepIndex,
      input.verb,
      input.scopeClass,
      input.outcome,
      input.summary,
      input.detail,
      input.idempotencyKey,
      input.clientSeq,
      input.location ?? "desktop",
      input.createdAt ?? Date.now(),
    );
  } catch {
    // Journaling is evidence, not a gate: a journal write failure
    // must never take the bridge down. (The store's own tests pin
    // the happy path; operational loss would surface as missing
    // audit rows, not as a broken task channel.)
  } finally {
    db.close();
  }
}

function rowToJournal(row: Record<string, unknown>): BridgeJournalEntry {
  return {
    seq: Number(row.seq),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    taskId: typeof row.task_id === "string" ? row.task_id : null,
    runId: typeof row.run_id === "string" ? row.run_id : null,
    conversationId: typeof row.conversation_id === "string" ? row.conversation_id : null,
    deviceId: typeof row.device_id === "string" ? row.device_id : null,
    actor: String(row.actor) as BridgeJournalEntry["actor"],
    kind: String(row.kind),
    stepIndex: typeof row.step_index === "number" ? row.step_index : null,
    verb: typeof row.verb === "string" ? row.verb : null,
    scopeClass: typeof row.scope_class === "string" ? row.scope_class : null,
    outcome: typeof row.outcome === "string" ? row.outcome : null,
    summary: String(row.summary),
    detail: typeof row.detail === "string" ? row.detail : null,
    idempotencyKey: typeof row.idempotency_key === "string" ? row.idempotency_key : null,
    clientSeq: typeof row.client_seq === "number" ? row.client_seq : null,
    location: String(row.location),
    createdAt: Number(row.created_at),
  };
}

export function listBridgeJournal(
  identity: Identity,
  filter: { taskId?: string; kind?: string; limit?: number } = {},
): BridgeJournalEntry[] {
  const db = open();
  if (!db) return [];
  try {
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const clauses = ["tenant_id = ?", "user_id = ?"];
    const params: unknown[] = [identity.tenantId, identity.userId];
    if (filter.taskId) {
      clauses.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.kind) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    const rows = db
      .prepare(
        `SELECT * FROM desktop_bridge_journal WHERE ${clauses.join(" AND ")}
         ORDER BY seq ASC LIMIT ?`,
      )
      .all(...(params as never[]), limit) as Array<Record<string, unknown>>;
    return rows.map(rowToJournal);
  } finally {
    db.close();
  }
}

/** Whether a journal entry of this kind already exists for one
 *  step of a task — the ack duplicate check. */
export function hasBridgeJournalEntry(
  identity: Identity,
  taskId: string,
  kind: string,
  stepIndex: number,
): boolean {
  const db = open();
  if (!db) return false;
  try {
    const row = db
      .prepare(
        "SELECT seq FROM desktop_bridge_journal WHERE tenant_id = ? AND user_id = ? AND task_id = ? AND kind = ? AND step_index = ? LIMIT 1",
      )
      .get(identity.tenantId, identity.userId, taskId, kind, stepIndex) as
      | Record<string, unknown>
      | undefined;
    return Boolean(row);
  } finally {
    db.close();
  }
}

/**
 * Ingest the client's synced journal summaries (the client's
 * outbox projection; design §7). Each entry is stored once, keyed
 * by (device, client seq): a re-sent batch — the client retries
 * until the sync is acknowledged — is answered from the journal,
 * never duplicated. The client's entries arrive labelled
 * location "local" (its own machine); the server journal records
 * them under this family's location, "desktop", which is the
 * same fact in the platform's vocabulary (F3 §3.2).
 */
export function recordClientJournalEntries(
  identity: Identity,
  deviceId: string,
  entries: ClientJournalEntryInput[],
  now: number = Date.now(),
): { accepted: number; duplicates: number } {
  const db = open();
  if (!db) return { accepted: 0, duplicates: 0 };
  let accepted = 0;
  let duplicates = 0;
  try {
    const insert = db.prepare(
      `INSERT OR IGNORE INTO desktop_bridge_journal
       (tenant_id, user_id, task_id, run_id, conversation_id, device_id, actor, kind,
        verb, scope_class, outcome, summary, detail, idempotency_key, client_seq, location, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'device', 'client_journal', ?, ?, ?, ?, ?, ?, ?, 'desktop', ?)`,
    );
    for (const entry of entries) {
      if (typeof entry?.seq !== "number" || !Number.isInteger(entry.seq) || entry.seq < 0) {
        continue;
      }
      const outcome = insert.run(
        identity.tenantId,
        identity.userId,
        entry.taskId ?? null,
        entry.runId ?? null,
        null,
        deviceId,
        entry.verb ?? null,
        entry.scopeClass ?? null,
        entry.outcome ?? null,
        typeof entry.summary === "string" ? entry.summary.slice(0, 600) : "",
        typeof entry.kind === "string" ? `client kind: ${entry.kind}` : null,
        entry.idempotencyKey ?? null,
        entry.seq,
        now,
      ) as { changes?: number };
      if ((outcome.changes ?? 0) > 0) accepted += 1;
      else duplicates += 1;
    }
    return { accepted, duplicates };
  } finally {
    db.close();
  }
}

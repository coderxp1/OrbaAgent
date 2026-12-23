import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/**
 * Durable pending social intents (blueprint §1, Workstream B).
 *
 * When a chat task is blocked because a social platform account
 * is not connected, the task must not die with a generic failure
 * string: the connect card is raised in the conversation, the
 * user completes OAuth, and the original task resumes. This store
 * is the durable record that makes that possible — the social
 * analogue of a permission_requests row (permissions-store.ts),
 * following the same patterns: worker state DB, lazy TTL expiry,
 * join-on-create (cycle 127), and exactly-once consumption via a
 * single conditional UPDATE (cycle 126).
 *
 * An intent is a checkpoint of a blocked task, not a display
 * string: it stores the full task reference so the resumption
 * dispatcher (social-resumption, a later slice) can re-dispatch
 * the original assignment after authorization, exactly once.
 * This module is the data layer only — no UI, no Composio calls.
 */

/** The nine mandatory §1 platforms (Composio toolkit slugs). */
export const SOCIAL_PLATFORMS = [
  "instagram",
  "facebook",
  "tiktok",
  "youtube",
  "linkedin",
  "x",
  "pinterest",
  "threads",
  "reddit",
] as const;

export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

/** What the blocked task needs the connection for. "publish" is
 *  the §1 v1 case; "read" is reserved for analytics-first flows. */
export type SocialOperationClass = "publish" | "read";

export type SocialIntentStatus = "pending" | "consumed" | "expired" | "cancelled";

/**
 * Resumption dispatch state for a consumed intent (slice 3,
 * SOCIAL-DESIGN §2.4 — the permission store's R4 vocabulary
 * applied to social intents). Null until the resumption
 * dispatcher claims the intent; then exactly one terminal
 * state:
 * - "dispatched": the stored task was re-dispatched once and
 *   the publish path returned a definite outcome (the outcome
 *   text says what that was — including "nothing was posted"
 *   answers like a scoped deny).
 * - "failed": the dispatch could not be carried out at all
 *   (stored publish arguments gone, connector service
 *   unavailable) — a definite pre-execution failure.
 * - "unknown": the dispatch's outcome is unknowable (the
 *   process died mid-dispatch). Never auto-retried: at-most-
 *   once with a truthful unknown beats silent duplicates.
 */
export type SocialIntentDispatchStatus = "claimed" | "dispatched" | "failed" | "unknown";

/**
 * How long a pending intent stays actionable. 24 h matches
 * PERMISSION_REQUEST_TTL_MS (cycle 126, R3) so an intent and the
 * run that raised it age out together. Expiry never authorizes
 * anything: a stale row becomes "expired", a late consume is
 * refused, and the blocked task is reported as interrupted.
 */
export const SOCIAL_INTENT_TTL_MS = 24 * 60 * 60_000;

/**
 * The original task reference an intent stands for. Stored
 * untruncated as JSON (cycle 126, R2: a card about text is not a
 * checkpoint of an operation). `summary` is the human-readable
 * description shown on the connect card; the ids are what the
 * resumption dispatcher uses to re-dispatch the task.
 */
export interface SocialTaskRef {
  runId: string | null;
  toolCallId: string | null;
  summary: string;
  /** Reference to the stored publish arguments for the blocked
   *  task (e.g. a permission payload id), when the caller has
   *  one. Never the arguments themselves inlined by convention —
   *  the dispatcher resolves the reference through the owning
   *  store, so this record stays small and single-purpose. */
  publishArgsRef: string | null;
}

export interface SocialIntentRecord {
  id: string;
  tenantId: string;
  userId: string;
  conversationId: string;
  platform: SocialPlatform;
  operationClass: SocialOperationClass;
  taskRefJson: string;
  /** The connected account the intent was raised for, when the
   *  blocker is a known account (re-authorization); null when any
   *  account for the platform would satisfy the task. */
  accountId: string | null;
  status: SocialIntentStatus;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
  /** The account that actually satisfied the intent, stamped by
   *  the consume claim. */
  consumedAccountId: string | null;
  /** Resumption dispatch state (slice 3): null until the
   *  dispatcher claims this consumed intent. */
  dispatchStatus: SocialIntentDispatchStatus | null;
  /** The journaled dispatch outcome text (what the platform
   *  note in the conversation says). */
  dispatchOutcome: string | null;
  /** When the dispatcher claimed the intent. */
  dispatchAt: number | null;
}

interface Identity {
  tenantId: string;
  userId: string;
}

export function socialIntentTaskRef(record: SocialIntentRecord): SocialTaskRef | null {
  try {
    const parsed = JSON.parse(record.taskRefJson) as SocialTaskRef;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.summary !== "string") return null;
    const nullable = (value: unknown): value is string | null =>
      value === null || value === undefined || typeof value === "string";
    if (
      !nullable(parsed.runId) ||
      !nullable(parsed.toolCallId) ||
      !nullable(parsed.publishArgsRef)
    ) {
      return null;
    }
    return {
      runId: parsed.runId ?? null,
      toolCallId: parsed.toolCallId ?? null,
      summary: parsed.summary,
      publishArgsRef: parsed.publishArgsRef ?? null,
    };
  } catch {
    return null;
  }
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
      `CREATE TABLE IF NOT EXISTS social_pending_intents (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        operation_class TEXT NOT NULL,
        task_ref_json TEXT NOT NULL,
        account_id TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        consumed_at INTEGER,
        consumed_account_id TEXT
      )`,
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS social_pending_intents_lookup
       ON social_pending_intents (tenant_id, user_id, conversation_id, status, created_at)`,
    );
    // Slice 3: the resumption dispatch state (§2.4). Additive,
    // in the ALTER style permissions-store.ts uses for its
    // cycle-126 dispatch columns.
    try {
      db.exec("ALTER TABLE social_pending_intents ADD COLUMN dispatch_status TEXT");
    } catch {}
    try {
      db.exec("ALTER TABLE social_pending_intents ADD COLUMN dispatch_outcome TEXT");
    } catch {}
    try {
      db.exec("ALTER TABLE social_pending_intents ADD COLUMN dispatch_at INTEGER");
    } catch {}
    return db;
  } catch {
    return null;
  }
}

function rowToRecord(row: Record<string, unknown>): SocialIntentRecord {
  const createdAt = Number(row.created_at);
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    conversationId: String(row.conversation_id),
    platform: String(row.platform) as SocialPlatform,
    operationClass: String(row.operation_class) as SocialOperationClass,
    taskRefJson: String(row.task_ref_json),
    accountId: typeof row.account_id === "string" ? row.account_id : null,
    status: String(row.status) as SocialIntentStatus,
    createdAt,
    expiresAt: createdAt + SOCIAL_INTENT_TTL_MS,
    consumedAt:
      row.consumed_at === null || row.consumed_at === undefined ? null : Number(row.consumed_at),
    consumedAccountId: typeof row.consumed_account_id === "string" ? row.consumed_account_id : null,
    dispatchStatus:
      typeof row.dispatch_status === "string"
        ? (row.dispatch_status as SocialIntentDispatchStatus)
        : null,
    dispatchOutcome: typeof row.dispatch_outcome === "string" ? row.dispatch_outcome : null,
    dispatchAt:
      row.dispatch_at === null || row.dispatch_at === undefined ? null : Number(row.dispatch_at),
  };
}

/**
 * TTL expiry: pending rows older than SOCIAL_INTENT_TTL_MS become
 * "expired". Applied lazily at the start of reads, creates and
 * consume attempts so a stale row is never presented as
 * actionable and never consumed. Returns the rows this call
 * transitioned.
 */
function expireStaleRows(db: DatabaseSync, identity: Identity, now: number): SocialIntentRecord[] {
  const cutoff = now - SOCIAL_INTENT_TTL_MS;
  const rows = db
    .prepare(
      `SELECT * FROM social_pending_intents
       WHERE tenant_id = ? AND user_id = ? AND status = 'pending' AND created_at <= ?`,
    )
    .all(identity.tenantId, identity.userId, cutoff) as Array<Record<string, unknown>>;
  if (!rows.length) return [];
  db.prepare(
    `UPDATE social_pending_intents SET status = 'expired'
     WHERE tenant_id = ? AND user_id = ? AND status = 'pending' AND created_at <= ?`,
  ).run(identity.tenantId, identity.userId, cutoff);
  return rows.map((row) => ({ ...rowToRecord(row), status: "expired" as SocialIntentStatus }));
}

/** Expire one identity's stale pending intents and return the
 *  records that transitioned (empty when nothing was stale). */
export function expireStaleSocialIntents(
  identity: Identity,
  filter: { conversationId?: string } = {},
): SocialIntentRecord[] {
  const db = open();
  if (!db) return [];
  try {
    const expired = expireStaleRows(db, identity, Date.now());
    return filter.conversationId
      ? expired.filter((record) => record.conversationId === filter.conversationId)
      : expired;
  } finally {
    db.close();
  }
}

function assertPlatform(platform: string): asserts platform is SocialPlatform {
  if (!(SOCIAL_PLATFORMS as readonly string[]).includes(platform)) {
    throw new TypeError(`Unknown social platform: ${platform}`);
  }
}

function assertOperationClass(value: string): asserts value is SocialOperationClass {
  if (value !== "publish" && value !== "read") {
    throw new TypeError(`Unknown social operation class: ${value}`);
  }
}

/**
 * Finds the pending intent a re-issued blocked call must JOIN
 * instead of duplicating (cycle 127, applied to intents): same
 * owner, same conversation, same platform, same operation class,
 * still pending. The oldest matching row wins — it is the card
 * the user has been looking at. Consumed, cancelled and expired
 * rows are never joined.
 */
export function findPendingSocialIntent(
  identity: Identity,
  filter: {
    conversationId: string;
    platform: SocialPlatform;
    operationClass: SocialOperationClass;
  },
): SocialIntentRecord | null {
  const db = open();
  if (!db) return null;
  try {
    expireStaleRows(db, identity, Date.now());
    const row = db
      .prepare(
        `SELECT * FROM social_pending_intents
         WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? AND platform = ? AND operation_class = ?
           AND status = 'pending'
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(
        identity.tenantId,
        identity.userId,
        filter.conversationId,
        filter.platform,
        filter.operationClass,
      ) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  } finally {
    db.close();
  }
}

/**
 * Creates a pending intent for a task blocked on a missing
 * connection — or returns the identical pending intent that
 * already exists (join semantics, see findPendingSocialIntent),
 * so the user never faces two connect cards for one block.
 */
export function createSocialIntent(input: {
  identity: Identity;
  conversationId: string;
  platform: SocialPlatform;
  operationClass: SocialOperationClass;
  taskRef: SocialTaskRef;
  accountId?: string | null;
}): SocialIntentRecord {
  assertPlatform(input.platform);
  assertOperationClass(input.operationClass);
  const createdAt = Date.now();
  const taskRef: SocialTaskRef = {
    runId: input.taskRef.runId ?? null,
    toolCallId: input.taskRef.toolCallId ?? null,
    summary: input.taskRef.summary,
    publishArgsRef: input.taskRef.publishArgsRef ?? null,
  };
  const record: SocialIntentRecord = {
    id: `socint_${randomUUID()}`,
    tenantId: input.identity.tenantId,
    userId: input.identity.userId,
    conversationId: input.conversationId,
    platform: input.platform,
    operationClass: input.operationClass,
    taskRefJson: JSON.stringify(taskRef),
    accountId: input.accountId ?? null,
    status: "pending",
    createdAt,
    expiresAt: createdAt + SOCIAL_INTENT_TTL_MS,
    consumedAt: null,
    consumedAccountId: null,
    dispatchStatus: null,
    dispatchOutcome: null,
    dispatchAt: null,
  };
  const db = open();
  if (!db) return record;
  try {
    expireStaleRows(db, input.identity, createdAt);
    const existing = db
      .prepare(
        `SELECT * FROM social_pending_intents
         WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? AND platform = ? AND operation_class = ?
           AND status = 'pending'
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(
        record.tenantId,
        record.userId,
        record.conversationId,
        record.platform,
        record.operationClass,
      ) as Record<string, unknown> | undefined;
    if (existing) return rowToRecord(existing);
    db.prepare(
      `INSERT INTO social_pending_intents
       (id, tenant_id, user_id, conversation_id, platform, operation_class, task_ref_json, account_id, status, created_at, consumed_at, consumed_account_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)`,
    ).run(
      record.id,
      record.tenantId,
      record.userId,
      record.conversationId,
      record.platform,
      record.operationClass,
      record.taskRefJson,
      record.accountId,
      record.createdAt,
    );
    return record;
  } finally {
    db.close();
  }
}

export function getSocialIntent(identity: Identity, id: string): SocialIntentRecord | null {
  const db = open();
  if (!db) return null;
  try {
    expireStaleRows(db, identity, Date.now());
    const row = db
      .prepare(
        "SELECT * FROM social_pending_intents WHERE tenant_id = ? AND user_id = ? AND id = ?",
      )
      .get(identity.tenantId, identity.userId, id) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  } finally {
    db.close();
  }
}

export function listSocialIntents(
  identity: Identity,
  filter: { conversationId?: string; status?: SocialIntentStatus; limit?: number } = {},
): SocialIntentRecord[] {
  const db = open();
  if (!db) return [];
  try {
    expireStaleRows(db, identity, Date.now());
    const limit = Math.min(Math.max(filter.limit ?? 30, 1), 100);
    const clauses = ["tenant_id = ?", "user_id = ?"];
    const params: Array<string | number> = [identity.tenantId, identity.userId];
    if (filter.conversationId) {
      clauses.push("conversation_id = ?");
      params.push(filter.conversationId);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const rows = db
      .prepare(
        `SELECT * FROM social_pending_intents WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  } finally {
    db.close();
  }
}

/**
 * Claims a pending intent for resumption — exactly once. The
 * OAuth-return handler, the conversation-open sweep and the
 * startup sweep may all attempt the consume; the single
 * conditional UPDATE is the only arbiter, and its change count
 * decides. The winner stamps the account that satisfied the
 * intent. Returns the consumed record, or null when the intent
 * was already consumed/cancelled/expired or belongs to another
 * identity: everyone else must not resume the task.
 */
export function consumeSocialIntent(
  identity: Identity,
  id: string,
  accountId: string,
): SocialIntentRecord | null {
  const db = open();
  if (!db) return null;
  try {
    // A stale pending row expires instead of being consumed:
    // the TTL transition lands first, and the claim below then
    // sees the true "expired" state (cycle 126 pattern).
    expireStaleRows(db, identity, Date.now());
    const now = Date.now();
    const outcome = db
      .prepare(
        `UPDATE social_pending_intents
         SET status = 'consumed', consumed_at = ?, consumed_account_id = ?
         WHERE id = ? AND tenant_id = ? AND user_id = ? AND status = 'pending'`,
      )
      .run(now, accountId, id, identity.tenantId, identity.userId) as { changes?: number };
    if ((outcome.changes ?? 0) === 0) return null;
    const row = db.prepare("SELECT * FROM social_pending_intents WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToRecord(row) : null;
  } finally {
    db.close();
  }
}

/**
 * Binds the account the user selected on the connect card to a
 * pending intent (SOCIAL-DESIGN §5: the selection is stored on
 * the intent so a resumed task does not re-ask). Only a pending
 * intent can be bound; binding never consumes. Returns the
 * updated record, or the current record when it was already in
 * a terminal state, or null when no such intent exists for
 * this identity.
 */
export function bindSocialIntentAccount(
  identity: Identity,
  id: string,
  accountId: string,
): SocialIntentRecord | null {
  const db = open();
  if (!db) return null;
  try {
    expireStaleRows(db, identity, Date.now());
    db.prepare(
      `UPDATE social_pending_intents SET account_id = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ? AND status = 'pending'`,
    ).run(accountId, id, identity.tenantId, identity.userId);
    const row = db
      .prepare(
        "SELECT * FROM social_pending_intents WHERE tenant_id = ? AND user_id = ? AND id = ?",
      )
      .get(identity.tenantId, identity.userId, id) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  } finally {
    db.close();
  }
}

/**
 * Cancels a pending intent (the user dismissed the connect card,
 * or the account was disconnected). Cancelled intents can never
 * be consumed or resumed. Returns the record after the call:
 * the cancelled record when this call transitioned it, the
 * current record when it was already in a terminal state, or
 * null when no such intent exists for this identity.
 */
export function cancelSocialIntent(identity: Identity, id: string): SocialIntentRecord | null {
  const db = open();
  if (!db) return null;
  try {
    expireStaleRows(db, identity, Date.now());
    db.prepare(
      `UPDATE social_pending_intents SET status = 'cancelled'
       WHERE id = ? AND tenant_id = ? AND user_id = ? AND status = 'pending'`,
    ).run(id, identity.tenantId, identity.userId);
    const row = db
      .prepare(
        "SELECT * FROM social_pending_intents WHERE tenant_id = ? AND user_id = ? AND id = ?",
      )
      .get(identity.tenantId, identity.userId, id) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  } finally {
    db.close();
  }
}

/**
 * Consumed intents the resumption dispatcher has not claimed
 * yet (SOCIAL-DESIGN §2.4). Optionally scoped to one identity
 * and/or one conversation; unscoped, it spans identities (the
 * startup sweep groups the result itself).
 */
export function listConsumedUndispatchedSocialIntents(
  filter: { identity?: Identity; conversationId?: string } = {},
): SocialIntentRecord[] {
  const db = open();
  if (!db) return [];
  try {
    const clauses = ["status = 'consumed'", "dispatch_status IS NULL"];
    const params: Array<string> = [];
    if (filter.identity) {
      clauses.push("tenant_id = ?", "user_id = ?");
      params.push(filter.identity.tenantId, filter.identity.userId);
    }
    if (filter.conversationId) {
      clauses.push("conversation_id = ?");
      params.push(filter.conversationId);
    }
    const rows = db
      .prepare(
        `SELECT * FROM social_pending_intents WHERE ${clauses.join(" AND ")} ORDER BY consumed_at ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  } finally {
    db.close();
  }
}

/**
 * The dispatcher's claim: a single conditional UPDATE that
 * flips a consumed, undispatched intent to "claimed".
 * Exactly one claimant can win it — across the return route,
 * duplicate sweeps, conversation opens and processes — which
 * is what makes resumption exactly-once: a consumed intent
 * can never be re-dispatched, because only an unclaimed one
 * can be claimed and the claim is terminal. Returns the
 * claimed record, or null when the intent was already claimed
 * or is not consumed.
 */
export function claimSocialIntentDispatch(id: string): SocialIntentRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const now = Date.now();
    const outcome = db
      .prepare(
        `UPDATE social_pending_intents
         SET dispatch_status = 'claimed', dispatch_at = ?
         WHERE id = ? AND status = 'consumed' AND dispatch_status IS NULL`,
      )
      .run(now, id) as { changes?: number };
    if ((outcome.changes ?? 0) === 0) return null;
    const row = db.prepare("SELECT * FROM social_pending_intents WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToRecord(row) : null;
  } finally {
    db.close();
  }
}

/** Records how a claimed dispatch ended. Terminal for the
 *  row: a claimed intent is never dispatched again, whatever
 *  this says. */
export function recordSocialIntentDispatchOutcome(
  id: string,
  dispatchStatus: Exclude<SocialIntentDispatchStatus, "claimed">,
  outcome: string,
): void {
  const db = open();
  if (!db) return;
  try {
    db.prepare(
      "UPDATE social_pending_intents SET dispatch_status = ?, dispatch_outcome = ? WHERE id = ? AND dispatch_status = 'claimed'",
    ).run(dispatchStatus, outcome.slice(0, 2_000), id);
  } finally {
    db.close();
  }
}

/**
 * Intents a previous process claimed but never reported an
 * outcome for. At startup these are reconciled to "unknown"
 * (the publish may or may not have run before the process
 * died) and are never re-dispatched.
 */
export function listClaimedSocialIntentDispatches(): SocialIntentRecord[] {
  const db = open();
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        "SELECT * FROM social_pending_intents WHERE dispatch_status = 'claimed' ORDER BY dispatch_at ASC",
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  } finally {
    db.close();
  }
}

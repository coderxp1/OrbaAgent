import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { SocialOperationClass, SocialPlatform } from "@/lib/social-intents";

/**
 * Scoped publishing authorizations + publication records
 * (blueprint §1, SOCIAL-DESIGN §4 and §6.2).
 *
 * Publishing authorization is scoped by ALL FIVE of
 * (tenantId, userId, platform, accountId, operationClass) —
 * "always allow" for one Instagram account says nothing about
 * another account or another platform. Revocation is a
 * first-class delete (§8 level 2): the row goes away and the
 * next publish asks again; the account stays connected.
 *
 * Publication records are the duplicate-prevention ledger
 * (§6.2): a record is CLAIMED BY INSERT before any provider
 * execution, so a double-click, a client retry, a resumed
 * dispatch and a job retry of the same authorized attempt all
 * collapse onto one record and one execution.
 *
 * Same worker-state DB and patterns as social-intents.ts.
 */

export type SocialPublishPolicyMode = "allow" | "ask" | "deny";

export interface SocialPublishPolicy {
  tenantId: string;
  userId: string;
  platform: SocialPlatform;
  accountId: string;
  operationClass: SocialOperationClass;
  mode: SocialPublishPolicyMode;
  /** Optional expiry set at grant time; never extended
   *  silently. Null = no expiry. */
  expiresAt: number | null;
  /** "Always use this account" marker (SOCIAL-DESIGN §5): the
   *  default account for (tenant, user, platform). At most one
   *  policy row per scope can carry it; setting it on a new
   *  account clears it from the previous one. */
  isDefaultAccount: boolean;
  updatedAt: number;
}

export type SocialPublicationStatus =
  | "in_progress"
  | "verified"
  | "published_unverified"
  | "failed";

export interface SocialPublicationRecord {
  idempotencyKey: string;
  tenantId: string;
  userId: string;
  platform: SocialPlatform;
  accountId: string;
  publishOperation: string;
  /** The staged flow's create operation, for platforms whose
   *  publish is create → publish → verify; null for
   *  single-step platforms. */
  createOperation: string | null;
  /** The two-step execution journal: the staged object id
   *  (Instagram: the media container's creation_id) returned
   *  by the create stage, journaled BEFORE the publish stage
   *  runs, so a crash between the stages resumes by
   *  publishing THIS object — never by creating a second
   *  one. Null until the create stage completes. */
  containerId: string | null;
  /** When the staged object was created. Providers expire
   *  staged objects (Instagram containers: ~24 hours), and
   *  resumption checks this before attempting to publish. */
  containerCreatedAt: number | null;
  /** The provider-side user id resolved for the connected
   *  account (Instagram: the numeric IG user id), journaled
   *  with the create stage so a resumed publish addresses the
   *  same provider identity. Never the connected-account id. */
  providerUserId: string | null;
  /** The quota pre-check warning (pack §6.5), journaled when
   *  the account's publishing quota could not be read before
   *  a staged publish and the publish proceeded without the
   *  check. The warning is part of the publication's record —
   *  stated, never silent — and a null value means the check
   *  ran (or the entry has no quota operation). */
  quotaWarning: string | null;
  status: SocialPublicationStatus;
  providerObjectId: string | null;
  /** The genuine link, taken ONLY from the verification
   *  read-back response (§6.1). Never constructed here. */
  verifiedUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

interface Identity {
  tenantId: string;
  userId: string;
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
      `CREATE TABLE IF NOT EXISTS social_publish_policies (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        account_id TEXT NOT NULL,
        operation_class TEXT NOT NULL,
        mode TEXT NOT NULL,
        expires_at INTEGER,
        is_default_account INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, user_id, platform, account_id, operation_class)
      )`,
    );
    db.exec(
      `CREATE TABLE IF NOT EXISTS social_publications (
        idempotency_key TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        account_id TEXT NOT NULL,
        publish_operation TEXT NOT NULL,
        create_operation TEXT,
        container_id TEXT,
        container_created_at INTEGER,
        provider_user_id TEXT,
        quota_warning TEXT,
        status TEXT NOT NULL,
        provider_object_id TEXT,
        verified_url TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    // Stage-journal columns, added after the table first
    // shipped: CREATE TABLE IF NOT EXISTS does not retrofit
    // them onto an existing database, so add any that are
    // missing. Idempotent — a fresh database already has all
    // four and takes no ALTER.
    const publicationColumns = new Set(
      (
        db.prepare("PRAGMA table_info(social_publications)").all() as Array<
          Record<string, unknown>
        >
      ).map((row) => String(row.name)),
    );
    for (const [column, type] of [
      ["create_operation", "TEXT"],
      ["container_id", "TEXT"],
      ["container_created_at", "INTEGER"],
      ["provider_user_id", "TEXT"],
      ["quota_warning", "TEXT"],
    ] as const) {
      if (!publicationColumns.has(column))
        db.exec(`ALTER TABLE social_publications ADD COLUMN ${column} ${type}`);
    }
    db.exec(
      `CREATE TABLE IF NOT EXISTS social_publish_args (
        ref TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        account_id TEXT,
        operation_class TEXT NOT NULL,
        args_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    );
    return db;
  } catch {
    return null;
  }
}

function policyFromRow(row: Record<string, unknown>): SocialPublishPolicy {
  return {
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    platform: String(row.platform) as SocialPlatform,
    accountId: String(row.account_id),
    operationClass: String(row.operation_class) as SocialOperationClass,
    mode: String(row.mode) as SocialPublishPolicyMode,
    expiresAt:
      row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
    isDefaultAccount: Number(row.is_default_account) === 1,
    updatedAt: Number(row.updated_at),
  };
}

function publicationFromRow(row: Record<string, unknown>): SocialPublicationRecord {
  return {
    idempotencyKey: String(row.idempotency_key),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    platform: String(row.platform) as SocialPlatform,
    accountId: String(row.account_id),
    publishOperation: String(row.publish_operation),
    createOperation: typeof row.create_operation === "string" ? row.create_operation : null,
    containerId: typeof row.container_id === "string" ? row.container_id : null,
    containerCreatedAt:
      row.container_created_at === null || row.container_created_at === undefined
        ? null
        : Number(row.container_created_at),
    providerUserId: typeof row.provider_user_id === "string" ? row.provider_user_id : null,
    quotaWarning: typeof row.quota_warning === "string" ? row.quota_warning : null,
    status: String(row.status) as SocialPublicationStatus,
    providerObjectId:
      typeof row.provider_object_id === "string" ? row.provider_object_id : null,
    verifiedUrl: typeof row.verified_url === "string" ? row.verified_url : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** The policy for one exact scope, or null. An expired policy
 *  is reported as null by checkSocialPublishAuthorization; this
 *  raw read returns the row as stored. */
export function getSocialPublishPolicy(
  identity: Identity,
  scope: { platform: SocialPlatform; accountId: string; operationClass: SocialOperationClass },
): SocialPublishPolicy | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        `SELECT * FROM social_publish_policies
         WHERE tenant_id = ? AND user_id = ? AND platform = ? AND account_id = ? AND operation_class = ?`,
      )
      .get(
        identity.tenantId,
        identity.userId,
        scope.platform,
        scope.accountId,
        scope.operationClass,
      ) as Record<string, unknown> | undefined;
    return row ? policyFromRow(row) : null;
  } finally {
    db.close();
  }
}

/** Creates or replaces the policy for one exact scope. */
export function setSocialPublishPolicy(input: {
  identity: Identity;
  platform: SocialPlatform;
  accountId: string;
  operationClass: SocialOperationClass;
  mode: SocialPublishPolicyMode;
  expiresAt?: number | null;
  isDefaultAccount?: boolean;
}): SocialPublishPolicy {
  const record: SocialPublishPolicy = {
    tenantId: input.identity.tenantId,
    userId: input.identity.userId,
    platform: input.platform,
    accountId: input.accountId,
    operationClass: input.operationClass,
    mode: input.mode,
    expiresAt: input.expiresAt ?? null,
    isDefaultAccount: input.isDefaultAccount ?? false,
    updatedAt: Date.now(),
  };
  const db = open();
  if (!db) return record;
  try {
    if (record.isDefaultAccount) {
      // One default per (tenant, user, platform): clear the
      // marker from any other account's rows first (§5).
      db.prepare(
        `UPDATE social_publish_policies SET is_default_account = 0
         WHERE tenant_id = ? AND user_id = ? AND platform = ? AND account_id != ?`,
      ).run(record.tenantId, record.userId, record.platform, record.accountId);
    }
    db.prepare(
      `INSERT INTO social_publish_policies
       (tenant_id, user_id, platform, account_id, operation_class, mode, expires_at, is_default_account, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, user_id, platform, account_id, operation_class)
       DO UPDATE SET mode = excluded.mode, expires_at = excluded.expires_at,
                     is_default_account = excluded.is_default_account,
                     updated_at = excluded.updated_at`,
    ).run(
      record.tenantId,
      record.userId,
      record.platform,
      record.accountId,
      record.operationClass,
      record.mode,
      record.expiresAt,
      record.isDefaultAccount ? 1 : 0,
      record.updatedAt,
    );
    return record;
  } finally {
    db.close();
  }
}

export function listSocialPublishPolicies(identity: Identity): SocialPublishPolicy[] {
  const db = open();
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        `SELECT * FROM social_publish_policies WHERE tenant_id = ? AND user_id = ?
         ORDER BY platform ASC, account_id ASC`,
      )
      .all(identity.tenantId, identity.userId) as Array<Record<string, unknown>>;
    return rows.map(policyFromRow);
  } finally {
    db.close();
  }
}

/**
 * Revokes a scoped publishing authorization (SOCIAL-DESIGN §8
 * level 2): the policy row is deleted, effective immediately —
 * the next publish for this scope asks again. The connected
 * account itself is untouched. Returns true when a row was
 * actually removed.
 */
export function revokeSocialPublishPolicy(
  identity: Identity,
  scope: { platform: SocialPlatform; accountId: string; operationClass: SocialOperationClass },
): boolean {
  const db = open();
  if (!db) return false;
  try {
    const outcome = db
      .prepare(
        `DELETE FROM social_publish_policies
         WHERE tenant_id = ? AND user_id = ? AND platform = ? AND account_id = ? AND operation_class = ?`,
      )
      .run(
        identity.tenantId,
        identity.userId,
        scope.platform,
        scope.accountId,
        scope.operationClass,
      ) as { changes?: number };
    return (outcome.changes ?? 0) > 0;
  } finally {
    db.close();
  }
}

/** Revokes every policy scoped to one account (the §8 level 1
 *  disconnect hook's policy half). Returns rows removed. */
export function revokeSocialPublishPoliciesForAccount(
  identity: Identity,
  scope: { platform: SocialPlatform; accountId: string },
): number {
  const db = open();
  if (!db) return 0;
  try {
    const outcome = db
      .prepare(
        `DELETE FROM social_publish_policies
         WHERE tenant_id = ? AND user_id = ? AND platform = ? AND account_id = ?`,
      )
      .run(identity.tenantId, identity.userId, scope.platform, scope.accountId) as {
      changes?: number;
    };
    return outcome.changes ?? 0;
  } finally {
    db.close();
  }
}

/** The default account for a platform, when the user marked
 *  one (§5). Expired policies do not count as defaults. */
export function defaultSocialAccount(
  identity: Identity,
  platform: SocialPlatform,
): string | null {
  const db = open();
  if (!db) return null;
  try {
    const now = Date.now();
    const row = db
      .prepare(
        `SELECT * FROM social_publish_policies
         WHERE tenant_id = ? AND user_id = ? AND platform = ? AND is_default_account = 1
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(identity.tenantId, identity.userId, platform, now) as
      | Record<string, unknown>
      | undefined;
    return row ? String(row.account_id) : null;
  } finally {
    db.close();
  }
}

/**
 * The authorization decision for one publish attempt:
 * - "allow": a live scoped policy allows it.
 * - "deny": a live scoped policy blocks it — denied means
 *   denied; the publish path must not execute and must not
 *   fall back to another method.
 * - "ask": no live policy covers this scope (none stored, or
 *   the stored one expired) — the caller raises the publish
 *   permission card.
 */
export function checkSocialPublishAuthorization(
  identity: Identity,
  scope: { platform: SocialPlatform; accountId: string; operationClass: SocialOperationClass },
): SocialPublishPolicyMode {
  const policy = getSocialPublishPolicy(identity, scope);
  if (!policy) return "ask";
  if (policy.expiresAt !== null && policy.expiresAt <= Date.now()) return "ask";
  return policy.mode;
}

/**
 * Claims an idempotency key by INSERT before execution
 * (§6.2). Returns the fresh in-progress record when this call
 * claimed the key, or the EXISTING record when the key was
 * already claimed — the caller must then report the recorded
 * outcome (or "already in progress") and never re-execute.
 */
export function claimSocialPublication(input: {
  identity: Identity;
  idempotencyKey: string;
  platform: SocialPlatform;
  accountId: string;
  publishOperation: string;
  /** The staged flow's create operation, when the registry
   *  entry has one. The single claim spans the WHOLE staged
   *  operation (create, publish, verify) — there are no
   *  per-stage claims, so no stage can be claimed or executed
   *  twice under one authorized attempt. */
  createOperation?: string | null;
}): { claimed: boolean; record: SocialPublicationRecord } {
  const now = Date.now();
  const fresh: SocialPublicationRecord = {
    idempotencyKey: input.idempotencyKey,
    tenantId: input.identity.tenantId,
    userId: input.identity.userId,
    platform: input.platform,
    accountId: input.accountId,
    publishOperation: input.publishOperation,
    createOperation: input.createOperation ?? null,
    containerId: null,
    containerCreatedAt: null,
    providerUserId: null,
    quotaWarning: null,
    status: "in_progress",
    providerObjectId: null,
    verifiedUrl: null,
    createdAt: now,
    updatedAt: now,
  };
  const db = open();
  if (!db) return { claimed: true, record: fresh };
  try {
    const outcome = db
      .prepare(
        `INSERT OR IGNORE INTO social_publications
         (idempotency_key, tenant_id, user_id, platform, account_id, publish_operation, create_operation, container_id, container_created_at, provider_user_id, quota_warning, status, provider_object_id, verified_url, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 'in_progress', NULL, NULL, ?, ?)`,
      )
      .run(
        fresh.idempotencyKey,
        fresh.tenantId,
        fresh.userId,
        fresh.platform,
        fresh.accountId,
        fresh.publishOperation,
        fresh.createOperation,
        now,
        now,
      ) as { changes?: number };
    if ((outcome.changes ?? 0) > 0) return { claimed: true, record: fresh };
    const row = db
      .prepare("SELECT * FROM social_publications WHERE idempotency_key = ?")
      .get(fresh.idempotencyKey) as Record<string, unknown> | undefined;
    // A key is derived from the identity (see social-publish.ts),
    // so an existing row under a different identity cannot be
    // produced by the key derivation; if one somehow exists, do
    // not leak it — report a fresh-looking in-progress record.
    if (!row || String(row.tenant_id) !== fresh.tenantId || String(row.user_id) !== fresh.userId)
      return { claimed: false, record: { ...fresh } };
    return { claimed: false, record: publicationFromRow(row) };
  } finally {
    db.close();
  }
}

/** Records the terminal outcome of a claimed publication. */
export function recordSocialPublicationOutcome(
  idempotencyKey: string,
  outcome: {
    status: Exclude<SocialPublicationStatus, "in_progress">;
    providerObjectId?: string | null;
    verifiedUrl?: string | null;
  },
): SocialPublicationRecord | null {
  const db = open();
  if (!db) return null;
  try {
    db.prepare(
      `UPDATE social_publications
       SET status = ?, provider_object_id = ?, verified_url = ?, updated_at = ?
       WHERE idempotency_key = ?`,
    ).run(
      outcome.status,
      outcome.providerObjectId ?? null,
      outcome.verifiedUrl ?? null,
      Date.now(),
      idempotencyKey,
    );
    const row = db
      .prepare("SELECT * FROM social_publications WHERE idempotency_key = ?")
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    return row ? publicationFromRow(row) : null;
  } finally {
    db.close();
  }
}

/**
 * Journals execution facts of a claimed publication WITHOUT
 * changing its status: the quota pre-check warning (written
 * before the staged flow runs), the resolved provider user
 * id, and — the load-bearing write — the staged object id
 * returned by the create stage, recorded before the publish
 * stage runs. A crash after the container write leaves an
 * in-progress record whose container is known, so resumption
 * publishes that container; a crash before it leaves no
 * container, and resumption honestly reports the attempt as
 * still in progress rather than creating a second staged
 * object blind. Only the fields supplied are written.
 */
export function journalSocialPublicationStage(
  idempotencyKey: string,
  stage: {
    quotaWarning?: string;
    providerUserId?: string;
    containerId?: string;
    containerCreatedAt?: number;
  },
): SocialPublicationRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const assignments: string[] = [];
    const values: unknown[] = [];
    if (stage.quotaWarning !== undefined) {
      assignments.push("quota_warning = ?");
      values.push(stage.quotaWarning);
    }
    if (stage.providerUserId !== undefined) {
      assignments.push("provider_user_id = ?");
      values.push(stage.providerUserId);
    }
    if (stage.containerId !== undefined) {
      assignments.push("container_id = ?");
      values.push(stage.containerId);
    }
    if (stage.containerCreatedAt !== undefined) {
      assignments.push("container_created_at = ?");
      values.push(stage.containerCreatedAt);
    }
    if (assignments.length > 0) {
      assignments.push("updated_at = ?");
      values.push(Date.now(), idempotencyKey);
      db.prepare(
        `UPDATE social_publications SET ${assignments.join(", ")} WHERE idempotency_key = ?`,
      ).run(...(values as never[]));
    }
    const row = db
      .prepare("SELECT * FROM social_publications WHERE idempotency_key = ?")
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    return row ? publicationFromRow(row) : null;
  } finally {
    db.close();
  }
}

export function getSocialPublication(
  identity: Identity,
  idempotencyKey: string,
): SocialPublicationRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        "SELECT * FROM social_publications WHERE idempotency_key = ? AND tenant_id = ? AND user_id = ?",
      )
      .get(idempotencyKey, identity.tenantId, identity.userId) as
      | Record<string, unknown>
      | undefined;
    return row ? publicationFromRow(row) : null;
  } finally {
    db.close();
  }
}

/**
 * Stored publish arguments — the "owning store" a pending
 * intent's taskRef.publishArgsRef points at (SOCIAL-DESIGN
 * §2.2). When a publish attempt is blocked (no connection, no
 * account selected), the tool stores the arguments here and
 * the intent stores only the returned reference, so the
 * resumption dispatcher can re-dispatch the ORIGINAL
 * assignment — same content, same target — after the user
 * connects, instead of asking the model to reconstruct it.
 */
export interface SocialPublishArgsRecord {
  ref: string;
  tenantId: string;
  userId: string;
  platform: SocialPlatform;
  /** The account the blocked attempt targeted, when it named
   *  one; null when any account for the platform satisfies
   *  the task (the satisfying account is the intent's
   *  consumedAccountId at dispatch time). */
  accountId: string | null;
  operationClass: SocialOperationClass;
  args: Record<string, unknown>;
  createdAt: number;
}

export function storeSocialPublishArgs(input: {
  identity: Identity;
  platform: SocialPlatform;
  accountId?: string | null;
  operationClass: SocialOperationClass;
  args: Record<string, unknown>;
}): string {
  const ref = `socargs_${randomUUID()}`;
  const argsJson = JSON.stringify(input.args);
  if (argsJson.length > 12_000) throw new Error("Publish arguments are too large to store.");
  const db = open();
  if (!db) throw new Error("Publish argument store is unavailable.");
  try {
    db.prepare(
      `INSERT INTO social_publish_args
       (ref, tenant_id, user_id, platform, account_id, operation_class, args_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      ref,
      input.identity.tenantId,
      input.identity.userId,
      input.platform,
      input.accountId ?? null,
      input.operationClass,
      argsJson,
      Date.now(),
    );
    return ref;
  } finally {
    db.close();
  }
}

/** Resolves a stored-args reference for its owner. Another
 *  identity's reference resolves to null — a ref grants
 *  nothing on its own. */
export function getSocialPublishArgs(
  identity: Identity,
  ref: string,
): SocialPublishArgsRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        "SELECT * FROM social_publish_args WHERE ref = ? AND tenant_id = ? AND user_id = ?",
      )
      .get(ref, identity.tenantId, identity.userId) as Record<string, unknown> | undefined;
    if (!row) return null;
    let args: Record<string, unknown>;
    try {
      const parsed = JSON.parse(String(row.args_json)) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      args = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
    return {
      ref: String(row.ref),
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      platform: String(row.platform) as SocialPlatform,
      accountId: typeof row.account_id === "string" ? row.account_id : null,
      operationClass: String(row.operation_class) as SocialOperationClass,
      args,
      createdAt: Number(row.created_at),
    };
  } finally {
    db.close();
  }
}

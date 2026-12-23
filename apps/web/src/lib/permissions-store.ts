import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/**
 * Durable permission records for the execution bridge (paul,
 * 2026-12-08 UX standard): when an agent wants to run a sensitive
 * operation in a user's workspace, the user decides in the
 * conversation — Deny / Allow once / Always allow — and the
 * decision is account-scoped, persistent, auditable and revocable
 * from Settings. The MCP execution endpoint enforces these
 * records before it dispatches anything: no decision, no
 * execution. Stored in the worker state database, like the
 * delegation journal.
 */

export type PolicyMode = "allow" | "ask_destructive" | "ask" | "deny";
export type PermissionDecision =
  | "allow_once"
  | "always_allow"
  | "deny_once"
  | "always_deny"
  | "allow_task"
  | "deny_task";
export type PermissionRequestStatus = "pending" | "allowed" | "denied" | "expired";
export type PermissionDispatchStatus = "claimed" | "executed" | "failed" | "unknown";

/**
 * The full, re-dispatchable operation a permission request stands
 * for (cycle 126, R2). Until this cycle the row stored only the
 * display summary (truncated at 600 chars) — a question about
 * text, not a checkpoint of an operation — so an approval given
 * after the creating run ended could never be acted on. The
 * payload is what the resumption dispatcher executes, exactly
 * once, when the user approves after the run is over.
 */
export type PermissionPayload =
  | { kind: "command"; argv: string[] }
  | { kind: "patch"; path: string; replacements: Array<{ find: string; replace: string }> }
  // Cycle 144: the whole-file write tool's payload — the full
  // content rides in the payload exactly as a patch's find /
  // replace text does, so an approval given after the run ends
  // writes the exact bytes the card summarized.
  | { kind: "write"; path: string; content: string };

/**
 * How long a pending request stays decidable (cycle 126, R3).
 * Before this cycle a request's lifetime was its creating run's
 * lifetime (cycle 115): run close force-expired every undecided
 * card, which made a gated command issued late in a run — or
 * while the user was in another conversation, or disconnected —
 * structurally certain to expire undecided (battery attempts 10,
 * 12-4, 13-2, 13-7). 24 h matches the window in which an
 * interrupted chat run stays resumable (chat-runs.ts), so a
 * permission and the run that asked for it age out together.
 * Expiry still never authorizes anything: a stale row becomes
 * "expired", a late decision is rejected, and nothing dispatches.
 */
export const PERMISSION_REQUEST_TTL_MS = 24 * 60 * 60_000;

export interface ToolPolicy {
  tool: string;
  mode: PolicyMode;
  updatedAt: number;
}

export interface PermissionRequestRecord {
  id: string;
  tenantId: string;
  userId: string;
  conversationId: string;
  tool: string;
  summary: string;
  summaryHash: string;
  status: PermissionRequestStatus;
  decision: PermissionDecision | null;
  consumed: boolean;
  createdAt: number;
  decidedAt: number | null;
  /** Full operation payload (R2); null for rows created before
   *  cycle 126 or by callers that supplied none. Such rows can
   *  still be decided, but the dispatcher cannot resume them —
   *  an approval on one falls back to the one-shot grant path. */
  payloadJson: string | null;
  /** The run that created the request, when the caller knew it
   *  (platform run-token calls). Null for direct/internal calls. */
  runId: string | null;
  /** Canonical destructive-core key (cycle 128): for a
   *  project_run_command whose text differs from an earlier
   *  issue of the same operation only in read-only segments,
   *  this key identifies the shared destructive core so the
   *  re-issue can join the original request. Null for every
   *  command that has no canonical core (and always for
   *  project_patch_file). Rows created before cycle 128 have
   *  null and can only join by summary hash. */
  coreKey: string | null;
  /** When a pending request stops being decidable. */
  expiresAt: number;
  /** Resumption dispatch state (R4): null until the dispatcher
   *  claims the row; "claimed" with no terminal outcome after a
   *  process restart is reconciled to "unknown", never retried. */
  dispatchStatus: PermissionDispatchStatus | null;
  dispatchOutcome: string | null;
  dispatchAt: number | null;
}

export function permissionRequestPayload(
  record: PermissionRequestRecord,
): PermissionPayload | null {
  if (!record.payloadJson) return null;
  try {
    const parsed = JSON.parse(record.payloadJson) as PermissionPayload;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.kind === "command") {
      return Array.isArray(parsed.argv) && parsed.argv.every((a) => typeof a === "string")
        ? parsed
        : null;
    }
    if (parsed.kind === "patch") {
      return typeof parsed.path === "string" &&
        Array.isArray(parsed.replacements) &&
        parsed.replacements.every(
          (r) => r && typeof r.find === "string" && typeof r.replace === "string",
        )
        ? parsed
        : null;
    }
    if (parsed.kind === "write") {
      return typeof parsed.path === "string" && typeof parsed.content === "string" ? parsed : null;
    }
    return null;
  } catch {
    return null;
  }
}

export function permissionSummaryHash(tool: string, summary: string): string {
  return createHash("sha256")
    .update(`${tool}\n${summary.trim().replace(/\s+/g, " ")}`)
    .digest("hex");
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
      `CREATE TABLE IF NOT EXISTS tool_policies (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        mode TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, user_id, tool)
      )`,
    );
    db.exec(
      `CREATE TABLE IF NOT EXISTS permission_requests (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        summary TEXT NOT NULL,
        summary_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        decision TEXT,
        consumed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        decided_at INTEGER
      )`,
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS permission_requests_lookup
       ON permission_requests (tenant_id, user_id, conversation_id, status, created_at)`,
    );
    // Cycle 126: the operation checkpoint (R2), the creating run
    // (R2), and the resumption dispatch state (R4). Additive, in
    // the ALTER style chat-runs.ts uses for its journal columns.
    try {
      db.exec("ALTER TABLE permission_requests ADD COLUMN payload_json TEXT");
    } catch {}
    try {
      db.exec("ALTER TABLE permission_requests ADD COLUMN run_id TEXT");
    } catch {}
    try {
      db.exec("ALTER TABLE permission_requests ADD COLUMN dispatch_status TEXT");
    } catch {}
    try {
      db.exec("ALTER TABLE permission_requests ADD COLUMN dispatch_outcome TEXT");
    } catch {}
    try {
      db.exec("ALTER TABLE permission_requests ADD COLUMN dispatch_at INTEGER");
    } catch {}
    // Cycle 128: the canonical destructive-core key, matched by
    // the core-join lookups when a re-issued command's text
    // differs from the original's only in read-only segments.
    try {
      db.exec("ALTER TABLE permission_requests ADD COLUMN core_key TEXT");
    } catch {}
    // Cycle 126 (R5): recorded outcomes for tool calls that carry
    // a caller-supplied identity, so a retried tools/call returns
    // the recorded outcome instead of executing twice.
    //
    // Cycle 147 (item 19): the v1 table's primary key was the
    // defect — (tenant, user, tool, tool_call_id) with a
    // content-blind summary hash as the only operation check let
    // a distinct call that recycled the caller's id replay an
    // earlier call's recorded SUCCESS without executing (battery
    // attempt 20 build 3). The v2 key carries the full replay
    // identity: the authenticated workspace scope (tenant, user,
    // conversation — workspaces are keyed by conversation), the
    // caller's invocation id, the tool, and a digest of the
    // canonical arguments including the actual content. A
    // primary key cannot be altered in place, so v2 is a new
    // table; v1 rows were a 24-hour replay cache and are simply
    // left unread to age out with the deployment that wrote
    // them.
    db.exec(
      `CREATE TABLE IF NOT EXISTS tool_call_outcomes_v2 (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        identity_hash TEXT NOT NULL,
        outcome_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, user_id, conversation_id, tool, tool_call_id, identity_hash)
      )`,
    );
    // Core engine F2: run-scoped policy overrides ("Allow for
    // this task"). A task grant is created by an allow_task /
    // deny_task card decision and is consulted by
    // authorizeBridgeTool between the standing policy and the
    // per-operation ask flow. Its lifetime is the creating run's
    // lifetime (checked against the chat-run journal at use
    // time) with expires_at as the 24 h hard cap; see
    // CORE-ENGINE-DESIGN.md §2.
    db.exec(
      `CREATE TABLE IF NOT EXISTS task_grants (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        mode TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, user_id, run_id, tool)
      )`,
    );
    return db;
  } catch {
    return null;
  }
}

interface Identity {
  tenantId: string;
  userId: string;
}

/**
 * TTL expiry (cycle 126, R3): pending rows older than
 * PERMISSION_REQUEST_TTL_MS become "expired". This is the ONLY
 * age-based end a request has — run close and process restart no
 * longer expire anything (the chat-run lifecycle and the
 * permission lifecycle are independent now). Applied lazily at
 * the start of reads and decisions so a stale row is never
 * presented as actionable and never decided; the conversation
 * sweep uses the returned records to report the expiries it
 * caused. Returns the rows this call transitioned.
 */
function expireStaleRows(
  db: DatabaseSync,
  identity: Identity,
  now: number,
): PermissionRequestRecord[] {
  const cutoff = now - PERMISSION_REQUEST_TTL_MS;
  const rows = db
    .prepare(
      `SELECT * FROM permission_requests
       WHERE tenant_id = ? AND user_id = ? AND status = 'pending' AND created_at <= ?`,
    )
    .all(identity.tenantId, identity.userId, cutoff) as Array<Record<string, unknown>>;
  if (!rows.length) return [];
  db.prepare(
    `UPDATE permission_requests SET status = 'expired', decided_at = ?
     WHERE tenant_id = ? AND user_id = ? AND status = 'pending' AND created_at <= ?`,
  ).run(now, identity.tenantId, identity.userId, cutoff);
  return rows.map((row) => ({
    ...rowToRecord(row),
    status: "expired" as PermissionRequestStatus,
    decidedAt: now,
  }));
}

/**
 * Expire one identity's stale pending requests and return the
 * records that transitioned (empty when nothing was stale).
 */
export function expireStalePermissionRequests(
  identity: Identity,
  filter: { conversationId?: string } = {},
): PermissionRequestRecord[] {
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

export function getToolPolicy(identity: Identity, tool: string): ToolPolicy | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        "SELECT tool, mode, updated_at FROM tool_policies WHERE tenant_id = ? AND user_id = ? AND tool = ?",
      )
      .get(identity.tenantId, identity.userId, tool) as
      | { tool: string; mode: string; updated_at: number }
      | undefined;
    if (!row) return null;
    return { tool: row.tool, mode: row.mode as PolicyMode, updatedAt: row.updated_at };
  } finally {
    db.close();
  }
}

export function listToolPolicies(identity: Identity): ToolPolicy[] {
  const db = open();
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        "SELECT tool, mode, updated_at FROM tool_policies WHERE tenant_id = ? AND user_id = ? ORDER BY tool",
      )
      .all(identity.tenantId, identity.userId) as Array<{
      tool: string;
      mode: string;
      updated_at: number;
    }>;
    return rows.map((row) => ({
      tool: row.tool,
      mode: row.mode as PolicyMode,
      updatedAt: row.updated_at,
    }));
  } finally {
    db.close();
  }
}

export function setToolPolicy(identity: Identity, tool: string, mode: PolicyMode | null): void {
  const db = open();
  if (!db) return;
  try {
    if (mode === null) {
      db.prepare("DELETE FROM tool_policies WHERE tenant_id = ? AND user_id = ? AND tool = ?").run(
        identity.tenantId,
        identity.userId,
        tool,
      );
    } else {
      db.prepare(
        `INSERT INTO tool_policies (tenant_id, user_id, tool, mode, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, user_id, tool) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
      ).run(identity.tenantId, identity.userId, tool, mode, Date.now());
    }
  } finally {
    db.close();
  }
}

function rowToRecord(row: Record<string, unknown>): PermissionRequestRecord {
  const createdAt = Number(row.created_at);
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    conversationId: String(row.conversation_id),
    tool: String(row.tool),
    summary: String(row.summary),
    summaryHash: String(row.summary_hash),
    status: String(row.status) as PermissionRequestStatus,
    decision: (row.decision as PermissionDecision | null) ?? null,
    consumed: Number(row.consumed) === 1,
    createdAt,
    decidedAt:
      row.decided_at === null || row.decided_at === undefined ? null : Number(row.decided_at),
    payloadJson: typeof row.payload_json === "string" ? row.payload_json : null,
    runId: typeof row.run_id === "string" ? row.run_id : null,
    coreKey: typeof row.core_key === "string" ? row.core_key : null,
    expiresAt: createdAt + PERMISSION_REQUEST_TTL_MS,
    dispatchStatus: (row.dispatch_status as PermissionDispatchStatus | null) ?? null,
    dispatchOutcome: typeof row.dispatch_outcome === "string" ? row.dispatch_outcome : null,
    dispatchAt:
      row.dispatch_at === null || row.dispatch_at === undefined ? null : Number(row.dispatch_at),
  };
}

export function createPermissionRequest(input: {
  id: string;
  identity: Identity;
  conversationId: string;
  tool: string;
  summary: string;
  /** The full operation (R2), stored untruncated so an approval
   *  can be executed after the creating run ends. */
  payload?: PermissionPayload;
  runId?: string;
  /** Canonical destructive-core key (cycle 128), when the
   *  creating command has one. */
  coreKey?: string | null;
}): PermissionRequestRecord {
  const createdAt = Date.now();
  const record: PermissionRequestRecord = {
    id: input.id,
    tenantId: input.identity.tenantId,
    userId: input.identity.userId,
    conversationId: input.conversationId,
    tool: input.tool,
    summary: input.summary.slice(0, 600),
    summaryHash: permissionSummaryHash(input.tool, input.summary),
    status: "pending",
    decision: null,
    consumed: false,
    createdAt,
    decidedAt: null,
    payloadJson: input.payload ? JSON.stringify(input.payload) : null,
    runId: input.runId ?? null,
    coreKey: input.coreKey ?? null,
    expiresAt: createdAt + PERMISSION_REQUEST_TTL_MS,
    dispatchStatus: null,
    dispatchOutcome: null,
    dispatchAt: null,
  };
  const db = open();
  if (!db) return record;
  try {
    db.prepare(
      `INSERT INTO permission_requests
       (id, tenant_id, user_id, conversation_id, tool, summary, summary_hash, status, decision, consumed, created_at, decided_at, payload_json, run_id, core_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, 0, ?, NULL, ?, ?, ?)`,
    ).run(
      record.id,
      record.tenantId,
      record.userId,
      record.conversationId,
      record.tool,
      record.summary,
      record.summaryHash,
      record.createdAt,
      record.payloadJson,
      record.runId,
      record.coreKey,
    );
    return record;
  } finally {
    db.close();
  }
}

export function getPermissionRequest(
  identity: Identity,
  id: string,
): PermissionRequestRecord | null {
  const db = open();
  if (!db) return null;
  try {
    expireStaleRows(db, identity, Date.now());
    const row = db
      .prepare("SELECT * FROM permission_requests WHERE tenant_id = ? AND user_id = ? AND id = ?")
      .get(identity.tenantId, identity.userId, id) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  } finally {
    db.close();
  }
}

export function listPermissionRequests(
  identity: Identity,
  filter: { conversationId?: string; limit?: number } = {},
): PermissionRequestRecord[] {
  const db = open();
  if (!db) return [];
  try {
    expireStaleRows(db, identity, Date.now());
    const limit = Math.min(Math.max(filter.limit ?? 30, 1), 100);
    const rows = filter.conversationId
      ? (db
          .prepare(
            "SELECT * FROM permission_requests WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? ORDER BY created_at DESC LIMIT ?",
          )
          .all(identity.tenantId, identity.userId, filter.conversationId, limit) as Array<
          Record<string, unknown>
        >)
      : (db
          .prepare(
            "SELECT * FROM permission_requests WHERE tenant_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT ?",
          )
          .all(identity.tenantId, identity.userId, limit) as Array<Record<string, unknown>>);
    return rows.map(rowToRecord);
  } finally {
    db.close();
  }
}

/**
 * Records the user's decision. "Always" decisions also write the
 * standing policy, so the Settings page (which reads and revokes
 * policies) always reflects what the cards established.
 */
export function decidePermissionRequest(
  identity: Identity,
  id: string,
  decision: PermissionDecision,
): PermissionRequestRecord | null {
  const db = open();
  if (!db) return null;
  try {
    // A stale pending row expires instead of being decided
    // (cycle 126): the TTL transition lands first, and the
    // decision attempt then sees the true "expired" state.
    expireStaleRows(db, identity, Date.now());
    const current = db
      .prepare("SELECT * FROM permission_requests WHERE tenant_id = ? AND user_id = ? AND id = ?")
      .get(identity.tenantId, identity.userId, id) as Record<string, unknown> | undefined;
    if (!current || String(current.status) !== "pending")
      return current ? rowToRecord(current) : null;
    const status: PermissionRequestStatus =
      decision === "allow_once" || decision === "always_allow" || decision === "allow_task"
        ? "allowed"
        : "denied";
    const now = Date.now();
    db.prepare(
      "UPDATE permission_requests SET status = ?, decision = ?, decided_at = ? WHERE id = ?",
    ).run(status, decision, now, id);
    if (decision === "always_allow" || decision === "always_deny") {
      const mode: PolicyMode = decision === "always_allow" ? "allow" : "deny";
      db.prepare(
        `INSERT INTO tool_policies (tenant_id, user_id, tool, mode, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, user_id, tool) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
      ).run(identity.tenantId, identity.userId, String(current.tool), mode, now);
    }
    if (decision === "allow_task" || decision === "deny_task") {
      // F2: the decision also writes the run-scoped grant, keyed
      // from THIS request's own row (its run, conversation and
      // tool) — never from caller-supplied values. A request
      // with no run id records the decision only: allow_task
      // degrades to allow_once semantics for the waiting caller
      // and deny_task to deny_once, because there is no run
      // lifetime to bind a grant to.
      const runId = typeof current.run_id === "string" ? current.run_id : null;
      if (runId) {
        writeTaskGrant(db, {
          tenantId: identity.tenantId,
          userId: identity.userId,
          conversationId: String(current.conversation_id),
          runId,
          tool: String(current.tool),
          mode: decision === "allow_task" ? "allow" : "deny",
          now,
        });
      }
    }
    const updated = db.prepare("SELECT * FROM permission_requests WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return updated ? rowToRecord(updated) : null;
  } finally {
    db.close();
  }
}

/**
 * Finds an unconsumed "allow once" grant for the same tool and
 * the same operation summary — the path by which a decision made
 * after the agent's call already timed out still authorizes the
 * agent's next identical call — and consumes it atomically.
 */
export function consumeOneShotGrant(
  identity: Identity,
  tool: string,
  summaryHash: string,
): boolean {
  const db = open();
  if (!db) return false;
  try {
    const row = db
      .prepare(
        `SELECT id FROM permission_requests
         WHERE tenant_id = ? AND user_id = ? AND tool = ? AND summary_hash = ?
           AND status = 'allowed' AND decision = 'allow_once' AND consumed = 0
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(identity.tenantId, identity.userId, tool, summaryHash) as { id: string } | undefined;
    if (!row) return false;
    // Cycle 126: the claim is the single conditional UPDATE and
    // its change count decides. The previous form ignored the
    // count, so two consumers in different processes sharing the
    // file could both spend the same grant.
    const outcome = db
      .prepare("UPDATE permission_requests SET consumed = 1 WHERE id = ? AND consumed = 0")
      .run(row.id) as { changes?: number };
    return (outcome.changes ?? 0) > 0;
  } finally {
    db.close();
  }
}

/**
 * Finds the request a re-issued identical call must JOIN instead
 * of duplicating (cycle 127). When a run is interrupted (web
 * restart, disconnect) and resumes, the agent re-issues the
 * identical gated operation; until this cycle authorizeBridgeTool
 * created a SECOND pending row for it in the same conversation,
 * so the user faced two cards for one operation — and approving
 * the duplicate after the original had been approved and
 * dispatched would have run the operation a second time.
 *
 * Joinable means: same owner, same conversation, same tool, same
 * operation summary hash, not consumed, and either still pending
 * or decided "allow once" but not yet spent — a joined caller
 * polls the row and arbitrates through the same claim UPDATE as
 * the creating call, so the operation still executes exactly
 * once overall. Denied and expired rows are NEVER joined: a
 * fresh call after a denial or an expiry asks again on its own
 * row, exactly as before. The oldest matching row wins — it is
 * the original request the user has been looking at.
 *
 * Cycle 128: the filter may carry a canonical destructive-core
 * key instead of a summary hash. The match then runs on the
 * core_key column with the same status rules, so a re-issue
 * whose command text differs from the original's only in
 * read-only segments joins the original row even though the
 * summary hashes differ.
 */
export function findJoinablePermissionRequest(
  identity: Identity,
  filter: { conversationId: string; tool: string; summaryHash?: string; coreKey?: string },
): PermissionRequestRecord | null {
  const db = open();
  if (!db) return null;
  try {
    expireStaleRows(db, identity, Date.now());
    const byCore = typeof filter.coreKey === "string" && filter.coreKey.length > 0;
    const keyValue = byCore ? (filter.coreKey as string) : (filter.summaryHash as string);
    const row = db
      .prepare(
        `SELECT * FROM permission_requests
         WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? AND tool = ? AND ${byCore ? "core_key" : "summary_hash"} = ?
           AND consumed = 0
           AND (status = 'pending' OR (status = 'allowed' AND decision = 'allow_once'))
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(identity.tenantId, identity.userId, filter.conversationId, filter.tool, keyValue) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToRecord(row) : null;
  } finally {
    db.close();
  }
}

/**
 * Finds the most recent request for the identical operation in
 * this conversation that the resumption dispatcher has already
 * claimed (cycle 127). The dispatcher's claim stamps
 * dispatch_status; a grant consumed by an in-band call leaves it
 * NULL, which is how an already-dispatched operation is told
 * apart from a spent one-shot grant (whose next identical call
 * legitimately asks again). A re-issued call that finds a
 * dispatched row must not create a new request and must not
 * execute: the operation already ran — or is running — under the
 * user's recorded approval, and its outcome is reported in the
 * conversation by the dispatcher.
 *
 * Cycle 128: as with the join lookup, the filter may carry a
 * canonical destructive-core key instead of a summary hash, so
 * a variant re-issue of an already-dispatched operation is also
 * resolved as already handled.
 */
export function findDispatchedPermissionRequest(
  identity: Identity,
  filter: { conversationId: string; tool: string; summaryHash?: string; coreKey?: string },
): PermissionRequestRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const byCore = typeof filter.coreKey === "string" && filter.coreKey.length > 0;
    const keyValue = byCore ? (filter.coreKey as string) : (filter.summaryHash as string);
    const row = db
      .prepare(
        `SELECT * FROM permission_requests
         WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? AND tool = ? AND ${byCore ? "core_key" : "summary_hash"} = ?
           AND status = 'allowed' AND consumed = 1 AND dispatch_status IS NOT NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(identity.tenantId, identity.userId, filter.conversationId, filter.tool, keyValue) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToRecord(row) : null;
  } finally {
    db.close();
  }
}

/**
 * Finds the most recent DENIED request for an operation identity
 * (core engine F1, design §1.4): the capability router's
 * denied-means-denied filter. A denial attaches to the
 * operation, not to the method or the conversation that asked,
 * so the lookup is identity-wide and matches on the summary hash
 * OR the canonical destructive-core key — a re-issue whose text
 * differs only in read-only segments (cycle 128) carries the
 * same core key and is the same operation. Only decided denials
 * count (deny_once / always_deny / deny_task); expired rows are
 * not denials and never match.
 */
export function findDeniedPermissionRequest(
  identity: Identity,
  filter: { summaryHash?: string; coreKey?: string },
): PermissionRequestRecord | null {
  const keys: Array<{ column: string; value: string }> = [];
  if (filter.summaryHash) keys.push({ column: "summary_hash", value: filter.summaryHash });
  if (filter.coreKey) keys.push({ column: "core_key", value: filter.coreKey });
  if (!keys.length) return null;
  const db = open();
  if (!db) return null;
  try {
    expireStaleRows(db, identity, Date.now());
    const clause = keys.map((key) => `${key.column} = ?`).join(" OR ");
    const row = db
      .prepare(
        `SELECT * FROM permission_requests
         WHERE tenant_id = ? AND user_id = ? AND status = 'denied' AND (${clause})
         ORDER BY decided_at DESC LIMIT 1`,
      )
      .get(identity.tenantId, identity.userId, ...keys.map((key) => key.value)) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToRecord(row) : null;
  } finally {
    db.close();
  }
}

/**
 * Expires every still-pending request of one conversation —
 * an explicit cleanup, and since cycle 126 the ONLY caller-driven
 * expiry besides the TTL sweep. Cycle 115 called this from every
 * run close (ChatRunStore.finish and the constructor orphan
 * sweep) so a card could never outlive its run; cycle 126
 * deliberately decouples the lifecycles (R3): a request now ends
 * by decision, by TTL, or by an explicit cleanup like this one.
 * The function is retained for that explicit-cleanup use and for
 * the incident-replay tests. Requests already decided are
 * untouched. Returns the expired request ids.
 */
export function expirePendingPermissionRequests(
  identity: Identity,
  conversationId: string,
): string[] {
  const db = open();
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        `SELECT id FROM permission_requests
         WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? AND status = 'pending'`,
      )
      .all(identity.tenantId, identity.userId, conversationId) as Array<{ id: string }>;
    if (!rows.length) return [];
    db.prepare(
      `UPDATE permission_requests SET status = 'expired', decided_at = ?
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? AND status = 'pending'`,
    ).run(Date.now(), identity.tenantId, identity.userId, conversationId);
    return rows.map((row) => row.id);
  } finally {
    db.close();
  }
}

/**
 * Claims a decided request for exactly one execution path
 * (cycle 126): the in-band poll that was waiting on the decision,
 * a later identical call spending the one-shot grant, and the
 * resumption dispatcher all arbitrate through this single
 * conditional UPDATE. Returns true only for the caller that
 * flipped consumed 0 → 1; everyone else must not execute.
 */
export function markRequestConsumed(id: string): boolean {
  const db = open();
  if (!db) return false;
  try {
    const outcome = db
      .prepare("UPDATE permission_requests SET consumed = 1 WHERE id = ? AND consumed = 0")
      .run(id) as { changes?: number };
    return (outcome.changes ?? 0) > 0;
  } finally {
    db.close();
  }
}

// --- Resumption dispatch (cycle 126, R4) -----------------------------------

/**
 * Rows the resumption dispatcher may act on: decided "allowed",
 * not yet claimed by any execution path, and carrying a stored
 * payload to execute. Payload-less rows (pre-cycle-126, or
 * callers that supplied none) are excluded — there is nothing
 * faithful to re-dispatch; their approvals remain one-shot
 * grants for the agent's next identical call.
 */
export function listDispatchablePermissionRequests(
  filter: { identity?: Identity; conversationId?: string } = {},
): PermissionRequestRecord[] {
  const db = open();
  if (!db) return [];
  try {
    const clauses = ["status = 'allowed'", "consumed = 0", "payload_json IS NOT NULL"];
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
        `SELECT * FROM permission_requests WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  } finally {
    db.close();
  }
}

/**
 * The dispatcher's claim: a single conditional UPDATE that flips
 * consumed and stamps the row "claimed" in one step. Exactly one
 * claimant can win it — across the in-band poll, duplicate
 * sweeps, and processes — which is what makes approval-driven
 * resumption exactly-once. Returns the claimed record, or null
 * when the row was already claimed/decided otherwise.
 */
export function claimPermissionDispatch(id: string): PermissionRequestRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const now = Date.now();
    const outcome = db
      .prepare(
        `UPDATE permission_requests
         SET consumed = 1, dispatch_status = 'claimed', dispatch_at = ?
         WHERE id = ? AND status = 'allowed' AND consumed = 0 AND payload_json IS NOT NULL`,
      )
      .run(now, id) as { changes?: number };
    if ((outcome.changes ?? 0) === 0) return null;
    const row = db.prepare("SELECT * FROM permission_requests WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToRecord(row) : null;
  } finally {
    db.close();
  }
}

/** Records how a claimed dispatch ended. Terminal for the row:
 *  a claimed row is never dispatched again, whatever this says. */
export function recordPermissionDispatchOutcome(
  id: string,
  dispatchStatus: Exclude<PermissionDispatchStatus, "claimed">,
  outcome: string,
): void {
  const db = open();
  if (!db) return;
  try {
    db.prepare(
      "UPDATE permission_requests SET dispatch_status = ?, dispatch_outcome = ? WHERE id = ? AND dispatch_status = 'claimed'",
    ).run(dispatchStatus, outcome.slice(0, 2_000), id);
  } finally {
    db.close();
  }
}

/**
 * Rows a previous process claimed but never reported an outcome
 * for. At startup these are reconciled to "unknown" (the
 * operation may or may not have run before the process died) and
 * are never re-dispatched: for non-idempotent commands,
 * at-most-once with a truthful unknown beats at-least-once with
 * silent duplicates.
 */
export function listClaimedPermissionRequests(): PermissionRequestRecord[] {
  const db = open();
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        "SELECT * FROM permission_requests WHERE dispatch_status = 'claimed' ORDER BY dispatch_at ASC",
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  } finally {
    db.close();
  }
}

/** Pending counts per conversation for the conversation-list
 *  badge (cycle 126, R6): a card created while the user is in
 *  another conversation must be discoverable within its TTL. */
export function countPendingPermissionRequestsByConversation(
  identity: Identity,
): Record<string, number> {
  const db = open();
  if (!db) return {};
  try {
    expireStaleRows(db, identity, Date.now());
    const rows = db
      .prepare(
        `SELECT conversation_id, COUNT(*) AS n FROM permission_requests
         WHERE tenant_id = ? AND user_id = ? AND status = 'pending'
         GROUP BY conversation_id`,
      )
      .all(identity.tenantId, identity.userId) as Array<{ conversation_id: string; n: number }>;
    const counts: Record<string, number> = {};
    for (const row of rows) counts[String(row.conversation_id)] = Number(row.n);
    return counts;
  } finally {
    db.close();
  }
}

// --- Task grants (core engine F2) -------------------------------------------

export type TaskGrantMode = "allow" | "deny";

/**
 * A run-scoped policy override ("Allow for this task",
 * CORE-ENGINE-DESIGN.md §2): created by an allow_task /
 * deny_task card decision, keyed by the run that asked, and
 * consulted by authorizeBridgeTool between the standing policy
 * and the per-operation ask flow. The store records the grant;
 * whether it APPLIES is decided at use time against the run
 * journal (the grant lives only while its run is running) —
 * this layer knows the grant's own 24 h hard cap and nothing
 * else about run lifetimes.
 */
export interface TaskGrant {
  tool: string;
  mode: TaskGrantMode;
  conversationId: string;
  runId: string;
  createdAt: number;
  expiresAt: number;
}

function writeTaskGrant(
  db: DatabaseSync,
  grant: {
    tenantId: string;
    userId: string;
    conversationId: string;
    runId: string;
    tool: string;
    mode: TaskGrantMode;
    now: number;
  },
): void {
  db.prepare(
    `INSERT INTO task_grants (tenant_id, user_id, conversation_id, run_id, tool, mode, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id, user_id, run_id, tool)
     DO UPDATE SET conversation_id = excluded.conversation_id, mode = excluded.mode,
                   created_at = excluded.created_at, expires_at = excluded.expires_at`,
  ).run(
    grant.tenantId,
    grant.userId,
    grant.conversationId,
    grant.runId,
    grant.tool,
    grant.mode,
    grant.now,
    grant.now + PERMISSION_REQUEST_TTL_MS,
  );
}

function rowToTaskGrant(row: Record<string, unknown>): TaskGrant {
  return {
    tool: String(row.tool),
    mode: String(row.mode) as TaskGrantMode,
    conversationId: String(row.conversation_id),
    runId: String(row.run_id),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
  };
}

/**
 * Creates or replaces the task grant for one (run, tool): the
 * latest task decision in a run wins over an earlier opposite
 * one, exactly as a later card decision supersedes the user's
 * earlier answer for the rest of that task.
 */
export function createTaskGrant(
  identity: Identity,
  input: { conversationId: string; runId: string; tool: string; mode: TaskGrantMode },
): TaskGrant | null {
  const db = open();
  if (!db) return null;
  try {
    const now = Date.now();
    writeTaskGrant(db, { ...identity, ...input, now });
    return {
      tool: input.tool,
      mode: input.mode,
      conversationId: input.conversationId,
      runId: input.runId,
      createdAt: now,
      expiresAt: now + PERMISSION_REQUEST_TTL_MS,
    };
  } finally {
    db.close();
  }
}

/**
 * The stored grant for one (run, tool), or null. The 24 h cap
 * is enforced here, lazily: a grant past expires_at is deleted
 * and reported as absent. Run-lifetime liveness is NOT checked
 * here — the caller (authorizeBridgeTool) binds the grant to
 * the chat-run journal, the single source of truth for whether
 * the task is still running.
 */
export function getTaskGrant(identity: Identity, runId: string, tool: string): TaskGrant | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        "SELECT * FROM task_grants WHERE tenant_id = ? AND user_id = ? AND run_id = ? AND tool = ?",
      )
      .get(identity.tenantId, identity.userId, runId, tool) as Record<string, unknown> | undefined;
    if (!row) return null;
    const grant = rowToTaskGrant(row);
    if (grant.expiresAt <= Date.now()) {
      db.prepare(
        "DELETE FROM task_grants WHERE tenant_id = ? AND user_id = ? AND run_id = ? AND tool = ?",
      ).run(identity.tenantId, identity.userId, runId, tool);
      return null;
    }
    return grant;
  } finally {
    db.close();
  }
}

export function listTaskGrants(identity: Identity, runId?: string): TaskGrant[] {
  const db = open();
  if (!db) return [];
  try {
    const rows = runId
      ? (db
          .prepare(
            "SELECT * FROM task_grants WHERE tenant_id = ? AND user_id = ? AND run_id = ? ORDER BY tool",
          )
          .all(identity.tenantId, identity.userId, runId) as Array<Record<string, unknown>>)
      : (db
          .prepare(
            "SELECT * FROM task_grants WHERE tenant_id = ? AND user_id = ? ORDER BY run_id, tool",
          )
          .all(identity.tenantId, identity.userId) as Array<Record<string, unknown>>);
    const now = Date.now();
    return rows.map(rowToTaskGrant).filter((grant) => grant.expiresAt > now);
  } finally {
    db.close();
  }
}

/**
 * Explicit run-end cleanup: removes every grant bound to a run,
 * whatever identity created it (run ids are globally unique).
 * The run-close path calls this; it is a complement to, not a
 * substitute for, the use-time liveness check — a grant whose
 * cleanup was missed (process death between finish and cleanup)
 * is still inert because its run is no longer running.
 * Returns the number of grants removed.
 */
export function endTaskGrantsForRun(runId: string): number {
  const db = open();
  if (!db) return 0;
  try {
    const outcome = db.prepare("DELETE FROM task_grants WHERE run_id = ?").run(runId) as {
      changes?: number;
    };
    return outcome.changes ?? 0;
  } finally {
    db.close();
  }
}

// --- Tool-call outcome records (cycle 126, R5) ------------------------------

/** How long a recorded tool-call outcome is replayable. Matches
 *  the permission TTL so one approval window has one horizon. */
const TOOL_CALL_OUTCOME_TTL_MS = PERMISSION_REQUEST_TTL_MS;

export interface ToolCallOutcome {
  identityHash: string;
  outcomeJson: string;
}

/**
 * The recorded outcome of an executed tool call, addressed by
 * the call's full replay identity (cycle 147, item 19): the
 * authenticated workspace scope (tenant, user, conversation),
 * the tool, the caller-supplied invocation id, and the digest
 * of the call's canonical arguments — content included. A hit
 * is therefore possible only for a call that is provably the
 * same invocation of the same operation in the same workspace:
 * a genuine retry. Every other combination — a recycled id, a
 * different conversation, different content under a lookalike
 * summary — misses and executes on its own. Distinct calls that
 * share an invocation id coexist as separate rows (the digest
 * is part of the key), so recording one never overwrites
 * another's outcome and a later genuine retry of either still
 * finds its own.
 */
export function getToolCallOutcome(
  identity: Identity,
  conversationId: string,
  tool: string,
  toolCallId: string,
  identityHash: string,
): ToolCallOutcome | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        `SELECT identity_hash, outcome_json FROM tool_call_outcomes_v2
         WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? AND tool = ? AND tool_call_id = ? AND identity_hash = ?`,
      )
      .get(identity.tenantId, identity.userId, conversationId, tool, toolCallId, identityHash) as
      | { identity_hash: string; outcome_json: string }
      | undefined;
    return row
      ? { identityHash: String(row.identity_hash), outcomeJson: String(row.outcome_json) }
      : null;
  } finally {
    db.close();
  }
}

export function recordToolCallOutcome(
  identity: Identity,
  conversationId: string,
  tool: string,
  toolCallId: string,
  identityHash: string,
  outcomeJson: string,
): void {
  const db = open();
  if (!db) return;
  try {
    const now = Date.now();
    db.prepare("DELETE FROM tool_call_outcomes_v2 WHERE created_at <= ?").run(
      now - TOOL_CALL_OUTCOME_TTL_MS,
    );
    db.prepare(
      `INSERT INTO tool_call_outcomes_v2 (tenant_id, user_id, conversation_id, tool, tool_call_id, identity_hash, outcome_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, user_id, conversation_id, tool, tool_call_id, identity_hash)
       DO UPDATE SET outcome_json = excluded.outcome_json, created_at = excluded.created_at`,
    ).run(
      identity.tenantId,
      identity.userId,
      conversationId,
      tool,
      toolCallId,
      identityHash,
      outcomeJson,
      now,
    );
  } finally {
    db.close();
  }
}

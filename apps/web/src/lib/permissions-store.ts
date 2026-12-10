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
export type PermissionDecision = "allow_once" | "always_allow" | "deny_once" | "always_deny";
export type PermissionRequestStatus = "pending" | "allowed" | "denied" | "expired";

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
}

export function permissionSummaryHash(tool: string, summary: string): string {
  return createHash("sha256").update(`${tool}\n${summary.trim().replace(/\s+/g, " ")}`).digest("hex");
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
    return db;
  } catch {
    return null;
  }
}

interface Identity {
  tenantId: string;
  userId: string;
}

export function getToolPolicy(identity: Identity, tool: string): ToolPolicy | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare("SELECT tool, mode, updated_at FROM tool_policies WHERE tenant_id = ? AND user_id = ? AND tool = ?")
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
      .prepare("SELECT tool, mode, updated_at FROM tool_policies WHERE tenant_id = ? AND user_id = ? ORDER BY tool")
      .all(identity.tenantId, identity.userId) as Array<{ tool: string; mode: string; updated_at: number }>;
    return rows.map((row) => ({ tool: row.tool, mode: row.mode as PolicyMode, updatedAt: row.updated_at }));
  } finally {
    db.close();
  }
}

export function setToolPolicy(identity: Identity, tool: string, mode: PolicyMode | null): void {
  const db = open();
  if (!db) return;
  try {
    if (mode === null) {
      db.prepare("DELETE FROM tool_policies WHERE tenant_id = ? AND user_id = ? AND tool = ?")
        .run(identity.tenantId, identity.userId, tool);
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
    createdAt: Number(row.created_at),
    decidedAt: row.decided_at === null || row.decided_at === undefined ? null : Number(row.decided_at),
  };
}

export function createPermissionRequest(input: {
  id: string;
  identity: Identity;
  conversationId: string;
  tool: string;
  summary: string;
}): PermissionRequestRecord {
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
    createdAt: Date.now(),
    decidedAt: null,
  };
  const db = open();
  if (!db) return record;
  try {
    db.prepare(
      `INSERT INTO permission_requests
       (id, tenant_id, user_id, conversation_id, tool, summary, summary_hash, status, decision, consumed, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, 0, ?, NULL)`,
    ).run(
      record.id, record.tenantId, record.userId, record.conversationId,
      record.tool, record.summary, record.summaryHash, record.createdAt,
    );
    return record;
  } finally {
    db.close();
  }
}

export function getPermissionRequest(identity: Identity, id: string): PermissionRequestRecord | null {
  const db = open();
  if (!db) return null;
  try {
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
    const limit = Math.min(Math.max(filter.limit ?? 30, 1), 100);
    const rows = filter.conversationId
      ? (db
          .prepare(
            "SELECT * FROM permission_requests WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? ORDER BY created_at DESC LIMIT ?",
          )
          .all(identity.tenantId, identity.userId, filter.conversationId, limit) as Array<Record<string, unknown>>)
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
    const current = db
      .prepare("SELECT * FROM permission_requests WHERE tenant_id = ? AND user_id = ? AND id = ?")
      .get(identity.tenantId, identity.userId, id) as Record<string, unknown> | undefined;
    if (!current || String(current.status) !== "pending") return current ? rowToRecord(current) : null;
    const status: PermissionRequestStatus =
      decision === "allow_once" || decision === "always_allow" ? "allowed" : "denied";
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
export function consumeOneShotGrant(identity: Identity, tool: string, summaryHash: string): boolean {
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
    db.prepare("UPDATE permission_requests SET consumed = 1 WHERE id = ? AND consumed = 0").run(row.id);
    return true;
  } finally {
    db.close();
  }
}

/**
 * Expires every still-pending request of one conversation (cycle
 * 115): a permission card must never outlive the run that created
 * it. When a chat run closes — finished, cancelled, failed, or
 * interrupted by a process death — its undecided requests become
 * "expired": no longer actionable, and a late click is rejected by
 * the decision endpoint instead of being recorded against a dead
 * run (battery attempt 3, build 2: the run completed in the
 * background while its card stayed pending, and the user's
 * "Allow once" was silently recorded after the run was over).
 * Requests already decided are untouched — an "allow once" the
 * user granted while the run was alive stays consumable by the
 * agent's next identical call. Scoped by conversation because
 * every request in a conversation belongs to that conversation's
 * runs, delegated child runs included (they execute inside the
 * parent run's lifetime, in the same conversation). Returns the
 * expired request ids.
 */
export function expirePendingPermissionRequests(identity: Identity, conversationId: string): string[] {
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

export function markRequestConsumed(id: string): void {
  const db = open();
  if (!db) return;
  try {
    db.prepare("UPDATE permission_requests SET consumed = 1 WHERE id = ?").run(id);
  } finally {
    db.close();
  }
}

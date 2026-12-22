import { DatabaseSync } from "node:sqlite";
import type {
  AuthorizationCardRef,
  MethodCandidate,
  OperationIntent,
  RouteCheckpoint,
  RouteOutcome,
} from "./capability-methods/method-source";

/**
 * The router decision journal (core engine F1, design §1.6):
 * every `routeOperation` call writes exactly one record here —
 * routed, needs_authorization, denied and unavailable alike —
 * with the candidates considered, the authorization filters that
 * removed candidates (named), any source failures, and, for
 * card outcomes, the route checkpoint the card carries.
 *
 * Stored in the worker state database beside the permission
 * records, in the same self-migrating bootstrap style
 * (`CREATE TABLE IF NOT EXISTS`, no numbered migration).
 */

export interface RouterDecisionRecord {
  decisionId: string;
  tenantId: string;
  userId: string;
  conversationId: string;
  runId: string | null;
  profile: string;
  intent: OperationIntent;
  candidates: MethodCandidate[];
  filters: string[];
  sourceErrors: string[];
  outcome: RouteOutcome["outcome"];
  chosenMethodId: string | null;
  reason: string | null;
  card: AuthorizationCardRef | null;
  checkpoint: RouteCheckpoint | null;
  resumedFromDecisionId: string | null;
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
      `CREATE TABLE IF NOT EXISTS router_decisions (
        decision_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        run_id TEXT,
        profile TEXT NOT NULL,
        intent_json TEXT NOT NULL,
        candidates_json TEXT NOT NULL,
        filters_json TEXT NOT NULL,
        source_errors_json TEXT NOT NULL,
        outcome TEXT NOT NULL,
        chosen_method_id TEXT,
        reason TEXT,
        card_request_id TEXT,
        checkpoint_json TEXT,
        resumed_from_decision_id TEXT,
        created_at INTEGER NOT NULL
      )`,
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS router_decisions_lookup
       ON router_decisions (tenant_id, user_id, conversation_id, created_at)`,
    );
    return db;
  } catch {
    return null;
  }
}

function rowToRecord(row: Record<string, unknown>): RouterDecisionRecord {
  const parse = <T>(value: unknown, fallback: T): T => {
    if (typeof value !== "string") return fallback;
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  };
  return {
    decisionId: String(row.decision_id),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    conversationId: String(row.conversation_id),
    runId: typeof row.run_id === "string" ? row.run_id : null,
    profile: String(row.profile),
    intent: parse<OperationIntent>(row.intent_json, undefined as never),
    candidates: parse<MethodCandidate[]>(row.candidates_json, []),
    filters: parse<string[]>(row.filters_json, []),
    sourceErrors: parse<string[]>(row.source_errors_json, []),
    outcome: String(row.outcome) as RouteOutcome["outcome"],
    chosenMethodId: typeof row.chosen_method_id === "string" ? row.chosen_method_id : null,
    reason: typeof row.reason === "string" ? row.reason : null,
    card: null,
    checkpoint: parse<RouteCheckpoint | null>(row.checkpoint_json, null),
    resumedFromDecisionId:
      typeof row.resumed_from_decision_id === "string" ? row.resumed_from_decision_id : null,
    createdAt: Number(row.created_at),
  };
}

export function recordRouterDecision(
  input: Omit<RouterDecisionRecord, "createdAt" | "card"> & { card?: AuthorizationCardRef | null },
): RouterDecisionRecord {
  const record: RouterDecisionRecord = {
    ...input,
    card: input.card ?? input.checkpoint?.card ?? null,
    createdAt: Date.now(),
  };
  const db = open();
  if (!db) return record;
  try {
    db.prepare(
      `INSERT INTO router_decisions
       (decision_id, tenant_id, user_id, conversation_id, run_id, profile, intent_json,
        candidates_json, filters_json, source_errors_json, outcome, chosen_method_id, reason,
        card_request_id, checkpoint_json, resumed_from_decision_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.decisionId,
      record.tenantId,
      record.userId,
      record.conversationId,
      record.runId,
      record.profile,
      JSON.stringify(record.intent),
      JSON.stringify(record.candidates),
      JSON.stringify(record.filters),
      JSON.stringify(record.sourceErrors),
      record.outcome,
      record.chosenMethodId,
      record.reason,
      record.card?.requestId ?? record.card?.id ?? null,
      record.checkpoint ? JSON.stringify(record.checkpoint) : null,
      record.resumedFromDecisionId,
      record.createdAt,
    );
    return record;
  } finally {
    db.close();
  }
}

export function listRouterDecisions(
  identity: { tenantId: string; userId: string },
  filter: { conversationId?: string; limit?: number } = {},
): RouterDecisionRecord[] {
  const db = open();
  if (!db) return [];
  try {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = filter.conversationId
      ? (db
          .prepare(
            `SELECT * FROM router_decisions
             WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?
             ORDER BY created_at ASC LIMIT ?`,
          )
          .all(identity.tenantId, identity.userId, filter.conversationId, limit) as Array<
          Record<string, unknown>
        >)
      : (db
          .prepare(
            `SELECT * FROM router_decisions
             WHERE tenant_id = ? AND user_id = ?
             ORDER BY created_at ASC LIMIT ?`,
          )
          .all(identity.tenantId, identity.userId, limit) as Array<Record<string, unknown>>);
    return rows.map((row) => {
      const record = rowToRecord(row);
      record.card = record.checkpoint?.card ?? null;
      return record;
    });
  } finally {
    db.close();
  }
}

export function getRouterDecision(
  identity: { tenantId: string; userId: string },
  decisionId: string,
): RouterDecisionRecord | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        "SELECT * FROM router_decisions WHERE tenant_id = ? AND user_id = ? AND decision_id = ?",
      )
      .get(identity.tenantId, identity.userId, decisionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const record = rowToRecord(row);
    record.card = record.checkpoint?.card ?? null;
    return record;
  } finally {
    db.close();
  }
}

/**
 * The route checkpoint a card carries, looked up by the card's
 * own id (the permission request id for bridge cards, the card
 * id otherwise). The permission resumption dispatcher uses this
 * to re-enter the router for an approved request instead of
 * blindly executing its stored payload.
 */
export function getRouteCheckpointByCard(cardId: string): RouteCheckpoint | null {
  const db = open();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        `SELECT checkpoint_json FROM router_decisions
         WHERE card_request_id = ? AND checkpoint_json IS NOT NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(cardId) as { checkpoint_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.checkpoint_json) as RouteCheckpoint;
    } catch {
      return null;
    }
  } finally {
    db.close();
  }
}

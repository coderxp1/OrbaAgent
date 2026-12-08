import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Durable journal + live registry for chat runs.
 *
 * Until 2026-12-07 a chat run lived and died with its HTTP stream:
 * closing or refreshing the browser cancelled the run, and because
 * conversation history is kept client-side, the work simply vanished.
 * Product requirement (paul, 2026-12-07): long-running tasks continue
 * server-side when the browser is refreshed or closed; the user can
 * monitor, cancel and resume them, and returning to the conversation
 * shows the completed work.
 *
 * The journal (SQLite, next to the projects database like the other
 * durable stores) records each run's identity, status and the
 * assistant text it produced, so a later client can fold the result
 * back into the conversation. The registry holds the live
 * AbortController per run so cancellation is an explicit, authorized
 * action (POST /api/chat/runs) instead of a side effect of a socket
 * closing. Runs that were still marked running when the process
 * started are failed as interrupted — the process that owned them is
 * gone, and claiming otherwise would be a false recovery.
 */

export type ChatRunStatus = "running" | "completed" | "cancelled" | "failed" | "interrupted";

export interface ChatRunRecord {
  runId: string;
  traceId: string;
  conversationId: string;
  tenantId: string;
  userId: string;
  status: ChatRunStatus;
  text: string;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export function chatRunsDbFile(): string | undefined {
  const explicit = process.env.ORBA_CHAT_RUNS_DB_FILE?.trim();
  if (explicit) return explicit;
  const projects = process.env.ORBA_PROJECT_DB_FILE?.trim();
  if (projects) return path.join(path.dirname(projects), "orba-chat-runs.sqlite");
  return undefined;
}

export class ChatRunStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_runs (
        run_id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS chat_runs_conversation ON chat_runs (conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS chat_runs_trace ON chat_runs (trace_id);
    `);
    // A previous process died with runs in flight: those runs are not
    // recoverable (their orchestrator is gone), so record them honestly
    // as interrupted instead of leaving them "running" forever.
    this.db
      .prepare("UPDATE chat_runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'")
      .run(Date.now());
  }

  start(record: { runId: string; traceId: string; conversationId: string; tenantId: string; userId: string }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO chat_runs (run_id, trace_id, conversation_id, tenant_id, user_id, status, text, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'running', '', ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET status = 'running', updated_at = excluded.updated_at`,
      )
      .run(record.runId, record.traceId, record.conversationId, record.tenantId, record.userId, now, now);
  }

  appendText(runId: string, delta: string): void {
    if (!delta) return;
    this.db
      .prepare("UPDATE chat_runs SET text = text || ?, updated_at = ? WHERE run_id = ? AND status = 'running'")
      .run(delta, Date.now(), runId);
  }

  finish(runId: string, status: Exclude<ChatRunStatus, "running">): void {
    const now = Date.now();
    this.db
      .prepare("UPDATE chat_runs SET status = ?, updated_at = ?, finished_at = ? WHERE run_id = ? AND status = 'running'")
      .run(status, now, now, runId);
  }

  getByTrace(traceId: string, tenantId: string, userId: string): ChatRunRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM chat_runs WHERE trace_id = ? AND tenant_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(traceId, tenantId, userId) as Record<string, unknown> | undefined;
    return row ? toRecord(row) : undefined;
  }

  listForConversation(conversationId: string, tenantId: string, userId: string): ChatRunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM chat_runs WHERE conversation_id = ? AND tenant_id = ? AND user_id = ? ORDER BY created_at ASC")
      .all(conversationId, tenantId, userId) as unknown as Record<string, unknown>[];
    return rows.map(toRecord);
  }
}

function toRecord(row: Record<string, unknown>): ChatRunRecord {
  return {
    runId: String(row.run_id),
    traceId: String(row.trace_id),
    conversationId: String(row.conversation_id),
    tenantId: String(row.tenant_id),
    userId: String(row.user_id),
    status: String(row.status) as ChatRunStatus,
    text: String(row.text ?? ""),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
  };
}

type StoreCache = Map<string, ChatRunStore>;
const cacheKey = Symbol.for("orba.chatRunStores");
function cache(): StoreCache {
  const g = globalThis as unknown as Record<symbol, StoreCache | undefined>;
  if (!g[cacheKey]) g[cacheKey] = new Map();
  return g[cacheKey] as StoreCache;
}

export function getChatRunStore(): ChatRunStore | undefined {
  const file = chatRunsDbFile();
  if (!file) return undefined;
  const existing = cache().get(file);
  if (existing) return existing;
  try {
    const store = new ChatRunStore(file);
    cache().set(file, store);
    return store;
  } catch {
    return undefined;
  }
}

// --- Live run registry (cancellation) -------------------------------------

const registryKey = Symbol.for("orba.chatRunControllers");
function registry(): Map<string, AbortController> {
  const g = globalThis as unknown as Record<symbol, Map<string, AbortController> | undefined>;
  if (!g[registryKey]) g[registryKey] = new Map();
  return g[registryKey] as Map<string, AbortController>;
}

export function registerRunController(runId: string, controller: AbortController): void {
  registry().set(runId, controller);
}

export function unregisterRunController(runId: string): void {
  registry().delete(runId);
}

export function cancelRegisteredRun(runId: string): boolean {
  const controller = registry().get(runId);
  if (!controller) return false;
  controller.abort();
  return true;
}

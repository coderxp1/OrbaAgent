import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Server-side conversation store (paul, 2026-12-08).
 *
 * Conversation history used to live only in each browser's
 * localStorage ("orba_recent_sessions"), so a conversation created
 * in one browser was invisible in every other browser signed in to
 * the same account — the original HeyGen promotional conversation
 * could not be found from the staging test browser for exactly this
 * reason. Conversations, like projects and artifacts, belong to the
 * authenticated account, not to a browser.
 *
 * This store persists conversations per (tenant, user) in SQLite
 * next to the other durable stores. The client keeps localStorage
 * as a cache and syncs through /api/chat/conversations: on load it
 * merges server and local state (newest updatedAt wins per
 * conversation) and pushes local-only conversations up; while
 * chatting it upserts the active conversation. Message payloads are
 * stored as opaque JSON — the server never interprets them.
 */

export interface StoredConversation {
  id: string;
  title: string;
  messages: unknown[];
  createdAt: number;
  updatedAt: number;
}

export interface ConversationOwner {
  tenantId: string;
  userId: string;
}

const MAX_MESSAGES_BYTES = 4 * 1024 * 1024;
const MAX_CONVERSATIONS = 200;

export function conversationsDbFile(): string | undefined {
  const explicit = process.env.ORBA_CONVERSATIONS_DB_FILE?.trim();
  if (explicit) return explicit;
  const projects = process.env.ORBA_PROJECT_DB_FILE?.trim();
  if (projects) return path.join(path.dirname(projects), "orba-conversations.sqlite");
  const runs = process.env.ORBA_CHAT_RUNS_DB_FILE?.trim();
  if (runs) return path.join(path.dirname(runs), "orba-conversations.sqlite");
  return undefined;
}

export class ConversationStore {
  private db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        id TEXT NOT NULL,
        title TEXT NOT NULL,
        messages TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, user_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_owner_updated
        ON conversations (tenant_id, user_id, updated_at DESC);
    `);
  }

  list(owner: ConversationOwner): StoredConversation[] {
    const rows = this.db
      .prepare(
        `SELECT id, title, messages, created_at, updated_at FROM conversations
         WHERE tenant_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(owner.tenantId, owner.userId, MAX_CONVERSATIONS) as Array<{
      id: string;
      title: string;
      messages: string;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      messages: JSON.parse(row.messages) as unknown[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  get(owner: ConversationOwner, id: string): StoredConversation | undefined {
    return this.list(owner).find((c) => c.id === id);
  }

  /**
   * Insert or update one conversation. A stale copy never overwrites
   * a newer one: the incoming updatedAt must be at least the stored
   * value, which keeps multi-browser sync monotonic.
   */
  upsert(owner: ConversationOwner, conversation: StoredConversation): StoredConversation {
    const messagesJson = JSON.stringify(conversation.messages ?? []);
    if (messagesJson.length > MAX_MESSAGES_BYTES)
      throw new Error("Conversation exceeds the stored size limit");
    const existing = this.db
      .prepare(
        `SELECT created_at, updated_at FROM conversations WHERE tenant_id = ? AND user_id = ? AND id = ?`,
      )
      .get(owner.tenantId, owner.userId, conversation.id) as
      | { created_at: number; updated_at: number }
      | undefined;
    if (existing && conversation.updatedAt < existing.updated_at) {
      const stored = this.db
        .prepare(
          `SELECT title, messages FROM conversations WHERE tenant_id = ? AND user_id = ? AND id = ?`,
        )
        .get(owner.tenantId, owner.userId, conversation.id) as { title: string; messages: string };
      return {
        id: conversation.id,
        title: stored.title,
        messages: JSON.parse(stored.messages) as unknown[],
        createdAt: existing.created_at,
        updatedAt: existing.updated_at,
      };
    }
    const createdAt = existing ? existing.created_at : conversation.createdAt || conversation.updatedAt;
    this.db
      .prepare(
        `INSERT INTO conversations (tenant_id, user_id, id, title, messages, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, user_id, id) DO UPDATE SET
           title = excluded.title, messages = excluded.messages, updated_at = excluded.updated_at`,
      )
      .run(
        owner.tenantId,
        owner.userId,
        conversation.id,
        conversation.title,
        messagesJson,
        createdAt,
        conversation.updatedAt,
      );
    return { ...conversation, createdAt };
  }

  remove(owner: ConversationOwner, id: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM conversations WHERE tenant_id = ? AND user_id = ? AND id = ?`)
      .run(owner.tenantId, owner.userId, id) as { changes?: number };
    return (result.changes ?? 0) > 0;
  }
}

type StoreCache = Map<string, ConversationStore>;
const cacheKey = Symbol.for("orba.conversationStores");
function cache(): StoreCache {
  const g = globalThis as unknown as Record<symbol, StoreCache | undefined>;
  if (!g[cacheKey]) g[cacheKey] = new Map();
  return g[cacheKey] as StoreCache;
}

export function getConversationStore(): ConversationStore | undefined {
  const file = conversationsDbFile();
  if (!file) return undefined;
  const existing = cache().get(file);
  if (existing) return existing;
  try {
    const store = new ConversationStore(file);
    cache().set(file, store);
    return store;
  } catch {
    return undefined;
  }
}

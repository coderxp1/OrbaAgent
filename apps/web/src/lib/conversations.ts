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
  /**
   * Conversation toolbar metadata (paul, 2026-12-08: pin,
   * rename, archive — server-persisted). The message-sync upsert
   * never touches these; they change only through updateMeta, so
   * a stale client copy can never unpin or un-rename a
   * conversation. titleOverride wins over the derived title.
   */
  pinned?: boolean;
  archived?: boolean;
  titleOverride?: string | null;
}

export interface ConversationMetaPatch {
  pinned?: boolean;
  archived?: boolean;
  titleOverride?: string | null;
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
    // Toolbar metadata columns, added after the original schema;
    // a duplicate-column error just means they already exist.
    for (const ddl of [
      "ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE conversations ADD COLUMN title_override TEXT",
    ]) {
      try {
        this.db.exec(ddl);
      } catch {
        /* column already present */
      }
    }
  }

  list(owner: ConversationOwner): StoredConversation[] {
    const rows = this.db
      .prepare(
        `SELECT id, title, messages, created_at, updated_at, pinned, archived, title_override FROM conversations
         WHERE tenant_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(owner.tenantId, owner.userId, MAX_CONVERSATIONS) as Array<{
      id: string;
      title: string;
      messages: string;
      created_at: number;
      updated_at: number;
      pinned: number;
      archived: number;
      title_override: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      messages: JSON.parse(row.messages) as unknown[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      pinned: row.pinned === 1,
      archived: row.archived === 1,
      titleOverride: row.title_override,
    }));
  }

  get(owner: ConversationOwner, id: string): StoredConversation | undefined {
    return this.list(owner).find((c) => c.id === id);
  }

  /** Exact stored-conversation counts for Settings → Analytics
   *  (the list() path caps at MAX_CONVERSATIONS and parses every
   *  transcript; a settings page only needs the counts). */
  count(owner: ConversationOwner): { total: number; archived: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(archived), 0) AS archived FROM conversations
         WHERE tenant_id = ? AND user_id = ?`,
      )
      .get(owner.tenantId, owner.userId) as { total: number; archived: number };
    return { total: Number(row.total), archived: Number(row.archived) };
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
      const stored = this.get(owner, conversation.id);
      if (stored) return stored;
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
    // The stored metadata (pin/archive/rename) is authoritative
    // and survives every message sync; return it with the record.
    const stored = this.get(owner, conversation.id);
    return stored ?? { ...conversation, createdAt };
  }

  /**
   * Applies a toolbar metadata change (pin / archive / rename)
   * without touching the messages or the sync ordering. Returns
   * the updated conversation, or undefined when it does not exist.
   */
  updateMeta(
    owner: ConversationOwner,
    id: string,
    patch: ConversationMetaPatch,
  ): StoredConversation | undefined {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (typeof patch.pinned === "boolean") {
      sets.push("pinned = ?");
      values.push(patch.pinned ? 1 : 0);
    }
    if (typeof patch.archived === "boolean") {
      sets.push("archived = ?");
      values.push(patch.archived ? 1 : 0);
    }
    if (patch.titleOverride !== undefined) {
      sets.push("title_override = ?");
      values.push(
        typeof patch.titleOverride === "string" && patch.titleOverride.trim()
          ? patch.titleOverride.trim().slice(0, 200)
          : null,
      );
    }
    if (!sets.length) return this.get(owner, id);
    this.db
      .prepare(
        `UPDATE conversations SET ${sets.join(", ")} WHERE tenant_id = ? AND user_id = ? AND id = ?`,
      )
      .run(...values, owner.tenantId, owner.userId, id);
    return this.get(owner, id);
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

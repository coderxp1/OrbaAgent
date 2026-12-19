import { createHash, randomBytes } from "node:crypto";
import { constants, closeSync, openSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const mcpKeyPrefix = "orba_mcp_key_";
type Owner = { tenantId: string; userId: string };

export function mcpKeysAllowed(owner: Owner): boolean {
  const pilot = process.env.ORBA_PRIVATE_STAGE_USER_ID;
  return Boolean(
    pilot &&
      owner.tenantId === pilot &&
      owner.userId === pilot &&
      process.env.ORBA_MCP_KEYS_DB_FILE,
  );
}

function withKeyStore<T>(run: (db: DatabaseSync) => T): T {
  const file = process.env.ORBA_MCP_KEYS_DB_FILE;
  if (!file || !isAbsolute(file)) throw new Error("MCP key store requires an absolute path");
  closeSync(
    openSync(file, constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600),
  );
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS mcp_keys (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        digest TEXT NOT NULL UNIQUE,
        PRIMARY KEY (tenant_id, user_id)
      ) STRICT;`);
    return run(db);
  } finally {
    db.close();
  }
}

function digest(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

export function createMcpKey(owner: Owner) {
  const token = mcpKeyPrefix + randomBytes(32).toString("base64url");
  const changes = withKeyStore(
    (db) =>
      db
        .prepare(
          "INSERT INTO mcp_keys VALUES (?, ?, ?) ON CONFLICT (tenant_id, user_id) DO NOTHING",
        )
        .run(owner.tenantId, owner.userId, digest(token)).changes,
  );
  return changes ? { token, expiresAt: null } : null;
}

export function hasMcpKey(owner: Owner) {
  return withKeyStore((db) =>
    Boolean(
      db
        .prepare("SELECT 1 FROM mcp_keys WHERE tenant_id = ? AND user_id = ?")
        .get(owner.tenantId, owner.userId),
    ),
  );
}

export function revokeMcpKey(owner: Owner) {
  withKeyStore((db) =>
    db
      .prepare("DELETE FROM mcp_keys WHERE tenant_id = ? AND user_id = ?")
      .run(owner.tenantId, owner.userId),
  );
}

export function mcpKeyOwner(token: string): Owner | null {
  const pilot = process.env.ORBA_PRIVATE_STAGE_USER_ID;
  if (!pilot || !/^orba_mcp_key_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const owner = { tenantId: pilot, userId: pilot };
  if (!mcpKeysAllowed(owner)) return null;
  const matches = withKeyStore((db) =>
    db
      .prepare("SELECT 1 FROM mcp_keys WHERE digest = ? AND tenant_id = ? AND user_id = ?")
      .get(digest(token), owner.tenantId, owner.userId),
  );
  return matches ? owner : null;
}

/**
 * The platform connection key (paul, 2026-12-08): a single MCP key
 * owned by the platform itself, used by the Langdock workspace's
 * Orba Execution connection. It belongs to no user and grants no
 * execution by itself — execution calls through it additionally
 * require a per-run token (see run-token.ts) that binds the call
 * to the requesting user and conversation.
 */
export const MCP_PLATFORM_OWNER: Owner = { tenantId: "platform", userId: "platform" };

export function createPlatformMcpKey() {
  if (!process.env.ORBA_MCP_KEYS_DB_FILE) return null;
  const token = mcpKeyPrefix + randomBytes(32).toString("base64url");
  const changes = withKeyStore(
    (db) =>
      db
        .prepare(
          "INSERT INTO mcp_keys VALUES (?, ?, ?) ON CONFLICT (tenant_id, user_id) DO NOTHING",
        )
        .run(MCP_PLATFORM_OWNER.tenantId, MCP_PLATFORM_OWNER.userId, digest(token)).changes,
  );
  return changes ? { token, expiresAt: null } : null;
}

export function hasPlatformMcpKey(): boolean {
  if (!process.env.ORBA_MCP_KEYS_DB_FILE) return false;
  return withKeyStore((db) =>
    Boolean(
      db
        .prepare("SELECT 1 FROM mcp_keys WHERE tenant_id = ? AND user_id = ?")
        .get(MCP_PLATFORM_OWNER.tenantId, MCP_PLATFORM_OWNER.userId),
    ),
  );
}

export function revokePlatformMcpKey() {
  if (!process.env.ORBA_MCP_KEYS_DB_FILE) return;
  withKeyStore((db) =>
    db
      .prepare("DELETE FROM mcp_keys WHERE tenant_id = ? AND user_id = ?")
      .run(MCP_PLATFORM_OWNER.tenantId, MCP_PLATFORM_OWNER.userId),
  );
}

export function mcpPlatformKeyMatches(token: string): boolean {
  if (!process.env.ORBA_MCP_KEYS_DB_FILE) return false;
  if (!/^orba_mcp_key_[A-Za-z0-9_-]{43}$/.test(token)) return false;
  return withKeyStore((db) =>
    Boolean(
      db
        .prepare("SELECT 1 FROM mcp_keys WHERE tenant_id = ? AND user_id = ? AND digest = ?")
        .get(MCP_PLATFORM_OWNER.tenantId, MCP_PLATFORM_OWNER.userId, digest(token)),
    ),
  );
}

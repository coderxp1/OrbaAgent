import { DatabaseSync } from "node:sqlite";
import { publicOrigin } from "@/lib/supabase/env";
import type {
  DesktopGrantRecord,
  DesktopGrantStore,
  GrantClientType,
} from "./desktop-handoff";

/**
 * Desktop sign-in grant storage in the web app's OWN database
 * (WS-1 architecture change, paul 2026-12-09 §1).
 *
 * The original design stored grants in a Supabase table reached with the
 * service-role key. That was the handoff path's ONLY privileged operation:
 * the finish route already holds the user's session through the ordinary
 * cookie client, and the redeem route sets the session with the anon-key
 * client. Grant storage needs no Supabase privilege at all, so it now lives
 * in the same node:sqlite worker-state database the platform already runs
 * for delegations, permissions and chat runs — one less reason for any
 * deployment, staging included, to hold an unrestricted service-role key,
 * and no grant ever touches the Supabase project that staging shares with
 * production.
 *
 * Isolation properties:
 * - The database file is per-deployment, so a grant created by staging can
 *   never be redeemed by production (or vice versa) — they are different
 *   files on different machines.
 * - Every row is additionally namespaced by `environment` (see
 *   {@link grantEnvironment}); a store only ever takes rows from its own
 *   namespace, as defense in depth if a database file were ever shared.
 * - Codes are stored only as SHA-256 digests and sessions only as
 *   AES-256-GCM ciphertext (see desktop-handoff.ts); redemption is one
 *   atomic DELETE … RETURNING, so a code can be consumed exactly once.
 * - Expired rows are swept on every grant creation and every take.
 */

export function grantEnvironment(env: Record<string, string | undefined> = process.env): string {
  const explicit = (env.ORBA_ENVIRONMENT || "").trim();
  if (explicit) return explicit;
  return publicOrigin(env);
}

function defaultDbFile(env: Record<string, string | undefined>): string | null {
  const path = env.ORBA_PROJECT_WORKER_STATE_DB;
  return path && path.trim() ? path : null;
}

export interface SqliteGrantStoreOptions {
  /** Database file; defaults to ORBA_PROJECT_WORKER_STATE_DB. */
  dbFile?: string;
  /** Environment namespace; defaults to {@link grantEnvironment}. */
  environment?: string;
  env?: Record<string, string | undefined>;
  /**
   * Client family this store serves (EXTENSION-AUTH-DECISION M3/R1.1).
   * Inserts stamp this type unless the record carries one; takes,
   * peeks and burns only ever touch rows of this type. Defaults to
   * "desktop" — including for rows written before the client_type
   * column existed, which the schema migration stamps as desktop.
   */
  clientType?: GrantClientType;
}

interface GrantRow {
  code_hash: string;
  challenge: string;
  session_ciphertext: string;
  expires_at: string;
  client_type: string;
  user_id: string | null;
  device_id: string | null;
  device_public_key: string | null;
  extension_id: string | null;
}

const GRANT_COLUMNS =
  "code_hash, challenge, session_ciphertext, expires_at, client_type, user_id, device_id, device_public_key, extension_id";

function rowToRecord(row: GrantRow): DesktopGrantRecord {
  return {
    codeHash: row.code_hash,
    challenge: row.challenge,
    sessionCiphertext: row.session_ciphertext,
    expiresAt: row.expires_at,
    clientType: row.client_type === "extension" ? "extension" : "desktop",
    ...(row.user_id ? { userId: row.user_id } : {}),
    ...(row.device_id ? { deviceId: row.device_id } : {}),
    ...(row.device_public_key ? { devicePublicKey: row.device_public_key } : {}),
    ...(row.extension_id ? { extensionId: row.extension_id } : {}),
  };
}

export function sqliteDesktopGrantStore(options: SqliteGrantStoreOptions = {}): DesktopGrantStore {
  const env = options.env ?? process.env;
  const environment = options.environment ?? grantEnvironment(env);
  const dbFile = options.dbFile ?? defaultDbFile(env);
  const clientType: GrantClientType = options.clientType ?? "desktop";

  function open(): DatabaseSync {
    if (!dbFile) throw new Error("Desktop grant store is not configured");
    const db = new DatabaseSync(dbFile);
    db.exec(
      `CREATE TABLE IF NOT EXISTS desktop_grants (
        code_hash TEXT PRIMARY KEY,
        challenge TEXT NOT NULL,
        session_ciphertext TEXT NOT NULL,
        environment TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        client_type TEXT NOT NULL DEFAULT 'desktop',
        user_id TEXT,
        device_id TEXT,
        device_public_key TEXT,
        extension_id TEXT
      )`,
    );
    // Databases created before client-type separation have none of the
    // new columns. Add them in place; the client_type default stamps
    // every pre-existing row as a desktop row (M3).
    const columns = new Set(
      (db.prepare(`PRAGMA table_info(desktop_grants)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    const additions: Array<[string, string]> = [
      ["client_type", "TEXT NOT NULL DEFAULT 'desktop'"],
      ["user_id", "TEXT"],
      ["device_id", "TEXT"],
      ["device_public_key", "TEXT"],
      ["extension_id", "TEXT"],
    ];
    for (const [name, ddl] of additions) {
      if (!columns.has(name)) db.exec(`ALTER TABLE desktop_grants ADD COLUMN ${name} ${ddl}`);
    }
    return db;
  }

  return {
    async insert(record: DesktopGrantRecord) {
      const db = open();
      try {
        db.prepare(
          `INSERT INTO desktop_grants (code_hash, challenge, session_ciphertext, environment, expires_at, client_type, user_id, device_id, device_public_key, extension_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          record.codeHash,
          record.challenge,
          record.sessionCiphertext,
          environment,
          record.expiresAt,
          record.clientType ?? clientType,
          record.userId ?? null,
          record.deviceId ?? null,
          record.devicePublicKey ?? null,
          record.extensionId ?? null,
        );
      } finally {
        db.close();
      }
    },
    async take(codeHash: string, challenge: string, nowIso: string) {
      const db = open();
      try {
        db.prepare(`DELETE FROM desktop_grants WHERE expires_at <= ?`).run(nowIso);
        const row = db
          .prepare(
            `DELETE FROM desktop_grants
             WHERE code_hash = ? AND challenge = ? AND environment = ? AND client_type = ? AND expires_at > ?
             RETURNING ${GRANT_COLUMNS}`,
          )
          .get(codeHash, challenge, environment, clientType, nowIso) as GrantRow | undefined;
        return row ? rowToRecord(row) : null;
      } finally {
        db.close();
      }
    },
    async peek(codeHash: string, challenge: string, nowIso: string) {
      const db = open();
      try {
        const row = db
          .prepare(
            `SELECT ${GRANT_COLUMNS} FROM desktop_grants
             WHERE code_hash = ? AND challenge = ? AND environment = ? AND client_type = ? AND expires_at > ?`,
          )
          .get(codeHash, challenge, environment, clientType, nowIso) as GrantRow | undefined;
        return row ? rowToRecord(row) : null;
      } finally {
        db.close();
      }
    },
    async peekByChallenge(challenge: string, nowIso: string) {
      const db = open();
      try {
        const row = db
          .prepare(
            `SELECT ${GRANT_COLUMNS} FROM desktop_grants
             WHERE challenge = ? AND environment = ? AND client_type = ? AND expires_at > ?`,
          )
          .get(challenge, environment, clientType, nowIso) as GrantRow | undefined;
        return row ? rowToRecord(row) : null;
      } finally {
        db.close();
      }
    },
    async takeByChallenge(challenge: string, nowIso: string) {
      const db = open();
      try {
        db.prepare(`DELETE FROM desktop_grants WHERE expires_at <= ?`).run(nowIso);
        const row = db
          .prepare(
            `DELETE FROM desktop_grants
             WHERE challenge = ? AND environment = ? AND client_type = ? AND expires_at > ?
             RETURNING ${GRANT_COLUMNS}`,
          )
          .get(challenge, environment, clientType, nowIso) as GrantRow | undefined;
        return row ? rowToRecord(row) : null;
      } finally {
        db.close();
      }
    },
    async burnByChallenge(challenge: string) {
      const db = open();
      try {
        db.prepare(
          `DELETE FROM desktop_grants WHERE challenge = ? AND environment = ? AND client_type = ?`,
        ).run(challenge, environment, clientType);
      } finally {
        db.close();
      }
    },
    async purgeExpired(nowIso: string) {
      const db = open();
      try {
        db.prepare(`DELETE FROM desktop_grants WHERE expires_at <= ?`).run(nowIso);
      } finally {
        db.close();
      }
    },
  };
}

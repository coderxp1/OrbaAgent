import { DatabaseSync } from "node:sqlite";
import { publicOrigin } from "@/lib/supabase/env";
import type { DesktopGrantRecord, DesktopGrantStore } from "./desktop-handoff";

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
}

export function sqliteDesktopGrantStore(options: SqliteGrantStoreOptions = {}): DesktopGrantStore {
  const env = options.env ?? process.env;
  const environment = options.environment ?? grantEnvironment(env);
  const dbFile = options.dbFile ?? defaultDbFile(env);

  function open(): DatabaseSync {
    if (!dbFile) throw new Error("Desktop grant store is not configured");
    const db = new DatabaseSync(dbFile);
    db.exec(
      `CREATE TABLE IF NOT EXISTS desktop_grants (
        code_hash TEXT PRIMARY KEY,
        challenge TEXT NOT NULL,
        session_ciphertext TEXT NOT NULL,
        environment TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
    );
    return db;
  }

  return {
    async insert(record: DesktopGrantRecord) {
      const db = open();
      try {
        db.prepare(
          `INSERT INTO desktop_grants (code_hash, challenge, session_ciphertext, environment, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(record.codeHash, record.challenge, record.sessionCiphertext, environment, record.expiresAt);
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
             WHERE code_hash = ? AND challenge = ? AND environment = ? AND expires_at > ?
             RETURNING code_hash, challenge, session_ciphertext, expires_at`,
          )
          .get(codeHash, challenge, environment, nowIso) as
          | { code_hash: string; challenge: string; session_ciphertext: string; expires_at: string }
          | undefined;
        if (!row) return null;
        return {
          codeHash: row.code_hash,
          challenge: row.challenge,
          sessionCiphertext: row.session_ciphertext,
          expiresAt: row.expires_at,
        };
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

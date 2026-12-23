import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { grantEnvironment } from "./desktop-grant-store";
import type { DeviceScope } from "./device-token";

/**
 * Device registry, audit journal and channel bookkeeping for the
 * browser-extension device family (EXTENSION-AUTH-DECISION R1.6,
 * R4, R5.3, R6). Lives in the same worker-state SQLite database as
 * the grants, permissions and chat runs — the registry lookup on
 * every device request (R4.1) is a local indexed read.
 *
 * Revocation model (R4): `revoked` and `expired` are terminal for a
 * (deviceId, publicKey) pair. A revoked device is never reactivated;
 * re-pairing is a new deviceId and a new keypair (the extension
 * generates both fresh), enforced here by refusing registration of a
 * deviceId that already exists under a different key or account, and
 * by refusing activation of a terminal row.
 */

export type DeviceState = "pending_redeem" | "active" | "revoked" | "expired";

export interface DeviceRecord {
  deviceId: string;
  tenantId: string;
  userId: string;
  publicKey: string;
  clientType: "extension";
  label: string | null;
  browser: string | null;
  extensionVersion: string | null;
  state: DeviceState;
  scopes: DeviceScope[];
  createdAt: number;
  pairedAt: number | null;
  lastSeenAt: number | null;
}

export interface DeviceAuditEntry {
  tenantId: string;
  userId: string;
  deviceId: string;
  /** R6.1: always "extension" for this family. */
  clientType: "extension";
  tokenId?: string | null;
  scope?: string | null;
  route?: string | null;
  action: string;
  origin?: string | null;
  tabScope?: string | null;
  commandId?: string | null;
  idempotencyKey?: string | null;
  sessionEpoch?: number | null;
  seq?: number | null;
  popOutcome?: string | null;
  resultSignatureOutcome?: string | null;
  revocationActor?: string | null;
  revocationReason?: string | null;
  /** R6.2: where the action executed. Device-executed work is "browser". */
  location?: string | null;
  outcome: string;
  detail?: string | null;
}

export interface DeviceStoreOptions {
  dbFile?: string;
  environment?: string;
  env?: Record<string, string | undefined>;
}

/** R5.3: this many compromise signals from one device auto-revoke it. */
export const COMPROMISE_SIGNAL_THRESHOLD = 5;

export class DeviceRegistrationConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceRegistrationConflict";
  }
}

interface DeviceRow {
  device_id: string;
  tenant_id: string;
  user_id: string;
  public_key: string;
  label: string | null;
  browser: string | null;
  extension_version: string | null;
  state: string;
  scopes: string;
  created_at: number;
  paired_at: number | null;
  last_seen_at: number | null;
}

function rowToDevice(row: DeviceRow): DeviceRecord {
  return {
    deviceId: row.device_id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    publicKey: row.public_key,
    clientType: "extension",
    label: row.label,
    browser: row.browser,
    extensionVersion: row.extension_version,
    state: row.state as DeviceState,
    scopes: JSON.parse(row.scopes) as DeviceScope[],
    createdAt: row.created_at,
    pairedAt: row.paired_at,
    lastSeenAt: row.last_seen_at,
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  client_type TEXT NOT NULL DEFAULT 'extension',
  label TEXT,
  browser TEXT,
  extension_version TEXT,
  state TEXT NOT NULL,
  scopes TEXT NOT NULL,
  environment TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  paired_at INTEGER,
  last_seen_at INTEGER
);
CREATE INDEX IF NOT EXISTS devices_user ON devices (tenant_id, user_id);
CREATE TABLE IF NOT EXISTS device_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  client_type TEXT NOT NULL,
  token_id TEXT,
  scope TEXT,
  route TEXT,
  action TEXT NOT NULL,
  origin TEXT,
  tab_scope TEXT,
  command_id TEXT,
  idempotency_key TEXT,
  session_epoch INTEGER,
  seq INTEGER,
  pop_outcome TEXT,
  result_signature_outcome TEXT,
  revocation_actor TEXT,
  revocation_reason TEXT,
  location TEXT,
  outcome TEXT NOT NULL,
  detail TEXT,
  environment TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS device_audit_device ON device_audit (device_id, ts);
CREATE TABLE IF NOT EXISTS device_pop_nonces (
  device_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, nonce)
);
CREATE TABLE IF NOT EXISTS device_signals (
  device_id TEXT NOT NULL,
  signal TEXT NOT NULL,
  count INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, signal)
);
CREATE TABLE IF NOT EXISTS device_channels (
  device_id TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL DEFAULT 0,
  open INTEGER NOT NULL DEFAULT 0,
  upgrade_nonce_hash TEXT,
  upgrade_expires_at INTEGER,
  updated_at INTEGER NOT NULL
);
`;

export interface DeviceStore {
  createPendingDevice(input: {
    deviceId: string;
    tenantId: string;
    userId: string;
    publicKey: string;
    label?: string | null;
    browser?: string | null;
    extensionVersion?: string | null;
    scopes: DeviceScope[];
    now: number;
  }): DeviceRecord;
  activateDevice(deviceId: string, now: number): DeviceRecord | null;
  getDevice(deviceId: string): DeviceRecord | null;
  listDevices(tenantId: string, userId: string): DeviceRecord[];
  touchDevice(deviceId: string, now: number): void;
  revokeDevice(
    deviceId: string,
    input: { actor: string; reason: string; now: number },
  ): DeviceRecord | null;
  expireDevice(deviceId: string, now: number): DeviceRecord | null;
  recordAudit(entry: DeviceAuditEntry, now: number): void;
  listAudit(filter: { deviceId?: string; tenantId?: string; userId?: string }): Array<
    DeviceAuditEntry & { ts: number }
  >;
  consumePopNonce(deviceId: string, nonce: string, now: number): boolean;
  recordSignal(
    deviceId: string,
    signal: string,
    now: number,
  ): { count: number; autoRevoked: boolean };
  signalCount(deviceId: string, signal: string): number;
  issueUpgradeNonce(deviceId: string, now: number): { nonce: string; expiresAt: number };
  confirmUpgradeNonce(deviceId: string, nonce: string, now: number): number | null;
  closeChannel(deviceId: string, now: number): void;
  channelState(deviceId: string): { epoch: number; open: boolean } | null;
}

export function sqliteDeviceStore(options: DeviceStoreOptions = {}): DeviceStore {
  const env = options.env ?? process.env;
  const environment = options.environment ?? grantEnvironment(env);
  const dbFile = options.dbFile ?? ((env.ORBA_PROJECT_WORKER_STATE_DB || "").trim() || null);

  function open(): DatabaseSync {
    if (!dbFile) throw new Error("Device store is not configured");
    const db = new DatabaseSync(dbFile);
    db.exec(SCHEMA);
    return db;
  }

  function getRow(db: DatabaseSync, deviceId: string): DeviceRow | undefined {
    return db
      .prepare("SELECT * FROM devices WHERE device_id = ? AND environment = ?")
      .get(deviceId, environment) as DeviceRow | undefined;
  }

  function setState(
    db: DatabaseSync,
    deviceId: string,
    state: DeviceState,
    now: number,
  ): DeviceRecord | null {
    db.prepare("UPDATE devices SET state = ? WHERE device_id = ? AND environment = ?").run(
      state,
      deviceId,
      environment,
    );
    if (state === "revoked" || state === "expired") {
      db.prepare(
        "UPDATE device_channels SET open = 0, upgrade_nonce_hash = NULL, updated_at = ? WHERE device_id = ?",
      ).run(now, deviceId);
    }
    const row = getRow(db, deviceId);
    return row ? rowToDevice(row) : null;
  }

  return {
    createPendingDevice(input) {
      const db = open();
      try {
        const existing = getRow(db, input.deviceId);
        if (existing) {
          // R1.6: registration never silently rebinds a deviceId to a
          // different key or account. Same key + same account is an
          // idempotent re-finish; anything else is a conflict.
          if (existing.public_key !== input.publicKey || existing.user_id !== input.userId)
            throw new DeviceRegistrationConflict(
              "deviceId is already bound to a different key or account",
            );
          if (existing.state === "revoked" || existing.state === "expired")
            throw new DeviceRegistrationConflict("deviceId is retired; pair as a new device");
          db.prepare(
            `UPDATE devices SET label = ?, browser = ?, extension_version = ?, scopes = ?
             WHERE device_id = ? AND environment = ?`,
          ).run(
            input.label ?? existing.label,
            input.browser ?? existing.browser,
            input.extensionVersion ?? existing.extension_version,
            JSON.stringify(input.scopes),
            input.deviceId,
            environment,
          );
          const row = getRow(db, input.deviceId);
          return rowToDevice(row as DeviceRow);
        }
        db.prepare(
          `INSERT INTO devices (device_id, tenant_id, user_id, public_key, client_type, label, browser, extension_version, state, scopes, environment, created_at, paired_at, last_seen_at)
           VALUES (?, ?, ?, ?, 'extension', ?, ?, ?, 'pending_redeem', ?, ?, ?, NULL, NULL)`,
        ).run(
          input.deviceId,
          input.tenantId,
          input.userId,
          input.publicKey,
          input.label ?? null,
          input.browser ?? null,
          input.extensionVersion ?? null,
          JSON.stringify(input.scopes),
          environment,
          input.now,
        );
        return rowToDevice(getRow(db, input.deviceId) as DeviceRow);
      } finally {
        db.close();
      }
    },

    activateDevice(deviceId, now) {
      const db = open();
      try {
        const existing = getRow(db, deviceId);
        if (!existing) return null;
        if (existing.state === "revoked" || existing.state === "expired")
          return rowToDevice(existing);
        db.prepare(
          `UPDATE devices SET state = 'active', paired_at = COALESCE(paired_at, ?), last_seen_at = ?
           WHERE device_id = ? AND environment = ?`,
        ).run(now, now, deviceId, environment);
        return rowToDevice(getRow(db, deviceId) as DeviceRow);
      } finally {
        db.close();
      }
    },

    getDevice(deviceId) {
      const db = open();
      try {
        const row = getRow(db, deviceId);
        return row ? rowToDevice(row) : null;
      } finally {
        db.close();
      }
    },

    listDevices(tenantId, userId) {
      const db = open();
      try {
        const rows = db
          .prepare(
            "SELECT * FROM devices WHERE tenant_id = ? AND user_id = ? AND environment = ? ORDER BY created_at DESC",
          )
          .all(tenantId, userId, environment) as unknown as DeviceRow[];
        return rows.map(rowToDevice);
      } finally {
        db.close();
      }
    },

    touchDevice(deviceId, now) {
      const db = open();
      try {
        db.prepare(
          "UPDATE devices SET last_seen_at = ? WHERE device_id = ? AND environment = ?",
        ).run(now, deviceId, environment);
      } finally {
        db.close();
      }
    },

    revokeDevice(deviceId, input) {
      const db = open();
      try {
        const existing = getRow(db, deviceId);
        if (!existing) return null;
        if (existing.state === "revoked") return rowToDevice(existing);
        return setState(db, deviceId, "revoked", input.now);
      } finally {
        db.close();
      }
    },

    expireDevice(deviceId, now) {
      const db = open();
      try {
        const existing = getRow(db, deviceId);
        if (!existing || existing.state === "revoked" || existing.state === "expired")
          return existing ? rowToDevice(existing) : null;
        return setState(db, deviceId, "expired", now);
      } finally {
        db.close();
      }
    },

    recordAudit(entry, now) {
      const db = open();
      try {
        db.prepare(
          `INSERT INTO device_audit (ts, tenant_id, user_id, device_id, client_type, token_id, scope, route, action, origin, tab_scope, command_id, idempotency_key, session_epoch, seq, pop_outcome, result_signature_outcome, revocation_actor, revocation_reason, location, outcome, detail, environment)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          now,
          entry.tenantId,
          entry.userId,
          entry.deviceId,
          entry.clientType,
          entry.tokenId ?? null,
          entry.scope ?? null,
          entry.route ?? null,
          entry.action,
          entry.origin ?? null,
          entry.tabScope ?? null,
          entry.commandId ?? null,
          entry.idempotencyKey ?? null,
          entry.sessionEpoch ?? null,
          entry.seq ?? null,
          entry.popOutcome ?? null,
          entry.resultSignatureOutcome ?? null,
          entry.revocationActor ?? null,
          entry.revocationReason ?? null,
          entry.location ?? null,
          entry.outcome,
          entry.detail ?? null,
          environment,
        );
      } finally {
        db.close();
      }
    },

    listAudit(filter) {
      const db = open();
      try {
        const clauses = ["environment = ?"];
        const params: Array<string> = [environment];
        if (filter.deviceId) {
          clauses.push("device_id = ?");
          params.push(filter.deviceId);
        }
        if (filter.tenantId) {
          clauses.push("tenant_id = ?");
          params.push(filter.tenantId);
        }
        if (filter.userId) {
          clauses.push("user_id = ?");
          params.push(filter.userId);
        }
        const rows = db
          .prepare(`SELECT * FROM device_audit WHERE ${clauses.join(" AND ")} ORDER BY id ASC`)
          .all(...params) as Array<Record<string, unknown>>;
        return rows.map((row) => ({
          ts: Number(row.ts),
          tenantId: String(row.tenant_id),
          userId: String(row.user_id),
          deviceId: String(row.device_id),
          clientType: "extension" as const,
          tokenId: (row.token_id as string | null) ?? null,
          scope: (row.scope as string | null) ?? null,
          route: (row.route as string | null) ?? null,
          action: String(row.action),
          origin: (row.origin as string | null) ?? null,
          tabScope: (row.tab_scope as string | null) ?? null,
          commandId: (row.command_id as string | null) ?? null,
          idempotencyKey: (row.idempotency_key as string | null) ?? null,
          sessionEpoch: (row.session_epoch as number | null) ?? null,
          seq: (row.seq as number | null) ?? null,
          popOutcome: (row.pop_outcome as string | null) ?? null,
          resultSignatureOutcome: (row.result_signature_outcome as string | null) ?? null,
          revocationActor: (row.revocation_actor as string | null) ?? null,
          revocationReason: (row.revocation_reason as string | null) ?? null,
          location: (row.location as string | null) ?? null,
          outcome: String(row.outcome),
          detail: (row.detail as string | null) ?? null,
        }));
      } finally {
        db.close();
      }
    },

    consumePopNonce(deviceId, nonce, now) {
      const db = open();
      try {
        db.prepare("DELETE FROM device_pop_nonces WHERE expires_at <= ?").run(now);
        try {
          db.prepare(
            "INSERT INTO device_pop_nonces (device_id, nonce, expires_at) VALUES (?, ?, ?)",
          ).run(deviceId, nonce, now + 2 * 60_000);
          return true;
        } catch {
          return false; // primary-key collision: the nonce was already used
        }
      } finally {
        db.close();
      }
    },

    recordSignal(deviceId, signal, now) {
      const db = open();
      try {
        db.prepare(
          `INSERT INTO device_signals (device_id, signal, count, updated_at) VALUES (?, ?, 1, ?)
           ON CONFLICT (device_id, signal) DO UPDATE SET count = count + 1, updated_at = excluded.updated_at`,
        ).run(deviceId, signal, now);
        const row = db
          .prepare("SELECT count FROM device_signals WHERE device_id = ? AND signal = ?")
          .get(deviceId, signal) as { count: number };
        let autoRevoked = false;
        if (row.count >= COMPROMISE_SIGNAL_THRESHOLD) {
          const device = getRow(db, deviceId);
          if (device && device.state !== "revoked" && device.state !== "expired") {
            setState(db, deviceId, "revoked", now);
            autoRevoked = true;
          }
        }
        return { count: row.count, autoRevoked };
      } finally {
        db.close();
      }
    },

    signalCount(deviceId, signal) {
      const db = open();
      try {
        const row = db
          .prepare("SELECT count FROM device_signals WHERE device_id = ? AND signal = ?")
          .get(deviceId, signal) as { count: number } | undefined;
        return row?.count ?? 0;
      } finally {
        db.close();
      }
    },

    issueUpgradeNonce(deviceId, now) {
      const db = open();
      try {
        const nonce = randomBytes(32).toString("base64url");
        const expiresAt = now + 60_000;
        db.prepare(
          `INSERT INTO device_channels (device_id, epoch, open, upgrade_nonce_hash, upgrade_expires_at, updated_at)
           VALUES (?, 0, 0, ?, ?, ?)
           ON CONFLICT (device_id) DO UPDATE SET upgrade_nonce_hash = excluded.upgrade_nonce_hash, upgrade_expires_at = excluded.upgrade_expires_at, updated_at = excluded.updated_at`,
        ).run(deviceId, createHash("sha256").update(nonce).digest("hex"), expiresAt, now);
        return { nonce, expiresAt };
      } finally {
        db.close();
      }
    },

    confirmUpgradeNonce(deviceId, nonce, now) {
      const db = open();
      try {
        const row = db
          .prepare(
            "SELECT epoch, upgrade_nonce_hash, upgrade_expires_at FROM device_channels WHERE device_id = ?",
          )
          .get(deviceId) as
          | { epoch: number; upgrade_nonce_hash: string | null; upgrade_expires_at: number | null }
          | undefined;
        if (!row || !row.upgrade_nonce_hash || !row.upgrade_expires_at) return null;
        if (row.upgrade_expires_at <= now) return null;
        const presented = createHash("sha256").update(nonce).digest("hex");
        if (presented !== row.upgrade_nonce_hash) return null;
        const epoch = row.epoch + 1;
        db.prepare(
          "UPDATE device_channels SET epoch = ?, open = 1, upgrade_nonce_hash = NULL, upgrade_expires_at = NULL, updated_at = ? WHERE device_id = ?",
        ).run(epoch, now, deviceId);
        return epoch;
      } finally {
        db.close();
      }
    },

    closeChannel(deviceId, now) {
      const db = open();
      try {
        db.prepare(
          "UPDATE device_channels SET open = 0, upgrade_nonce_hash = NULL, updated_at = ? WHERE device_id = ?",
        ).run(now, deviceId);
      } finally {
        db.close();
      }
    },

    channelState(deviceId) {
      const db = open();
      try {
        const row = db
          .prepare("SELECT epoch, open FROM device_channels WHERE device_id = ?")
          .get(deviceId) as { epoch: number; open: number } | undefined;
        return row ? { epoch: row.epoch, open: row.open === 1 } : null;
      } finally {
        db.close();
      }
    },
  };
}

let cachedStore: DeviceStore | null = null;

/** The process-wide device store (worker-state DB from the environment). */
export function getDeviceStore(): DeviceStore {
  if (!cachedStore) cachedStore = sqliteDeviceStore();
  return cachedStore;
}

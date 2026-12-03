import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants, closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HubError } from "./http.js";

/** Dedicated encrypted store. Never opens/migrates the existing Projects database. */
export class HubStore {
  private readonly db: DatabaseSync;
  private readonly key: Buffer;
  constructor(path: string, key: Buffer) {
    if (key.length !== 32) throw new HubError("INVALID_ENCRYPTION_KEY");
    this.key = Buffer.from(key);
    if (!isAbsolute(path)) throw new HubError("ABSOLUTE_STORE_PATH_REQUIRED");
    const parent = dirname(path);
    const stat = lstatSync(parent);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      realpathSync(parent) !== parent ||
      stat.mode & 0o077 ||
      stat.uid !== process.getuid?.()
    )
      throw new HubError("PRIVATE_STORE_DIRECTORY_REQUIRED");
    let fresh = false;
    try {
      const fd = openSync(
        path,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      closeSync(fd);
      fresh = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new HubError("STORE_OPEN_FAILED");
    }
    const file = lstatSync(path);
    if (
      !file.isFile() ||
      file.isSymbolicLink() ||
      file.nlink !== 1 ||
      file.mode & 0o077 ||
      file.uid !== process.getuid?.()
    )
      throw new HubError("UNSAFE_STORE_FILE");
    this.db = new DatabaseSync(path);
    try {
      if (fresh)
        this.db.exec(
          "PRAGMA application_id=1296257096; PRAGMA user_version=1; CREATE TABLE records (namespace TEXT NOT NULL, id TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY(namespace,id));",
        );
      const app = this.db.prepare("PRAGMA application_id").get() as { application_id: number };
      const version = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
      if (app.application_id !== 1296257096 || version.user_version !== 1)
        throw new HubError("NOT_A_HUB_DATABASE");
      this.db.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;");
      if (fresh) this.put("system", "key-check", { version: 1 });
      else if (this.get<{ version: number }>("system", "key-check")?.version !== 1)
        throw new HubError("STORE_AUTHENTICATION_FAILED");
      // SQLite retains this OS-backed exclusive lock until close/process exit. A second
      // runtime cannot recover an active worker's jobs or dispatch through this database.
      this.db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;");
    } catch (error) {
      this.db.close();
      this.key.fill(0);
      throw error instanceof HubError ? error : new HubError("STORE_UNAVAILABLE_OR_LOCKED");
    }
  }

  private aad(namespace: string, id: string): Buffer {
    return Buffer.from(JSON.stringify(["orba-mcp-hub-v1", namespace, id]));
  }
  put(namespace: string, id: string, value: unknown): void {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(this.aad(namespace, id));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    this.db
      .prepare(
        "INSERT INTO records VALUES (?,?,?) ON CONFLICT(namespace,id) DO UPDATE SET value=excluded.value",
      )
      .run(namespace, id, Buffer.concat([nonce, cipher.getAuthTag(), encrypted]));
  }
  get<T>(namespace: string, id: string): T | undefined {
    const row = this.db
      .prepare("SELECT value FROM records WHERE namespace=? AND id=?")
      .get(namespace, id) as { value: Uint8Array } | undefined;
    if (!row) return undefined;
    try {
      const blob = Buffer.from(row.value);
      const decipher = createDecipheriv("aes-256-gcm", this.key, blob.subarray(0, 12));
      decipher.setAAD(this.aad(namespace, id));
      decipher.setAuthTag(blob.subarray(12, 28));
      return JSON.parse(
        Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString("utf8"),
      ) as T;
    } catch {
      throw new HubError("STORE_AUTHENTICATION_FAILED");
    }
  }
  list<T>(namespace: string): T[] {
    const rows = this.db
      .prepare("SELECT id FROM records WHERE namespace=? ORDER BY id")
      .all(namespace) as { id: string }[];
    return rows.map((r) => this.get<T>(namespace, r.id)!);
  }
  remove(namespace: string, id: string): void {
    this.db.prepare("DELETE FROM records WHERE namespace=? AND id=?").run(namespace, id);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  close(): void {
    this.db.close();
    this.key.fill(0);
  }
}
export interface HubCredential {
  ownerId: string;
  users?: string[];
  audiences: string[];
  kind: "api-key" | "oauth";
  header?: "Authorization" | "X-Api-Key" | "X-API-Key";
  secret: string;
  refreshToken?: string;
  expiresAt?: number;
}
export class HubVault {
  private readonly seen = new Set<string>();
  constructor(private store: HubStore) {}
  put(tenantId: string, reference: string, credential: HubCredential): void {
    if (
      !credential.ownerId ||
      !["api-key", "oauth"].includes(credential.kind) ||
      (credential.kind === "api-key" &&
        !["Authorization", "X-Api-Key", "X-API-Key"].includes(credential.header || "")) ||
      !credential.secret ||
      /[\r\n]/.test(credential.secret) ||
      !credential.audiences.length
    )
      throw new HubError("INVALID_CREDENTIAL");
    this.store.put("credentials", JSON.stringify([tenantId, reference]), credential);
    this.seen.add(credential.secret);
    if (credential.refreshToken) this.seen.add(credential.refreshToken);
  }
  remove(tenantId: string, reference: string): void {
    const key = JSON.stringify([tenantId, reference]);
    for (const namespace of ["credentials", "oauth-bindings", "oauth-owners", "oauth-refresh-lock"])
      this.store.remove(namespace, key);
  }
  get(tenantId: string, reference: string, endpoint: string): HubCredential {
    const value = this.store.get<HubCredential>(
      "credentials",
      JSON.stringify([tenantId, reference]),
    );
    if (!value || !value.audiences.includes(endpoint))
      throw new HubError("CREDENTIAL_SCOPE_DENIED");
    this.seen.add(value.secret);
    if (value.refreshToken) this.seen.add(value.refreshToken);
    return value;
  }
  headers(tenantId: string, reference: string, endpoint: string): Record<string, string> {
    const value = this.get(tenantId, reference, endpoint);
    if (value.kind === "oauth") {
      if (value.expiresAt === undefined || value.expiresAt <= Date.now() + 30000)
        throw new HubError("OAUTH_REFRESH_REQUIRED");
      return { Authorization: `Bearer ${value.secret}` };
    }
    if (!value.header) throw new HubError("API_KEY_HEADER_REQUIRED");
    return { [value.header]: value.secret };
  }
  redact<T>(value: T): T {
    const clean = (item: unknown): unknown => {
      if (typeof item === "string") {
        let redacted = item;
        for (const secret of this.seen) redacted = redacted.split(secret).join("[REDACTED]");
        return redacted;
      }
      if (Array.isArray(item)) return item.map(clean);
      if (item && typeof item === "object")
        return Object.fromEntries(
          Object.entries(item).map(([k, v]) => [
            String(clean(k)),
            /^(authorization|access_token|refresh_token|api[_-]?key|client_secret)$/i.test(k)
              ? "[REDACTED]"
              : clean(v),
          ]),
        );
      return item;
    };
    return clean(value) as T;
  }
}

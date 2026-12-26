import type { DatabaseSync } from "node:sqlite";

export function previewState(db: DatabaseSync, scope: {
  tenant: string; owner: string; conversation: string; version: string
}, update?: { revision: number; value: string }) {
  const {tenant, owner, conversation, version} = scope;
  db.exec("BEGIN IMMEDIATE");
  try {
    const allowed = db.prepare(`SELECT a.id FROM worker_artifacts a
      JOIN worker_projects p ON a.project=p.id
      WHERE p.tenant=? AND p.owner=? AND p.conversation=? AND a.id=?`)
      .get(tenant, owner, conversation, version);
    if (!allowed) return {status:404};
    db.exec(`CREATE TABLE IF NOT EXISTS owner_preview_state(
      artifact TEXT PRIMARY KEY REFERENCES worker_artifacts(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, value TEXT NOT NULL)`);
    const current = db.prepare("SELECT revision,value FROM owner_preview_state WHERE artifact=?")
      .get(version) as {revision:number;value:string}|undefined;
    const revision = current?.revision ?? 0;
    if (update) {
      if (revision !== update.revision) return {status:409};
      if (typeof update.value !== "string" || Buffer.byteLength(update.value)>16384)
        return {status:413};
      db.prepare("INSERT OR REPLACE INTO owner_preview_state VALUES (?,?,?)")
        .run(version, revision+1, update.value);
    }
    db.exec("COMMIT");
    return {status:200, revision: update ? revision+1 : revision, value:update?.value ?? current?.value ?? null};
  } finally { if (db.isTransaction) db.exec("ROLLBACK"); }
}

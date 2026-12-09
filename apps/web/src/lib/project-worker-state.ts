import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";

type Outcome = "completed" | "failed" | "cancelled" | "interrupted";

export function openProjectWorkerDatabase(path: string) {
  if (!isAbsolute(path)) throw new Error("Worker state database path must be absolute");
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS worker_projects (
        id TEXT PRIMARY KEY, tenant TEXT NOT NULL, owner TEXT NOT NULL,
        conversation TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
        UNIQUE (tenant, owner, conversation)
      );
      CREATE TABLE IF NOT EXISTS worker_review_guests (project TEXT PRIMARY KEY REFERENCES worker_projects(id));
      CREATE TABLE IF NOT EXISTS worker_managed_runs (id TEXT PRIMARY KEY, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS worker_dispatches (
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES worker_projects(id),
        run TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN
          ('queued','running','completed','failed','cancelled','interrupted')),
        created INTEGER NOT NULL, updated INTEGER NOT NULL, exit_code INTEGER
      );
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function startProjectDispatch(path: string, scope: {
  tenant: string; owner: string; conversation: string; run: string; request: string;
}) {
  const db = openProjectWorkerDatabase(path);
  let project: string;
  try {
    db.exec("BEGIN IMMEDIATE");
    const now = Date.now();
    const row = db.prepare(`
      INSERT INTO worker_projects VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant, owner, conversation) DO UPDATE SET updated=excluded.updated
      RETURNING id
    `).get(randomUUID(), scope.tenant, scope.owner, scope.conversation, now, now);
    if (typeof row?.id !== "string") throw new Error("Project resolution failed");
    project = row.id;
    const imports = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_imports'").get();
    if (imports && db.prepare("SELECT 1 FROM worker_imports WHERE project=? AND state!='ready'").get(project))
      throw new Error("Project import has not completed");
    // Reconcile dispatches a previous web process left unresolved
    // (it died mid-command). The threshold must exceed the longest
    // legitimate command lifetime — the vm-direct lease/deadline is
    // 540s — or the sweep falsifies a dispatch that is still
    // executing on the worker: when that command later completes,
    // its finish() transition is refused (the row no longer reads
    // 'running'), the record stays 'interrupted' forever, and the
    // worker's replay checkpoint ends up naming a dispatch no
    // web-tier query can see, which wedged delivery review for the
    // Form & Fold project on 2026-12-09. Eleven minutes leaves the
    // orphan sweep intact for genuinely dead processes.
    db.prepare(`
      UPDATE worker_dispatches SET state='interrupted', updated=?
      WHERE project=? AND state IN ('queued','running') AND updated < ?
    `).run(now, project, now - 660_000);
    db.prepare("INSERT INTO worker_dispatches VALUES (?, ?, ?, 'queued', ?, ?, NULL)")
      .run(scope.request, project, scope.run, now, now);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  return {
    project,
    running() {
      update("running", "queued", null);
    },
    finish(state: Outcome, exitCode: number | null = null) {
      update(state, "running", exitCode);
    },
    /**
     * Record the truthful terminal state for a dispatch whose row
     * was marked 'interrupted' while its command was still
     * executing (the stale-dispatch sweep above, or a state left by
     * an earlier build with a shorter threshold). The caller holds
     * the worker's signed result, so the outcome is not in doubt;
     * without this, the record permanently disagrees with the
     * worker's replay checkpoint, which advanced to exactly this
     * dispatch when its command exited 0. Only an 'interrupted' row
     * may be reconciled — a dispatch in any other state keeps the
     * strict transition rules. Returns whether the row moved.
     */
    reconcile(state: Outcome, exitCode: number | null = null) {
      const db = openProjectWorkerDatabase(path);
      try {
        const result = db.prepare(`
          UPDATE worker_dispatches SET state=?, updated=?, exit_code=?
          WHERE id=? AND project=? AND state='interrupted'
        `).run(state, Date.now(), exitCode, scope.request, project);
        return result.changes === 1;
      } finally {
        db.close();
      }
    },
  };
  function update(state: string, previous: string, exitCode: number | null) {
    const db = openProjectWorkerDatabase(path);
    try {
      const result = db.prepare(`
        UPDATE worker_dispatches SET state=?, updated=?, exit_code=?
        WHERE id=? AND project=? AND state=?
      `).run(state, Date.now(), exitCode, scope.request, project, previous);
      if (result.changes !== 1) throw new Error("Invalid worker dispatch transition");
    } finally {
      db.close();
    }
  }
}

export function markManagedProjectRun(path: string, run: string) {
  const db = openProjectWorkerDatabase(path);
  try {
    db.prepare("INSERT INTO worker_managed_runs (id, created) VALUES (?, ?)").run(run, Date.now());
  } finally { db.close(); }
}

/**
 * After a successful asset install the worker rotates its validation
 * checkpoint to the install's transfer id (the install becomes the
 * latest verified workspace state). Record that token as a completed
 * dispatch so artifactsForRun returns it as the current dispatch and
 * the next asset install in the run chains from it instead of
 * failing against a deleted checkpoint.
 */
export function recordAssetCheckpoint(path: string, scope: {
  tenant: string; owner: string; conversation: string; run: string;
}, project: string, checkpointId: string) {
  const db = openProjectWorkerDatabase(path);
  try {
    const now = Date.now();
    db.prepare("INSERT INTO worker_dispatches VALUES (?, ?, ?, 'completed', ?, ?, 0)")
      .run(checkpointId, project, scope.run, now, now);
  } finally { db.close(); }
}

export function artifactsForRun(path: string, scope: {tenant:string;owner:string;conversation:string;run:string}) {
  const db = openProjectWorkerDatabase(path);
  try {
    const latest = db.prepare(`
      SELECT d.id, d.project, d.run, d.state, d.exit_code
      FROM worker_projects p JOIN worker_dispatches d ON d.project=p.id
      WHERE p.tenant=? AND p.owner=? AND p.conversation=?
      ORDER BY d.created DESC, d.rowid DESC LIMIT 1
    `).get(scope.tenant,scope.owner,scope.conversation);
    if (latest?.run === scope.run && latest.state === "completed" && latest.exit_code === 0 &&
      typeof latest.id === "string" && typeof latest.project === "string") return {id:latest.id,project:latest.project};
  } finally { db.close(); }
}

/** Persist guest placement with the owned conversation before dispatching its first command. */
export function projectUsesReviewGuest(path:string,scope:{tenant:string;owner:string;conversation:string},reserve:boolean) {
  const db=openProjectWorkerDatabase(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    const now=Date.now();
    const previous=db.prepare("SELECT id FROM worker_projects WHERE tenant=? AND owner=? AND conversation=?")
      .get(scope.tenant,scope.owner,scope.conversation);
    if (!previous && reserve) {
      const project=randomUUID();
      db.prepare("INSERT INTO worker_projects VALUES(?,?,?,?,?,?)")
        .run(project,scope.tenant,scope.owner,scope.conversation,now,now);
      db.prepare("INSERT INTO worker_review_guests(project) VALUES (?)").run(project);
      db.exec("COMMIT");
      return true;
    }
    const result=previous && db.prepare("SELECT 1 FROM worker_review_guests WHERE project=?").get(previous.id as string);
    db.exec("COMMIT");
    return Boolean(result);
  } finally {db.close();}
}

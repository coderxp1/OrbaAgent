import { createHash, randomUUID } from "node:crypto";
import { zipSync, unzipSync } from "fflate";
import { openProjectWorkerDatabase } from "./project-worker-state";
import { formatProjectProblems, validateProjectReferences } from "./project-reference-validation";

interface ProjectOwner {
  tenant: string;
  owner: string;
  project: string;
}

const maxSize = 16 * 1024 * 1024;
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

function artifactDatabase(path: string) {
  const db = openProjectWorkerDatabase(path);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS worker_artifacts (
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES worker_projects(id),
        dispatch TEXT NOT NULL UNIQUE REFERENCES worker_dispatches(id),
        created INTEGER NOT NULL, sha256 TEXT NOT NULL, bytes BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worker_artifact_reviews (
        artifact TEXT PRIMARY KEY REFERENCES worker_artifacts(id),
        manifest TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','incomplete','reviewed')),
        review_id TEXT
      );
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Publish a bounded snapshot received from the authenticated project transfer. */
export function publishProjectSnapshot(
  databasePath: string,
  scope: ProjectOwner,
  dispatchId: string,
  files: ReadonlyMap<string, Uint8Array>,
  visualManifest?: string,
) {
  if (files.size === 0 || files.size > 256) throw new Error("Invalid project snapshot size");
  // Publication gate: every local reference in the snapshot's HTML and CSS
  // must resolve to a file in the snapshot. This runs server-side for every
  // publication path, so it cannot be bypassed by the model.
  const referenceProblems = validateProjectReferences(files);
  if (referenceProblems.length)
    throw new Error("Project publication refused: unresolved local references:\n" + formatProjectProblems(referenceProblems));
  const input: Record<string, Uint8Array> = Object.create(null);
  const names = new Set<string>();
  let total = 0;
  for (const [name, data] of files) {
    if (name.length > 240 ||
        !name.split("/").every((part) => part.length > 0 && !/[\\:<>|"*?\x00-\x1f]/.test(part) &&
          part !== "." && part !== ".." && !/[. ]$/.test(part) &&
          !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) ||
        names.has(name.toLowerCase())) throw new Error("Invalid project archive path");
    total += data.length;
    if (total > maxSize) throw new Error("Project snapshot exceeds size limit");
    names.add(name.toLowerCase());
    input[name] = data;
  }

  const bytes = zipSync(input);
  const extracted = unzipSync(bytes);
  if (bytes.length > maxSize || Object.keys(extracted).length !== files.size ||
      [...files].some(([name, data]) => !extracted[name] || sha256(extracted[name]) !== sha256(data)))
    throw new Error("Project archive integrity check failed");

  const db = artifactDatabase(databasePath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const id = randomUUID();
    const digest = sha256(bytes);
    const result = db.prepare(`
      INSERT INTO worker_artifacts (id, project, dispatch, created, sha256, bytes)
      SELECT ?, p.id, d.id, ?, ?, ?
      FROM worker_projects p JOIN worker_dispatches d ON d.project = p.id
      WHERE p.id = ? AND p.tenant = ? AND p.owner = ?
        AND d.id = ? AND d.state = 'completed' AND d.exit_code = 0
        AND d.id = (SELECT latest.id FROM worker_dispatches latest WHERE latest.project=p.id ORDER BY latest.created DESC,latest.rowid DESC LIMIT 1)
    `).run(id, Date.now(), digest, bytes, scope.project, scope.tenant, scope.owner, dispatchId);
    if (result.changes !== 1) throw new Error("Project artifact publication denied");
    if (visualManifest) db.prepare("INSERT INTO worker_artifact_reviews VALUES (?,?,'pending',NULL)").run(id,visualManifest);
    db.exec("COMMIT");
    return { id, sha256: digest, size: bytes.length };
  } finally {
    db.close();
  }
}

export function readProjectArchive(databasePath: string, scope: ProjectOwner, id: string) {
  const db = artifactDatabase(databasePath);
  try {
    const row = db.prepare(`
      SELECT a.sha256, a.bytes FROM worker_artifacts a
      JOIN worker_projects p ON p.id = a.project
      WHERE a.id = ? AND p.id = ? AND p.tenant = ? AND p.owner = ?
    `).get(id, scope.project, scope.tenant, scope.owner);
    if (!(row?.bytes instanceof Uint8Array) || sha256(row.bytes) !== row.sha256) return;
    return row.bytes;
  } finally {
    db.close();
  }
}

export function projectDelivery(path: string, tenant: string, owner: string, conversation: string) {
  const db = artifactDatabase(path);
  try {
    const row = db.prepare(`
      SELECT p.id AS project, d.id AS dispatch, d.state, d.exit_code, EXISTS(SELECT 1 FROM worker_managed_runs m WHERE m.id=d.run) AS managed
      FROM worker_projects p LEFT JOIN worker_dispatches d ON d.project = p.id
      WHERE p.tenant = ? AND p.owner = ? AND p.conversation = ?
      ORDER BY d.created DESC, d.rowid DESC LIMIT 1
    `).get(tenant, owner, conversation);
    if (typeof row?.project !== "string") return;
    const versions = db.prepare(`
      SELECT a.id, a.dispatch, a.sha256, a.created, r.status AS reviewStatus FROM worker_artifacts a
      JOIN worker_dispatches d ON d.id = a.dispatch LEFT JOIN worker_artifact_reviews r ON r.artifact=a.id WHERE a.project = ?
      ORDER BY d.created DESC, d.rowid DESC
    `).all(row.project);
    return {project: row.project, versions, publishable:
      !row.managed && row.state === "completed" && row.exit_code === 0 && typeof row.dispatch === "string" &&
      !versions.some(v => v.dispatch === row.dispatch) ? row.dispatch : null};
  } finally { db.close(); }
}

export function recordArtifactReview(databasePath:string, scope:ProjectOwner, dispatch:string,
  status:"incomplete"|"reviewed", evidence?:{snapshot:string;reviewId:string}) {
  if (status==="reviewed" && !evidence) return false;
  const db=artifactDatabase(databasePath);
  try {
    const result=db.prepare(`
      UPDATE worker_artifact_reviews SET status=?,review_id=?
      WHERE artifact=(SELECT a.id FROM worker_artifacts a JOIN worker_projects p ON p.id=a.project
        WHERE a.dispatch=? AND p.id=? AND p.tenant=? AND p.owner=?)
      AND (? IS NULL OR manifest=?) AND status!='reviewed'
    `).run(status,evidence?.reviewId??null,dispatch,scope.project,scope.tenant,scope.owner,
      evidence?.snapshot??null,evidence?.snapshot??null);
    return result.changes===1;
  } finally {db.close();}
}

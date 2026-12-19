import type { SkillMetadata } from "./registered-skill-selection";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseDocument, stringify } from "yaml";

export const skillByteLimit = 64 * 1024;
type Scope = { tenant: string; user: string };
export class InvalidSkill extends Error {}

export function parseSkill(markdown: string) {
  if (Buffer.byteLength(markdown) > skillByteLimit || markdown.includes("\0"))
    throw new InvalidSkill("Skill Markdown must be at most 64 KiB and contain valid text.");
  const source = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const parts = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n([\s\S]+)$/.exec(source);
  if (!parts || !parts[2].trim()) throw new InvalidSkill("Include YAML metadata and instructions, or use Convert to skill.");
  const document = parseDocument(parts[1], { schema:"core", strict:true, uniqueKeys:true });
  if (document.errors.length || document.warnings.length) throw new InvalidSkill("The YAML metadata is invalid.");
  let data;
  try { data = document.toJS({ maxAliasCount:0 }); }
  catch { throw new InvalidSkill("YAML aliases are unsupported in skill metadata."); }
  const name = data?.name, description = data?.description;
  if (typeof name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64)
    throw new InvalidSkill("The skill name must use lowercase letters, numbers, and single hyphens, up to 64 characters.");
  if (typeof description !== "string" || !description.trim() || description.length > 1024)
    throw new InvalidSkill("Add a description of 1–1,024 characters.");
  return { name, description:description.trim(), markdown:source, sha256:createHash("sha256").update(source).digest("hex") };
}

export function convertSkill(name: string, description: string, instructions: string) {
  // Retain original text as instructions, even if it starts with malformed front matter.
  return parseSkill("---\n" + stringify({name, description}) + "---\n" + instructions);
}

export function skillsDatabasePath() {
  const pilotState = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  return pilotState && isAbsolute(pilotState) ? join(dirname(pilotState), "personal-skills.sqlite") : undefined;
}

function withRegistry<T>(file: string, operation: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS personal_skills (
        id TEXT PRIMARY KEY, tenant TEXT NOT NULL, owner TEXT NOT NULL,
        name TEXT NOT NULL, description TEXT NOT NULL, source TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1, markdown TEXT NOT NULL, sha256 TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
        installed INTEGER NOT NULL, updated INTEGER NOT NULL,
        UNIQUE (tenant,owner,name)
      );
    `);
    return operation(db);
  } finally { db.close(); }
}

export function listSkills(file: string, scope: Scope) {
  return withRegistry(file, db => db.prepare(`
    SELECT id,name,description,source,version,markdown,sha256,enabled,installed,updated,
      'personal' AS ownership FROM personal_skills WHERE tenant=? AND owner=? ORDER BY name
  `).all(scope.tenant,scope.user));
}

export function installSkill(file: string, scope: Scope, skill: ReturnType<typeof parseSkill>, source: "upload" | "editor") {
  return withRegistry(file, db => {
    const id = randomUUID(), now = Date.now();
    const result = db.prepare(`
      INSERT INTO personal_skills (id,tenant,owner,name,description,source,markdown,sha256,installed,updated)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,owner,name) DO NOTHING
    `).run(id,scope.tenant,scope.user,skill.name,skill.description,source,skill.markdown,skill.sha256,now,now);
    return result.changes ? id : undefined;
  });
}

export function setSkillEnabled(file: string, scope: Scope, id: string, enabled: boolean) {
  return withRegistry(file, db => Boolean(db.prepare(`
    UPDATE personal_skills SET enabled=?,updated=? WHERE id=? AND tenant=? AND owner=?
  `).run(Number(enabled),Date.now(),id,scope.tenant,scope.user).changes));
}

export function enabledSkillMetadata(file: string, scope: Scope) {
  return withRegistry(file, db => db.prepare(`
    SELECT id,name,description,version,'personal' AS ownership FROM personal_skills
    WHERE tenant=? AND owner=? AND enabled=1 ORDER BY name
  `).all(scope.tenant,scope.user) as SkillMetadata[]);
}

export function readSkill(file: string, scope: Scope, id: string) {
  return withRegistry(file, db => db.prepare(`
    SELECT id,name,description,source,version,markdown,sha256,enabled,installed,updated,
      'personal' AS ownership FROM personal_skills WHERE id=? AND tenant=? AND owner=?
  `).get(id,scope.tenant,scope.user));
}

export function recordSkillActivation(file: string, scope: Scope, activation: Omit<SkillMetadata,"description"> & {
  sha256:string; traceId:string; runId:string; phase:string;
}) {
  withRegistry(file, db => {
    db.exec(`CREATE TABLE IF NOT EXISTS skill_activations (
      tenant TEXT NOT NULL, owner TEXT NOT NULL, trace TEXT NOT NULL, run TEXT NOT NULL,
      skill TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, ownership TEXT NOT NULL,
      sha256 TEXT NOT NULL, phase TEXT NOT NULL, created INTEGER NOT NULL,
      PRIMARY KEY (tenant,owner,run,skill,phase)
    )`);
    db.prepare(`INSERT OR IGNORE INTO skill_activations VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      scope.tenant,scope.user,activation.traceId,activation.runId,activation.id,activation.name,
      activation.version,activation.ownership,activation.sha256,activation.phase,Date.now());
  });
}

import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseDocument, stringify } from "yaml";
import type { SkillMetadata } from "./registered-skill-selection";

export const skillByteLimit = 64 * 1024;
type Scope = { tenant: string; user: string };
export class InvalidSkill extends Error {}

// ---------------------------------------------------------------------------
// Manifest v2 (SKILLS-ENGINE-DESIGN.md §1): the optional front-matter
// extensions that turn an instruction-only skill into an executable one.
// A document without them is a valid v1 skill and parses with an empty
// manifest. Unknown keys are rejected at every level so a declaration can
// never hide in an unvalidated corner — in particular there is no key a
// document could use to state a policy, a grant, or a pre-approval; the
// `requires` list below is the only declaration surface, and it is data
// the dispatcher intersects with real grants, never an authorization.
// ---------------------------------------------------------------------------

export type SkillExecutableDeclaration = { name: string; entry: string; args: string[] };
export type SkillRequirementDeclaration = { tool: string; scope?: string };
export type SkillTestDeclaration = {
  name: string;
  entry: string;
  args: string[];
  expectExit: number;
};
export type SkillProvenanceClaim = { author?: string; run?: string; parent?: string };
export type SkillManifest = {
  executables: SkillExecutableDeclaration[];
  requires: SkillRequirementDeclaration[];
  dependencies: { executables: string[] };
  tests: SkillTestDeclaration[];
  provenance?: SkillProvenanceClaim;
};

const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const inventoryNamePattern = /^[^\s/\\]{1,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
) {
  for (const key of Object.keys(record))
    if (!allowed.includes(key)) throw new InvalidSkill(`Unsupported ${where} key: ${key}.`);
}

/**
 * A component entry or file path inside the skill package: relative,
 * no traversal, no absolute paths, no backslashes or drive prefixes.
 * A bare name (an inventory command such as `python3`, or a file at
 * the package root) is a single segment and passes.
 */
export function validateSkillComponentPath(path: unknown, where: string): string {
  if (
    typeof path !== "string" ||
    !path ||
    path.length > 512 ||
    path.includes("\0") ||
    path.includes("\\") ||
    isAbsolute(path) ||
    /^[a-zA-Z]:/.test(path) ||
    path.split("/").some((segment) => !segment || segment === "." || segment === "..")
  )
    throw new InvalidSkill(
      `${where} must be a relative path inside the skill package, without traversal.`,
    );
  return path;
}

function parseArgs(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 64 ||
    value.some((arg) => typeof arg !== "string" || arg.length > 4096 || arg.includes("\0"))
  )
    throw new InvalidSkill(`${where} must be a list of at most 64 text arguments.`);
  return [...value] as string[];
}

function parseManifest(data: Record<string, unknown>): SkillManifest {
  rejectUnknownKeys(
    data,
    [
      "name",
      "description",
      "version",
      "executables",
      "requires",
      "dependencies",
      "tests",
      "provenance",
    ],
    "skill metadata",
  );
  if (
    data.version !== undefined &&
    (!Number.isInteger(data.version) || (data.version as number) < 1)
  )
    throw new InvalidSkill(
      "The declared skill version, when present, must be a positive whole number.",
    );
  const executables: SkillExecutableDeclaration[] = [];
  if (data.executables !== undefined) {
    if (!Array.isArray(data.executables) || data.executables.length > 32)
      throw new InvalidSkill("executables must be a list of at most 32 components.");
    const seen = new Set<string>();
    for (const item of data.executables) {
      if (!isRecord(item))
        throw new InvalidSkill(
          "Each executable must be a mapping with name, entry and optional args.",
        );
      rejectUnknownKeys(item, ["name", "entry", "args"], "executable");
      if (
        typeof item.name !== "string" ||
        !skillNamePattern.test(item.name) ||
        item.name.length > 64
      )
        throw new InvalidSkill(
          "Each executable needs a name of lowercase letters, numbers and single hyphens, up to 64 characters.",
        );
      if (seen.has(item.name)) throw new InvalidSkill(`Duplicate executable name: ${item.name}.`);
      seen.add(item.name);
      executables.push({
        name: item.name,
        entry: validateSkillComponentPath(item.entry, "An executable entry"),
        args: parseArgs(item.args, "Executable args"),
      });
    }
  }
  const requires: SkillRequirementDeclaration[] = [];
  if (data.requires !== undefined) {
    if (!Array.isArray(data.requires) || data.requires.length > 32)
      throw new InvalidSkill("requires must be a list of at most 32 declarations.");
    for (const item of data.requires) {
      if (!isRecord(item))
        throw new InvalidSkill(
          "Each requirement must be a mapping with a tool and an optional scope.",
        );
      rejectUnknownKeys(item, ["tool", "scope"], "requirement");
      if (typeof item.tool !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(item.tool))
        throw new InvalidSkill("Each requirement must name a tool.");
      if (
        item.scope !== undefined &&
        (typeof item.scope !== "string" || !item.scope || item.scope.length > 128)
      )
        throw new InvalidSkill("A requirement scope must be text of at most 128 characters.");
      requires.push(
        item.scope === undefined ? { tool: item.tool } : { tool: item.tool, scope: item.scope },
      );
    }
  }
  const dependencyExecutables: string[] = [];
  if (data.dependencies !== undefined) {
    if (!isRecord(data.dependencies)) throw new InvalidSkill("dependencies must be a mapping.");
    rejectUnknownKeys(data.dependencies, ["executables"], "dependencies");
    const list = data.dependencies.executables ?? [];
    if (
      !Array.isArray(list) ||
      list.length > 128 ||
      list.some((name) => typeof name !== "string" || !inventoryNamePattern.test(name))
    )
      throw new InvalidSkill("dependencies.executables must be a list of executable names.");
    if (new Set(list).size !== list.length)
      throw new InvalidSkill("dependencies.executables must not repeat an executable.");
    dependencyExecutables.push(...(list as string[]));
  }
  const tests: SkillTestDeclaration[] = [];
  if (data.tests !== undefined) {
    if (!Array.isArray(data.tests) || data.tests.length > 32)
      throw new InvalidSkill("tests must be a list of at most 32 validation tests.");
    const seen = new Set<string>();
    for (const item of data.tests) {
      if (!isRecord(item))
        throw new InvalidSkill(
          "Each test must be a mapping with name, entry, optional args and expect_exit.",
        );
      rejectUnknownKeys(item, ["name", "entry", "args", "expect_exit"], "test");
      if (
        typeof item.name !== "string" ||
        !skillNamePattern.test(item.name) ||
        item.name.length > 64
      )
        throw new InvalidSkill(
          "Each test needs a name of lowercase letters, numbers and single hyphens, up to 64 characters.",
        );
      if (seen.has(item.name)) throw new InvalidSkill(`Duplicate test name: ${item.name}.`);
      seen.add(item.name);
      if (
        !Number.isInteger(item.expect_exit) ||
        (item.expect_exit as number) < 0 ||
        (item.expect_exit as number) > 255
      )
        throw new InvalidSkill("Each test needs an expect_exit between 0 and 255.");
      tests.push({
        name: item.name,
        entry: validateSkillComponentPath(item.entry, "A test entry"),
        args: parseArgs(item.args, "Test args"),
        expectExit: item.expect_exit as number,
      });
    }
  }
  let provenance: SkillProvenanceClaim | undefined;
  if (data.provenance !== undefined) {
    if (!isRecord(data.provenance)) throw new InvalidSkill("provenance must be a mapping.");
    rejectUnknownKeys(data.provenance, ["author", "run", "parent"], "provenance");
    const claim: SkillProvenanceClaim = {};
    if (data.provenance.author !== undefined) {
      if (
        data.provenance.author !== "upload" &&
        data.provenance.author !== "editor" &&
        data.provenance.author !== "agent"
      )
        throw new InvalidSkill("provenance.author must be upload, editor or agent.");
      claim.author = data.provenance.author;
    }
    if (data.provenance.run !== undefined) {
      if (
        typeof data.provenance.run !== "string" ||
        !data.provenance.run ||
        data.provenance.run.length > 128
      )
        throw new InvalidSkill("provenance.run must be text of at most 128 characters.");
      claim.run = data.provenance.run;
    }
    if (data.provenance.parent !== undefined) {
      if (
        typeof data.provenance.parent !== "string" ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*@[1-9][0-9]*$/.test(data.provenance.parent)
      )
        throw new InvalidSkill(
          "provenance.parent must name a skill and version, like invoice-helper@3.",
        );
      claim.parent = data.provenance.parent;
    }
    provenance = claim;
  }
  return {
    executables,
    requires,
    dependencies: { executables: dependencyExecutables },
    tests,
    ...(provenance ? { provenance } : {}),
  };
}

export function parseSkill(markdown: string) {
  if (Buffer.byteLength(markdown) > skillByteLimit || markdown.includes("\0"))
    throw new InvalidSkill("Skill Markdown must be at most 64 KiB and contain valid text.");
  const source = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const parts = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n([\s\S]+)$/.exec(source);
  if (!parts || !parts[2].trim())
    throw new InvalidSkill("Include YAML metadata and instructions, or use Convert to skill.");
  const document = parseDocument(parts[1], { schema: "core", strict: true, uniqueKeys: true });
  if (document.errors.length || document.warnings.length)
    throw new InvalidSkill("The YAML metadata is invalid.");
  let data: { name?: unknown; description?: unknown } | null | undefined;
  try {
    data = document.toJS({ maxAliasCount: 0 });
  } catch {
    throw new InvalidSkill("YAML aliases are unsupported in skill metadata.");
  }
  const name = data?.name;
  const description = data?.description;
  if (typeof name !== "string" || !skillNamePattern.test(name) || name.length > 64)
    throw new InvalidSkill(
      "The skill name must use lowercase letters, numbers, and single hyphens, up to 64 characters.",
    );
  if (typeof description !== "string" || !description.trim() || description.length > 1024)
    throw new InvalidSkill("Add a description of 1–1,024 characters.");
  const manifest = parseManifest(data as Record<string, unknown>);
  return {
    name,
    description: description.trim(),
    markdown: source,
    sha256: createHash("sha256").update(source).digest("hex"),
    manifest,
  };
}

export function convertSkill(name: string, description: string, instructions: string) {
  // Retain original text as instructions, even if it starts with malformed front matter.
  return parseSkill(`---\n${stringify({ name, description })}---\n${instructions}`);
}

export function skillsDatabasePath() {
  const pilotState = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  return pilotState && isAbsolute(pilotState)
    ? join(dirname(pilotState), "personal-skills.sqlite")
    : undefined;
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
      CREATE TABLE IF NOT EXISTS personal_skill_versions (
        skill_id TEXT NOT NULL, tenant TEXT NOT NULL, owner TEXT NOT NULL,
        name TEXT NOT NULL, version INTEGER NOT NULL,
        description TEXT NOT NULL, source TEXT NOT NULL,
        markdown TEXT NOT NULL, sha256 TEXT NOT NULL,
        origin TEXT NOT NULL CHECK(origin IN ('install','update','rollback')),
        based_on INTEGER, recorded INTEGER NOT NULL,
        PRIMARY KEY (skill_id,version)
      );
      CREATE TABLE IF NOT EXISTS personal_skill_files (
        skill_id TEXT NOT NULL, tenant TEXT NOT NULL, owner TEXT NOT NULL,
        version INTEGER NOT NULL, path TEXT NOT NULL,
        sha256 TEXT NOT NULL, size INTEGER NOT NULL, content TEXT NOT NULL,
        recorded INTEGER NOT NULL,
        PRIMARY KEY (skill_id,version,path)
      );
      CREATE TABLE IF NOT EXISTS personal_skill_validations (
        skill_id TEXT NOT NULL, tenant TEXT NOT NULL, owner TEXT NOT NULL,
        version INTEGER NOT NULL, sha256 TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('passed','failed','error')),
        results TEXT NOT NULL,
        actor TEXT NOT NULL CHECK(actor IN ('user','agent-pipeline')),
        recorded INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS personal_skill_validations_lookup
        ON personal_skill_validations (skill_id,version,sha256,recorded);
      CREATE TABLE IF NOT EXISTS personal_skill_provenance (
        skill_id TEXT NOT NULL, tenant TEXT NOT NULL, owner TEXT NOT NULL,
        version INTEGER NOT NULL,
        authoring_run TEXT, conversation_id TEXT, gap_id TEXT, parent TEXT,
        recorded INTEGER NOT NULL,
        PRIMARY KEY (skill_id,version)
      );
      CREATE TABLE IF NOT EXISTS skill_capability_gaps (
        id TEXT PRIMARY KEY, tenant TEXT NOT NULL, owner TEXT NOT NULL,
        conversation_id TEXT NOT NULL, run_id TEXT,
        task_ref TEXT NOT NULL, capability TEXT NOT NULL, description TEXT NOT NULL,
        router_decision_id TEXT, considered TEXT NOT NULL, filters TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('open','drafted','registered')),
        created INTEGER NOT NULL, updated INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS skill_drafts (
        id TEXT PRIMARY KEY, tenant TEXT NOT NULL, owner TEXT NOT NULL,
        gap_id TEXT, conversation_id TEXT NOT NULL, authoring_run TEXT NOT NULL,
        name TEXT NOT NULL, description TEXT NOT NULL,
        markdown TEXT NOT NULL, sha256 TEXT NOT NULL, files TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','approved')),
        created INTEGER NOT NULL, decided INTEGER,
        registered_skill_id TEXT
      );
      CREATE TABLE IF NOT EXISTS skill_activation_lineage (
        tenant TEXT NOT NULL, owner TEXT NOT NULL, run TEXT NOT NULL,
        skill TEXT NOT NULL, version INTEGER NOT NULL, phase TEXT NOT NULL,
        gap_id TEXT NOT NULL, task_ref TEXT NOT NULL, authoring_run TEXT,
        recorded INTEGER NOT NULL,
        PRIMARY KEY (tenant,owner,run,skill,phase)
      );
      CREATE TABLE IF NOT EXISTS skill_execution_outcomes (
        id TEXT PRIMARY KEY, tenant TEXT NOT NULL, owner TEXT NOT NULL,
        skill_id TEXT NOT NULL, version INTEGER NOT NULL, sha256 TEXT NOT NULL,
        run_id TEXT NOT NULL, conversation_id TEXT,
        outcome TEXT NOT NULL CHECK(outcome IN ('succeeded','failed')),
        duration_ms INTEGER NOT NULL, verdict TEXT,
        recorded INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS skill_execution_outcomes_lookup
        ON skill_execution_outcomes (skill_id,tenant,owner,recorded);
      CREATE TABLE IF NOT EXISTS skill_improvement_drafts (
        id TEXT PRIMARY KEY, tenant TEXT NOT NULL, owner TEXT NOT NULL,
        skill_id TEXT NOT NULL, base_version INTEGER NOT NULL,
        name TEXT NOT NULL, description TEXT NOT NULL,
        markdown TEXT NOT NULL, sha256 TEXT NOT NULL, files TEXT NOT NULL,
        rationale TEXT NOT NULL, evidence TEXT NOT NULL,
        proposing_run TEXT NOT NULL, conversation_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('pending','approved')),
        created INTEGER NOT NULL, decided INTEGER, applied_version INTEGER
      );
      CREATE TABLE IF NOT EXISTS skill_task_resumptions (
        draft_id TEXT PRIMARY KEY, tenant TEXT NOT NULL, owner TEXT NOT NULL,
        gap_id TEXT, skill_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('resumed_with_skill','resumed_without_skill')),
        note TEXT NOT NULL, recorded INTEGER NOT NULL
      );
    `);
    return operation(db);
  } finally {
    db.close();
  }
}

function inTransaction<T>(db: DatabaseSync, operation: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

type SkillRow = {
  id: string;
  name: string;
  description: string;
  source: string;
  version: number;
  markdown: string;
  sha256: string;
  updated: number;
};

function seedHistoryIfEmpty(db: DatabaseSync, row: SkillRow) {
  // Registries created before version history existed have no rows for an
  // already-installed skill; seed the current version so history, update and
  // rollback work without a separate migration step.
  db.prepare(`
    INSERT INTO personal_skill_versions
      (skill_id,tenant,owner,name,version,description,source,markdown,sha256,origin,based_on,recorded)
    SELECT id,tenant,owner,name,version,description,source,markdown,sha256,'install',NULL,updated
    FROM personal_skills WHERE id=?
      AND NOT EXISTS (SELECT 1 FROM personal_skill_versions WHERE skill_id=?)
  `).run(row.id, row.id);
}

function recordVersion(
  db: DatabaseSync,
  scope: Scope,
  row: SkillRow,
  version: { description: string; source: string; markdown: string; sha256: string },
  number: number,
  origin: "install" | "update" | "rollback",
  basedOn: number | null,
  now: number,
) {
  db.prepare(`
    INSERT INTO personal_skill_versions
      (skill_id,tenant,owner,name,version,description,source,markdown,sha256,origin,based_on,recorded)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    row.id,
    scope.tenant,
    scope.user,
    row.name,
    number,
    version.description,
    version.source,
    version.markdown,
    version.sha256,
    origin,
    basedOn,
    now,
  );
}

// ---------------------------------------------------------------------------
// Component files (design §1.1): a v2 skill package is the manifest
// document plus a file set, stored per version in the same transaction
// as the version record. Content is addressed by its SHA-256; a
// version's file set is written exactly once, when the version is
// created, and never mutated afterwards.
// ---------------------------------------------------------------------------

export const skillFileByteLimit = 256 * 1024;
export const skillVersionFileByteLimit = 1024 * 1024;
export type SkillFileInput = { path: string; content: string };
export type SkillFileRecord = SkillFileInput & { sha256: string; size: number };

export function validateSkillFiles(files: readonly SkillFileInput[]): SkillFileRecord[] {
  if (files.length > 64)
    throw new InvalidSkill("A skill version may carry at most 64 component files.");
  const seen = new Set<string>();
  let total = 0;
  const records = files.map((input) => {
    const path = validateSkillComponentPath(input?.path, "A component file path");
    if (seen.has(path)) throw new InvalidSkill(`Duplicate component file: ${path}.`);
    seen.add(path);
    if (typeof input.content !== "string" || input.content.includes("\0"))
      throw new InvalidSkill(`Component file ${path} must be text.`);
    const size = Buffer.byteLength(input.content);
    if (size > skillFileByteLimit)
      throw new InvalidSkill(`Component file ${path} exceeds 256 KiB.`);
    total += size;
    if (total > skillVersionFileByteLimit)
      throw new InvalidSkill("Component files exceed 1 MiB per skill version.");
    return {
      path,
      content: input.content,
      sha256: createHash("sha256").update(input.content).digest("hex"),
      size,
    };
  });
  return records.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function storeSkillFiles(
  db: DatabaseSync,
  scope: Scope,
  skillId: string,
  version: number,
  records: readonly SkillFileRecord[],
  now: number,
) {
  db.prepare("DELETE FROM personal_skill_files WHERE skill_id=? AND version=?").run(
    skillId,
    version,
  );
  const insert = db.prepare(`
    INSERT INTO personal_skill_files (skill_id,tenant,owner,version,path,sha256,size,content,recorded)
    VALUES (?,?,?,?,?,?,?,?,?)
  `);
  for (const record of records)
    insert.run(
      skillId,
      scope.tenant,
      scope.user,
      version,
      record.path,
      record.sha256,
      record.size,
      record.content,
      now,
    );
}

function skillFileRecords(
  db: DatabaseSync,
  scope: Scope,
  skillId: string,
  version: number,
): SkillFileRecord[] {
  return db
    .prepare(`
    SELECT path,content,sha256,size FROM personal_skill_files
    WHERE skill_id=? AND version=? AND tenant=? AND owner=? ORDER BY path
  `)
    .all(skillId, version, scope.tenant, scope.user) as SkillFileRecord[];
}

function sameFileSet(a: readonly SkillFileRecord[], b: readonly SkillFileRecord[]) {
  return (
    a.length === b.length &&
    a.every((record, index) => record.path === b[index].path && record.sha256 === b[index].sha256)
  );
}

function skillExists(db: DatabaseSync, scope: Scope, id: string) {
  return Boolean(
    db
      .prepare(`
    SELECT 1 FROM personal_skills WHERE id=? AND tenant=? AND owner=?
  `)
      .get(id, scope.tenant, scope.user),
  );
}

export function listSkillFiles(file: string, scope: Scope, id: string, version: number) {
  return withRegistry(file, (db) => {
    if (!skillExists(db, scope, id)) return undefined;
    return db
      .prepare(`
      SELECT path,sha256,size FROM personal_skill_files
      WHERE skill_id=? AND version=? AND tenant=? AND owner=? ORDER BY path
    `)
      .all(id, version, scope.tenant, scope.user);
  });
}

export function readSkillFiles(file: string, scope: Scope, id: string, version: number) {
  return withRegistry(file, (db) => {
    if (!skillExists(db, scope, id)) return undefined;
    return skillFileRecords(db, scope, id, version);
  });
}

export function listSkills(file: string, scope: Scope) {
  return withRegistry(file, (db) =>
    db
      .prepare(`
    SELECT id,name,description,source,version,markdown,sha256,enabled,installed,updated,
      'personal' AS ownership FROM personal_skills WHERE tenant=? AND owner=? ORDER BY name
  `)
      .all(scope.tenant, scope.user),
  );
}

export function installSkill(
  file: string,
  scope: Scope,
  skill: ReturnType<typeof parseSkill>,
  source: "upload" | "editor",
  files: readonly SkillFileInput[] = [],
) {
  const records = validateSkillFiles(files);
  return withRegistry(file, (db) =>
    inTransaction(db, () => {
      const id = randomUUID();
      const now = Date.now();
      // An executable skill starts disabled: enablement is gated on a
      // passing validation record for the exact version (design §3.2),
      // and installation must not be a way around that gate.
      const enabled = skill.manifest.executables.length ? 0 : 1;
      const result = db
        .prepare(`
      INSERT INTO personal_skills (id,tenant,owner,name,description,source,markdown,sha256,enabled,installed,updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,owner,name) DO NOTHING
    `)
        .run(
          id,
          scope.tenant,
          scope.user,
          skill.name,
          skill.description,
          source,
          skill.markdown,
          skill.sha256,
          enabled,
          now,
          now,
        );
      if (!result.changes) return undefined;
      recordVersion(
        db,
        scope,
        {
          id,
          name: skill.name,
          description: skill.description,
          source,
          version: 1,
          markdown: skill.markdown,
          sha256: skill.sha256,
          updated: now,
        },
        { ...skill, source },
        1,
        "install",
        null,
        now,
      );
      storeSkillFiles(db, scope, id, 1, records, now);
      return id;
    }),
  );
}

export type SkillSource = "upload" | "editor" | "agent";

/**
 * The update itself, on an already-open registry connection, so
 * transactional callers (the improvement-draft decision) can apply
 * an update as one step of their own transaction. Behaviour is the
 * slice-1 contract: name immutable, identical content is a no-op,
 * any change is a new version, an executable new version lands
 * disabled until it is validated.
 */
function updateSkillInDb(
  db: DatabaseSync,
  scope: Scope,
  id: string,
  skill: ReturnType<typeof parseSkill>,
  source: SkillSource,
  provided: SkillFileRecord[] | undefined,
) {
  const row = db
    .prepare(`
    SELECT id,name,description,source,version,markdown,sha256,updated FROM personal_skills
    WHERE id=? AND tenant=? AND owner=?
  `)
    .get(id, scope.tenant, scope.user) as SkillRow | undefined;
  if (!row) return undefined;
  if (row.name !== skill.name)
    throw new InvalidSkill(
      "An update must keep the installed skill name; install the new name as a separate skill.",
    );
  const currentFiles = skillFileRecords(db, scope, id, row.version);
  // A version's identity is its full content: the document plus its
  // file set. An update is a no-op only when both are unchanged;
  // any change creates a new version (and voids prior validation).
  if (
    row.sha256 === skill.sha256 &&
    (provided === undefined || sameFileSet(currentFiles, provided))
  )
    return row.version;
  seedHistoryIfEmpty(db, row);
  const now = Date.now();
  const next = row.version + 1;
  recordVersion(db, scope, row, { ...skill, source }, next, "update", null, now);
  storeSkillFiles(db, scope, id, next, provided ?? currentFiles, now);
  // A new executable version has no validation record yet, so it
  // lands disabled even when the version it replaces was enabled.
  const executable = skill.manifest.executables.length > 0;
  db.prepare(`
    UPDATE personal_skills SET description=?,source=?,markdown=?,sha256=?,version=?,updated=?
    ${executable ? ",enabled=0" : ""} WHERE id=? AND tenant=? AND owner=?
  `).run(
    skill.description,
    source,
    skill.markdown,
    skill.sha256,
    next,
    now,
    id,
    scope.tenant,
    scope.user,
  );
  return next;
}

export function updateSkill(
  file: string,
  scope: Scope,
  id: string,
  skill: ReturnType<typeof parseSkill>,
  source: SkillSource,
  files?: readonly SkillFileInput[],
) {
  const provided = files === undefined ? undefined : validateSkillFiles(files);
  return withRegistry(file, (db) =>
    inTransaction(db, () => updateSkillInDb(db, scope, id, skill, source, provided)),
  );
}

export function deleteSkill(file: string, scope: Scope, id: string) {
  return withRegistry(file, (db) =>
    inTransaction(db, () => {
      db.prepare(`
      DELETE FROM personal_skill_versions WHERE skill_id=? AND tenant=? AND owner=?
    `).run(id, scope.tenant, scope.user);
      db.prepare(`
      DELETE FROM personal_skill_files WHERE skill_id=? AND tenant=? AND owner=?
    `).run(id, scope.tenant, scope.user);
      db.prepare(`
      DELETE FROM personal_skill_validations WHERE skill_id=? AND tenant=? AND owner=?
    `).run(id, scope.tenant, scope.user);
      return Boolean(
        db
          .prepare(`
      DELETE FROM personal_skills WHERE id=? AND tenant=? AND owner=?
    `)
          .run(id, scope.tenant, scope.user).changes,
      );
    }),
  );
}

export function listSkillVersions(file: string, scope: Scope, id: string) {
  return withRegistry(file, (db) => {
    const row = db
      .prepare(`
      SELECT id,name,description,source,version,markdown,sha256,updated FROM personal_skills
      WHERE id=? AND tenant=? AND owner=?
    `)
      .get(id, scope.tenant, scope.user) as SkillRow | undefined;
    if (!row) return undefined;
    seedHistoryIfEmpty(db, row);
    return db
      .prepare(`
      SELECT version,description,source,sha256,origin,based_on AS basedOn,recorded,
        'personal' AS ownership FROM personal_skill_versions
      WHERE skill_id=? AND tenant=? AND owner=? ORDER BY version
    `)
      .all(id, scope.tenant, scope.user);
  });
}

export function readSkillVersion(file: string, scope: Scope, id: string, version: number) {
  return withRegistry(file, (db) => {
    const row = db
      .prepare(`
      SELECT id,name,description,source,version,markdown,sha256,updated FROM personal_skills
      WHERE id=? AND tenant=? AND owner=?
    `)
      .get(id, scope.tenant, scope.user) as SkillRow | undefined;
    if (!row) return undefined;
    seedHistoryIfEmpty(db, row);
    return db
      .prepare(`
      SELECT skill_id AS id,name,description,source,version,markdown,sha256,origin,
        based_on AS basedOn,recorded,'personal' AS ownership FROM personal_skill_versions
      WHERE skill_id=? AND version=? AND tenant=? AND owner=?
    `)
      .get(id, version, scope.tenant, scope.user);
  });
}

export function rollbackSkill(file: string, scope: Scope, id: string, targetVersion: number) {
  return withRegistry(file, (db) =>
    inTransaction(db, () => {
      const row = db
        .prepare(`
      SELECT id,name,description,source,version,markdown,sha256,updated FROM personal_skills
      WHERE id=? AND tenant=? AND owner=?
    `)
        .get(id, scope.tenant, scope.user) as SkillRow | undefined;
      if (!row) return undefined;
      seedHistoryIfEmpty(db, row);
      const target = db
        .prepare(`
      SELECT description,source,markdown,sha256 FROM personal_skill_versions
      WHERE skill_id=? AND version=? AND tenant=? AND owner=?
    `)
        .get(id, targetVersion, scope.tenant, scope.user) as
        | { description: string; source: string; markdown: string; sha256: string }
        | undefined;
      if (!target) return undefined;
      const targetFiles = skillFileRecords(db, scope, id, targetVersion);
      // Rolling back to the content already current (document and file
      // set alike) changes nothing.
      if (
        target.sha256 === row.sha256 &&
        sameFileSet(targetFiles, skillFileRecords(db, scope, id, row.version))
      )
        return row.version;
      const now = Date.now();
      const next = row.version + 1;
      recordVersion(db, scope, row, target, next, "rollback", targetVersion, now);
      storeSkillFiles(db, scope, id, next, targetFiles, now);
      // The restored content is a new version number, so a validation
      // record earned by the original version does not carry over: an
      // executable rollback lands disabled until it is re-validated.
      const executable = parseSkill(target.markdown).manifest.executables.length > 0;
      db.prepare(`
      UPDATE personal_skills SET description=?,source=?,markdown=?,sha256=?,version=?,updated=?
      ${executable ? ",enabled=0" : ""} WHERE id=? AND tenant=? AND owner=?
    `).run(
        target.description,
        target.source,
        target.markdown,
        target.sha256,
        next,
        now,
        id,
        scope.tenant,
        scope.user,
      );
      return next;
    }),
  );
}

export function setSkillEnabled(file: string, scope: Scope, id: string, enabled: boolean) {
  return withRegistry(file, (db) => {
    if (enabled) {
      // Enablement gate (design §3.2): a version with executables may
      // be enabled only with a passing validation record for that
      // exact (version, sha256). Instruction-only versions keep the
      // pre-v2 behaviour. Disabling is never gated.
      const row = db
        .prepare(`
        SELECT version,markdown,sha256 FROM personal_skills WHERE id=? AND tenant=? AND owner=?
      `)
        .get(id, scope.tenant, scope.user) as
        | { version: number; markdown: string; sha256: string }
        | undefined;
      if (!row) return false;
      if (parseSkill(row.markdown).manifest.executables.length) {
        const latest = latestValidationRow(db, id, row.version, row.sha256);
        if (!latest || latest.status !== "passed") return false;
      }
    }
    return Boolean(
      db
        .prepare(`
      UPDATE personal_skills SET enabled=?,updated=? WHERE id=? AND tenant=? AND owner=?
    `)
        .run(Number(enabled), Date.now(), id, scope.tenant, scope.user).changes,
    );
  });
}

// ---------------------------------------------------------------------------
// Validation records (design §3.3): one appended record per validation
// run, keyed to the exact (version, sha256) it examined. The latest
// record for the current version is the enablement gate's only input,
// so any edit — which creates a new version — voids prior results by
// construction.
// ---------------------------------------------------------------------------

export type SkillValidationStatus = "passed" | "failed" | "error";
type ValidationRow = {
  status: SkillValidationStatus;
  results: string;
  actor: string;
  recorded: number;
};

function latestValidationRow(db: DatabaseSync, skillId: string, version: number, sha256: string) {
  return db
    .prepare(`
    SELECT status,results,actor,recorded FROM personal_skill_validations
    WHERE skill_id=? AND version=? AND sha256=? ORDER BY recorded DESC, rowid DESC LIMIT 1
  `)
    .get(skillId, version, sha256) as ValidationRow | undefined;
}

export function recordSkillValidation(
  file: string,
  scope: Scope,
  id: string,
  record: {
    version: number;
    sha256: string;
    status: SkillValidationStatus;
    results: unknown;
    actor: "user" | "agent-pipeline";
  },
) {
  return withRegistry(file, (db) => {
    if (!skillExists(db, scope, id)) return false;
    db.prepare(`
      INSERT INTO personal_skill_validations (skill_id,tenant,owner,version,sha256,status,results,actor,recorded)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(
      id,
      scope.tenant,
      scope.user,
      record.version,
      record.sha256,
      record.status,
      JSON.stringify(record.results ?? {}),
      record.actor,
      Date.now(),
    );
    return true;
  });
}

export function latestSkillValidation(
  file: string,
  scope: Scope,
  id: string,
  version: number,
  sha256: string,
) {
  return withRegistry(file, (db) => {
    if (!skillExists(db, scope, id)) return undefined;
    const latest = latestValidationRow(db, id, version, sha256);
    if (!latest) return null;
    return {
      status: latest.status,
      results: JSON.parse(latest.results) as Record<string, unknown>,
      actor: latest.actor,
      recorded: latest.recorded,
    };
  });
}

export function getSkillEnablement(file: string, scope: Scope, id: string) {
  return withRegistry(file, (db) => {
    const row = db
      .prepare(`
      SELECT version,markdown,sha256,enabled FROM personal_skills WHERE id=? AND tenant=? AND owner=?
    `)
      .get(id, scope.tenant, scope.user) as
      | { version: number; markdown: string; sha256: string; enabled: number }
      | undefined;
    if (!row) return undefined;
    const executable = parseSkill(row.markdown).manifest.executables.length > 0;
    const latest = executable ? latestValidationRow(db, id, row.version, row.sha256) : undefined;
    const results = latest ? (JSON.parse(latest.results) as Record<string, unknown>) : undefined;
    const missingDependencies = Array.isArray(results?.missingDependencies)
      ? (results.missingDependencies as string[])
      : [];
    const enableable = !executable || latest?.status === "passed";
    const reasons: string[] = [];
    if (executable && !latest)
      reasons.push(
        "This version declares executables and must pass sandbox validation before it can be enabled.",
      );
    if (executable && latest && latest.status !== "passed")
      reasons.push(
        missingDependencies.length
          ? `Missing worker executables: ${missingDependencies.join(", ")}.`
          : "The latest sandbox validation for this version did not pass.",
      );
    return {
      version: row.version,
      sha256: row.sha256,
      enabled: Boolean(row.enabled),
      executable,
      enableable,
      reasons,
      missingDependencies,
      validation: latest
        ? { status: latest.status, actor: latest.actor, recorded: latest.recorded }
        : null,
    };
  });
}

export function enabledSkillMetadata(file: string, scope: Scope) {
  return withRegistry(
    file,
    (db) =>
      db
        .prepare(`
    SELECT id,name,description,version,'personal' AS ownership FROM personal_skills
    WHERE tenant=? AND owner=? AND enabled=1 ORDER BY name
  `)
        .all(scope.tenant, scope.user) as SkillMetadata[],
  );
}

export function readSkill(file: string, scope: Scope, id: string) {
  return withRegistry(file, (db) =>
    db
      .prepare(`
    SELECT id,name,description,source,version,markdown,sha256,enabled,installed,updated,
      'personal' AS ownership FROM personal_skills WHERE id=? AND tenant=? AND owner=?
  `)
      .get(id, scope.tenant, scope.user),
  );
}

export function recordSkillActivation(
  file: string,
  scope: Scope,
  activation: Omit<SkillMetadata, "description"> & {
    sha256: string;
    traceId: string;
    runId: string;
    phase: string;
  },
) {
  withRegistry(file, (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS skill_activations (
      tenant TEXT NOT NULL, owner TEXT NOT NULL, trace TEXT NOT NULL, run TEXT NOT NULL,
      skill TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, ownership TEXT NOT NULL,
      sha256 TEXT NOT NULL, phase TEXT NOT NULL, created INTEGER NOT NULL,
      PRIMARY KEY (tenant,owner,run,skill,phase)
    )`);
    db.prepare("INSERT OR IGNORE INTO skill_activations VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(
      scope.tenant,
      scope.user,
      activation.traceId,
      activation.runId,
      activation.id,
      activation.name,
      activation.version,
      activation.ownership,
      activation.sha256,
      activation.phase,
      Date.now(),
    );
    // Reuse bookkeeping (design §5 step 7/8): an activation of an
    // agent-authored skill also records the lineage back to the
    // capability gap and task that produced the skill, so later
    // improvement proposals can be generated from real reuse.
    // Record only — nothing here updates the skill.
    const provenance = db
      .prepare(`
      SELECT gap_id,authoring_run FROM personal_skill_provenance
      WHERE skill_id=? AND version=? AND tenant=? AND owner=?
    `)
      .get(activation.id, activation.version, scope.tenant, scope.user) as
      | { gap_id: string | null; authoring_run: string | null }
      | undefined;
    if (provenance?.gap_id) {
      const gap = db
        .prepare(`
        SELECT task_ref FROM skill_capability_gaps WHERE id=? AND tenant=? AND owner=?
      `)
        .get(provenance.gap_id, scope.tenant, scope.user) as { task_ref: string } | undefined;
      if (gap)
        db.prepare(`
        INSERT OR IGNORE INTO skill_activation_lineage
          (tenant,owner,run,skill,version,phase,gap_id,task_ref,authoring_run,recorded)
        VALUES (?,?,?,?,?,?,?,?,?,?)
      `).run(
          scope.tenant,
          scope.user,
          activation.runId,
          activation.id,
          activation.version,
          activation.phase,
          provenance.gap_id,
          gap.task_ref,
          provenance.authoring_run,
          Date.now(),
        );
    }
  });
}

export function listSkillActivationLineage(file: string, scope: Scope, id: string) {
  return withRegistry(file, (db) => {
    if (!skillExists(db, scope, id)) return undefined;
    return db
      .prepare(`
      SELECT run,version,phase,gap_id AS gapId,task_ref AS taskRef,
        authoring_run AS authoringRun,recorded FROM skill_activation_lineage
      WHERE skill=? AND tenant=? AND owner=? ORDER BY recorded
    `)
      .all(id, scope.tenant, scope.user);
  });
}

// ---------------------------------------------------------------------------
// Agent-authored creation pipeline storage (design §5): capability
// gaps, drafts, and platform-stamped provenance. Drafts live OUTSIDE
// personal_skills: a draft is not installed, not enabled, and cannot
// be seen by skill selection, which reads personal_skills only. A
// draft enters the registry exclusively through approveSkillDraft —
// the user's registration decision — in one transaction.
// ---------------------------------------------------------------------------

export type CapabilityGapStatus = "open" | "drafted" | "registered";
export type CapabilityGapRecord = {
  id: string;
  conversationId: string;
  runId: string | null;
  taskRef: string;
  capability: string;
  description: string;
  routerDecisionId: string | null;
  considered: unknown[];
  filters: string[];
  status: CapabilityGapStatus;
  createdAt: number;
  updatedAt: number;
};

type GapRow = {
  id: string;
  conversation_id: string;
  run_id: string | null;
  task_ref: string;
  capability: string;
  description: string;
  router_decision_id: string | null;
  considered: string;
  filters: string;
  status: CapabilityGapStatus;
  created: number;
  updated: number;
};

function gapToRecord(row: GapRow): CapabilityGapRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    runId: row.run_id,
    taskRef: row.task_ref,
    capability: row.capability,
    description: row.description,
    routerDecisionId: row.router_decision_id,
    considered: JSON.parse(row.considered) as unknown[],
    filters: JSON.parse(row.filters) as string[],
    status: row.status,
    createdAt: row.created,
    updatedAt: row.updated,
  };
}

export function recordCapabilityGap(
  file: string,
  scope: Scope,
  input: {
    conversationId: string;
    runId?: string;
    taskRef: string;
    capability: string;
    description: string;
    routerDecisionId?: string;
    considered?: unknown[];
    filters?: string[];
  },
) {
  return withRegistry(file, (db) =>
    inTransaction(db, () => {
      // A run that re-reports the same unserved capability joins the
      // existing open gap instead of piling up duplicates — the same
      // join discipline the permission system applies to re-issued
      // calls (cycle 127).
      if (input.runId) {
        const existing = db
          .prepare(`
        SELECT * FROM skill_capability_gaps
        WHERE tenant=? AND owner=? AND run_id=? AND capability=? AND status!='registered'
        ORDER BY created ASC LIMIT 1
      `)
          .get(scope.tenant, scope.user, input.runId, input.capability) as GapRow | undefined;
        if (existing) return gapToRecord(existing);
      }
      const now = Date.now();
      const row: GapRow = {
        id: randomUUID(),
        conversation_id: input.conversationId,
        run_id: input.runId ?? null,
        task_ref: input.taskRef,
        capability: input.capability,
        description: input.description,
        router_decision_id: input.routerDecisionId ?? null,
        considered: JSON.stringify(input.considered ?? []),
        filters: JSON.stringify(input.filters ?? []),
        status: "open",
        created: now,
        updated: now,
      };
      db.prepare(`
      INSERT INTO skill_capability_gaps
        (id,tenant,owner,conversation_id,run_id,task_ref,capability,description,
         router_decision_id,considered,filters,status,created,updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
        row.id,
        scope.tenant,
        scope.user,
        row.conversation_id,
        row.run_id,
        row.task_ref,
        row.capability,
        row.description,
        row.router_decision_id,
        row.considered,
        row.filters,
        row.status,
        row.created,
        row.updated,
      );
      return gapToRecord(row);
    }),
  );
}

export function getCapabilityGap(file: string, scope: Scope, id: string) {
  return withRegistry(file, (db) => {
    const row = db
      .prepare(`
      SELECT * FROM skill_capability_gaps WHERE id=? AND tenant=? AND owner=?
    `)
      .get(id, scope.tenant, scope.user) as GapRow | undefined;
    return row ? gapToRecord(row) : undefined;
  });
}

export function listCapabilityGaps(
  file: string,
  scope: Scope,
  filter: { status?: CapabilityGapStatus } = {},
) {
  return withRegistry(file, (db) =>
    (
      db
        .prepare(`
    SELECT * FROM skill_capability_gaps WHERE tenant=? AND owner=?
    ${filter.status ? "AND status=?" : ""} ORDER BY created
  `)
        .all(
          ...(filter.status
            ? [scope.tenant, scope.user, filter.status]
            : [scope.tenant, scope.user]),
        ) as GapRow[]
    ).map(gapToRecord),
  );
}

export type SkillDraftStatus = "pending" | "approved";
export type SkillDraftRecord = {
  id: string;
  gapId: string | null;
  conversationId: string;
  authoringRun: string;
  name: string;
  description: string;
  markdown: string;
  sha256: string;
  files: SkillFileRecord[];
  status: SkillDraftStatus;
  createdAt: number;
  decidedAt: number | null;
  registeredSkillId: string | null;
};

type DraftRow = {
  id: string;
  gap_id: string | null;
  conversation_id: string;
  authoring_run: string;
  name: string;
  description: string;
  markdown: string;
  sha256: string;
  files: string;
  status: SkillDraftStatus;
  created: number;
  decided: number | null;
  registered_skill_id: string | null;
};

function draftToRecord(row: DraftRow): SkillDraftRecord {
  return {
    id: row.id,
    gapId: row.gap_id,
    conversationId: row.conversation_id,
    authoringRun: row.authoring_run,
    name: row.name,
    description: row.description,
    markdown: row.markdown,
    sha256: row.sha256,
    files: JSON.parse(row.files) as SkillFileRecord[],
    status: row.status,
    createdAt: row.created,
    decidedAt: row.decided,
    registeredSkillId: row.registered_skill_id,
  };
}

export function createSkillDraft(
  file: string,
  scope: Scope,
  input: {
    gapId: string;
    conversationId: string;
    authoringRun: string;
    skill: ReturnType<typeof parseSkill>;
    files?: readonly SkillFileInput[];
  },
) {
  const records = validateSkillFiles(input.files ?? []);
  return withRegistry(file, (db) =>
    inTransaction(db, () => {
      const gap = db
        .prepare(`
      SELECT status FROM skill_capability_gaps WHERE id=? AND tenant=? AND owner=?
    `)
        .get(input.gapId, scope.tenant, scope.user) as { status: CapabilityGapStatus } | undefined;
      if (!gap) throw new InvalidSkill("The capability gap this draft answers was not found.");
      if (gap.status === "registered")
        throw new InvalidSkill("That capability gap already has a registered skill.");
      const now = Date.now();
      const row: DraftRow = {
        id: randomUUID(),
        gap_id: input.gapId,
        conversation_id: input.conversationId,
        authoring_run: input.authoringRun,
        name: input.skill.name,
        description: input.skill.description,
        markdown: input.skill.markdown,
        sha256: input.skill.sha256,
        files: JSON.stringify(records),
        status: "pending",
        created: now,
        decided: null,
        registered_skill_id: null,
      };
      db.prepare(`
      INSERT INTO skill_drafts
        (id,tenant,owner,gap_id,conversation_id,authoring_run,name,description,
         markdown,sha256,files,status,created,decided,registered_skill_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
        row.id,
        scope.tenant,
        scope.user,
        row.gap_id,
        row.conversation_id,
        row.authoring_run,
        row.name,
        row.description,
        row.markdown,
        row.sha256,
        row.files,
        row.status,
        row.created,
        row.decided,
        row.registered_skill_id,
      );
      db.prepare(`
      UPDATE skill_capability_gaps SET status='drafted',updated=? WHERE id=? AND tenant=? AND owner=?
    `).run(now, input.gapId, scope.tenant, scope.user);
      return draftToRecord(row);
    }),
  );
}

export function getSkillDraft(file: string, scope: Scope, id: string) {
  return withRegistry(file, (db) => {
    const row = db
      .prepare(`
      SELECT * FROM skill_drafts WHERE id=? AND tenant=? AND owner=?
    `)
      .get(id, scope.tenant, scope.user) as DraftRow | undefined;
    return row ? draftToRecord(row) : undefined;
  });
}

export function listSkillDrafts(
  file: string,
  scope: Scope,
  filter: { conversationId?: string } = {},
) {
  return withRegistry(file, (db) =>
    (
      db
        .prepare(`
    SELECT * FROM skill_drafts WHERE tenant=? AND owner=?
    ${filter.conversationId ? "AND conversation_id=?" : ""} ORDER BY created
  `)
        .all(
          ...(filter.conversationId
            ? [scope.tenant, scope.user, filter.conversationId]
            : [scope.tenant, scope.user]),
        ) as DraftRow[]
    ).map(draftToRecord),
  );
}

/**
 * The registration act: the user's approval of a draft, and the
 * ONLY path by which an agent-authored skill enters the registry.
 * One transaction installs the skill with source "agent", stamps
 * the platform provenance from the draft's recorded authoring
 * context (never from the document's own claims), marks the draft
 * approved, and closes the gap as registered. The install follows
 * the ordinary rules: an executable skill lands disabled and stays
 * disabled until a passing sandbox validation exists (§3.2).
 */
export function approveSkillDraft(file: string, scope: Scope, draftId: string) {
  return withRegistry(file, (db) =>
    inTransaction(db, () => {
      const draftRow = db
        .prepare(`
      SELECT * FROM skill_drafts WHERE id=? AND tenant=? AND owner=?
    `)
        .get(draftId, scope.tenant, scope.user) as DraftRow | undefined;
      if (!draftRow || draftRow.status !== "pending") return undefined;
      const draft = draftToRecord(draftRow);
      const skill = parseSkill(draft.markdown);
      const now = Date.now();
      const id = randomUUID();
      const enabled = skill.manifest.executables.length ? 0 : 1;
      const result = db
        .prepare(`
      INSERT INTO personal_skills (id,tenant,owner,name,description,source,markdown,sha256,enabled,installed,updated)
      VALUES (?,?,?,?,?,'agent',?,?,?,?,?) ON CONFLICT(tenant,owner,name) DO NOTHING
    `)
        .run(
          id,
          scope.tenant,
          scope.user,
          skill.name,
          skill.description,
          skill.markdown,
          skill.sha256,
          enabled,
          now,
          now,
        );
      if (!result.changes)
        throw new InvalidSkill("A personal skill with this name is already installed.");
      recordVersion(
        db,
        scope,
        {
          id,
          name: skill.name,
          description: skill.description,
          source: "agent",
          version: 1,
          markdown: skill.markdown,
          sha256: skill.sha256,
          updated: now,
        },
        { ...skill, source: "agent" },
        1,
        "install",
        null,
        now,
      );
      storeSkillFiles(db, scope, id, 1, draft.files, now);
      db.prepare(`
      INSERT INTO personal_skill_provenance
        (skill_id,tenant,owner,version,authoring_run,conversation_id,gap_id,parent,recorded)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(
        id,
        scope.tenant,
        scope.user,
        1,
        draft.authoringRun,
        draft.conversationId,
        draft.gapId,
        skill.manifest.provenance?.parent ?? null,
        now,
      );
      db.prepare(`
      UPDATE skill_drafts SET status='approved',decided=?,registered_skill_id=?
      WHERE id=? AND tenant=? AND owner=?
    `).run(now, id, draftId, scope.tenant, scope.user);
      if (draft.gapId)
        db.prepare(`
      UPDATE skill_capability_gaps SET status='registered',updated=? WHERE id=? AND tenant=? AND owner=?
    `).run(now, draft.gapId, scope.tenant, scope.user);
      return { skillId: id, version: 1 };
    }),
  );
}

/**
 * Rejection discards the draft outright: the draft row (and with
 * it the only copy of the unregistered content) is deleted, no
 * registry row is written, and the gap reopens — the capability
 * is still missing, and a later run may draft again.
 */
export function rejectSkillDraft(file: string, scope: Scope, draftId: string) {
  return withRegistry(file, (db) =>
    inTransaction(db, () => {
      const draft = db
        .prepare(`
      SELECT gap_id,status FROM skill_drafts WHERE id=? AND tenant=? AND owner=?
    `)
        .get(draftId, scope.tenant, scope.user) as
        | { gap_id: string | null; status: SkillDraftStatus }
        | undefined;
      if (!draft || draft.status !== "pending") return false;
      db.prepare(`
      DELETE FROM skill_drafts WHERE id=? AND tenant=? AND owner=?
    `).run(draftId, scope.tenant, scope.user);
      if (draft.gap_id)
        db.prepare(`
      UPDATE skill_capability_gaps SET status='open',updated=? WHERE id=? AND tenant=? AND owner=?
        AND status='drafted'
    `).run(Date.now(), draft.gap_id, scope.tenant, scope.user);
      return true;
    }),
  );
}

export type SkillProvenanceRecord = {
  skillId: string;
  version: number;
  authoringRun: string | null;
  conversationId: string | null;
  gapId: string | null;
  parent: string | null;
  recorded: number;
};

/**
 * The capability gap a skill was created to fill, if any. The
 * creation lineage is a property of the SKILL: it is recorded on
 * the version that entered the registry, and later versions do
 * not restamp it — an applied improvement's provenance names the
 * version it improves (gap_id NULL), and a rollback stamps no
 * provenance at all. A reader binding a skill to the capability
 * it serves must therefore resolve the gap from the earliest
 * gap-bearing provenance record, never from the current
 * version's row alone, or the binding silently breaks at the
 * first version transition.
 */
export function readSkillGapId(file: string, scope: Scope, id: string) {
  return withRegistry(file, (db) => {
    if (!skillExists(db, scope, id)) return undefined;
    const row = db
      .prepare(`
      SELECT gap_id FROM personal_skill_provenance
      WHERE skill_id=? AND tenant=? AND owner=? AND gap_id IS NOT NULL
      ORDER BY version ASC LIMIT 1
    `)
      .get(id, scope.tenant, scope.user) as { gap_id: string } | undefined;
    return row?.gap_id ?? null;
  });
}

export function readSkillProvenance(file: string, scope: Scope, id: string, version = 1) {
  return withRegistry(file, (db) => {
    if (!skillExists(db, scope, id)) return undefined;
    const row = db
      .prepare(`
      SELECT authoring_run,conversation_id,gap_id,parent,recorded FROM personal_skill_provenance
      WHERE skill_id=? AND version=? AND tenant=? AND owner=?
    `)
      .get(id, version, scope.tenant, scope.user) as
      | {
          authoring_run: string | null;
          conversation_id: string | null;
          gap_id: string | null;
          parent: string | null;
          recorded: number;
        }
      | undefined;
    if (!row) return null;
    const result: SkillProvenanceRecord = {
      skillId: id,
      version,
      authoringRun: row.authoring_run,
      conversationId: row.conversation_id,
      gapId: row.gap_id,
      parent: row.parent,
      recorded: row.recorded,
    };
    return result;
  });
}

// ---------------------------------------------------------------------------
// Slice 4: execution outcomes, improvement drafts, task resumptions
// (design §5 steps 6–8). Outcomes are the measured record improvement
// proposals are generated from. An improvement is a DRAFT in its own
// table — never a live edit: the registry changes only when the
// user's decision applies the draft, through the same update path
// (new version, validation gate, rollback) as any other change.
// Resumptions are recorded once, so a failed validation is stated
// once and never silently retried by a repeated resumption call.
// ---------------------------------------------------------------------------

export type SkillExecutionOutcomeRecord = {
  id: string;
  skillId: string;
  version: number;
  sha256: string;
  runId: string;
  conversationId: string | null;
  outcome: "succeeded" | "failed";
  durationMs: number;
  verdict: string | null;
  recordedAt: number;
};

export function recordSkillExecutionOutcome(
  file: string,
  scope: Scope,
  input: {
    skillId: string;
    runId: string;
    conversationId?: string;
    outcome: "succeeded" | "failed";
    durationMs: number;
    verdict?: string;
  },
) {
  return withRegistry(file, (db) => {
    const row = db
      .prepare(`
      SELECT version,sha256 FROM personal_skills WHERE id=? AND tenant=? AND owner=?
    `)
      .get(input.skillId, scope.tenant, scope.user) as
      | { version: number; sha256: string }
      | undefined;
    if (!row) return undefined;
    const record: SkillExecutionOutcomeRecord = {
      id: randomUUID(),
      skillId: input.skillId,
      version: row.version,
      sha256: row.sha256,
      runId: input.runId,
      conversationId: input.conversationId ?? null,
      outcome: input.outcome,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      verdict: input.verdict ?? null,
      recordedAt: Date.now(),
    };
    db.prepare(`
      INSERT INTO skill_execution_outcomes
        (id,tenant,owner,skill_id,version,sha256,run_id,conversation_id,outcome,duration_ms,verdict,recorded)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      record.id,
      scope.tenant,
      scope.user,
      record.skillId,
      record.version,
      record.sha256,
      record.runId,
      record.conversationId,
      record.outcome,
      record.durationMs,
      record.verdict,
      record.recordedAt,
    );
    return record;
  });
}

export function listSkillExecutionOutcomes(file: string, scope: Scope, skillId: string) {
  return withRegistry(file, (db) => {
    if (!skillExists(db, scope, skillId)) return undefined;
    return db
      .prepare(`
      SELECT id,skill_id AS skillId,version,sha256,run_id AS runId,
        conversation_id AS conversationId,outcome,duration_ms AS durationMs,
        verdict,recorded AS recordedAt FROM skill_execution_outcomes
      WHERE skill_id=? AND tenant=? AND owner=? ORDER BY recorded
    `)
      .all(skillId, scope.tenant, scope.user) as SkillExecutionOutcomeRecord[];
  });
}

export type SkillOutcomeSummary = {
  total: number;
  succeeded: number;
  failed: number;
  averageDurationMs: number;
  verdicts: string[];
};

export function summarizeSkillOutcomes(
  outcomes: readonly SkillExecutionOutcomeRecord[],
): SkillOutcomeSummary {
  const succeeded = outcomes.filter((o) => o.outcome === "succeeded").length;
  return {
    total: outcomes.length,
    succeeded,
    failed: outcomes.length - succeeded,
    averageDurationMs: outcomes.length
      ? Math.round(outcomes.reduce((sum, o) => sum + o.durationMs, 0) / outcomes.length)
      : 0,
    verdicts: outcomes.map((o) => o.verdict).filter((v): v is string => Boolean(v)),
  };
}

export type SkillImprovementDraftStatus = "pending" | "approved";
export type SkillImprovementDraftRecord = {
  id: string;
  skillId: string;
  baseVersion: number;
  name: string;
  description: string;
  markdown: string;
  sha256: string;
  files: SkillFileRecord[];
  rationale: string;
  evidence: SkillOutcomeSummary & { outcomeIds: string[] };
  proposingRun: string;
  conversationId: string | null;
  status: SkillImprovementDraftStatus;
  createdAt: number;
  decidedAt: number | null;
  appliedVersion: number | null;
};

type ImprovementRow = {
  id: string;
  skill_id: string;
  base_version: number;
  name: string;
  description: string;
  markdown: string;
  sha256: string;
  files: string;
  rationale: string;
  evidence: string;
  proposing_run: string;
  conversation_id: string | null;
  status: SkillImprovementDraftStatus;
  created: number;
  decided: number | null;
  applied_version: number | null;
};

function improvementToRecord(row: ImprovementRow): SkillImprovementDraftRecord {
  return {
    id: row.id,
    skillId: row.skill_id,
    baseVersion: row.base_version,
    name: row.name,
    description: row.description,
    markdown: row.markdown,
    sha256: row.sha256,
    files: JSON.parse(row.files) as SkillFileRecord[],
    rationale: row.rationale,
    evidence: JSON.parse(row.evidence) as SkillImprovementDraftRecord["evidence"],
    proposingRun: row.proposing_run,
    conversationId: row.conversation_id,
    status: row.status,
    createdAt: row.created,
    decidedAt: row.decided,
    appliedVersion: row.applied_version,
  };
}

/**
 * Stores an improvement draft against a registered skill. The
 * evidence snapshot is computed here from the recorded outcomes —
 * the proposer's own claims about performance are not the record.
 * Drafting changes nothing in the registry: no version, no content,
 * no enablement state moves until a decision applies the draft.
 * One pending draft per skill: a second proposal joins the refusal
 * path (the pending draft must be decided first), mirroring the
 * gap join discipline.
 */
export function createSkillImprovementDraft(
  file: string,
  scope: Scope,
  input: {
    skillId: string;
    proposingRun: string;
    conversationId?: string;
    skill: ReturnType<typeof parseSkill>;
    files?: readonly SkillFileInput[];
    rationale: string;
  },
) {
  const records = validateSkillFiles(input.files ?? []);
  return withRegistry(file, (db) =>
    inTransaction(db, () => {
      const row = db
        .prepare(`
      SELECT name,version FROM personal_skills WHERE id=? AND tenant=? AND owner=?
    `)
        .get(input.skillId, scope.tenant, scope.user) as
        | { name: string; version: number }
        | undefined;
      if (!row) return undefined;
      if (row.name !== input.skill.name)
        throw new InvalidSkill("An improvement must keep the installed skill name.");
      const pending = db
        .prepare(`
      SELECT id FROM skill_improvement_drafts
      WHERE skill_id=? AND tenant=? AND owner=? AND status='pending'
    `)
        .get(input.skillId, scope.tenant, scope.user);
      if (pending)
        throw new InvalidSkill(
          "An improvement draft for this skill is already awaiting a decision.",
        );
      const outcomes = db
        .prepare(`
      SELECT id,skill_id AS skillId,version,sha256,run_id AS runId,
        conversation_id AS conversationId,outcome,duration_ms AS durationMs,
        verdict,recorded AS recordedAt FROM skill_execution_outcomes
      WHERE skill_id=? AND tenant=? AND owner=? ORDER BY recorded
    `)
        .all(input.skillId, scope.tenant, scope.user) as SkillExecutionOutcomeRecord[];
      if (!outcomes.length)
        throw new InvalidSkill(
          "An improvement proposal needs at least one recorded execution outcome.",
        );
      const now = Date.now();
      const draft: ImprovementRow = {
        id: randomUUID(),
        skill_id: input.skillId,
        base_version: row.version,
        name: input.skill.name,
        description: input.skill.description,
        markdown: input.skill.markdown,
        sha256: input.skill.sha256,
        files: JSON.stringify(records),
        rationale: input.rationale,
        evidence: JSON.stringify({
          ...summarizeSkillOutcomes(outcomes),
          outcomeIds: outcomes.map((o) => o.id),
        }),
        proposing_run: input.proposingRun,
        conversation_id: input.conversationId ?? null,
        status: "pending",
        created: now,
        decided: null,
        applied_version: null,
      };
      db.prepare(`
      INSERT INTO skill_improvement_drafts
        (id,tenant,owner,skill_id,base_version,name,description,markdown,sha256,files,
         rationale,evidence,proposing_run,conversation_id,status,created,decided,applied_version)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
        draft.id,
        scope.tenant,
        scope.user,
        draft.skill_id,
        draft.base_version,
        draft.name,
        draft.description,
        draft.markdown,
        draft.sha256,
        draft.files,
        draft.rationale,
        draft.evidence,
        draft.proposing_run,
        draft.conversation_id,
        draft.status,
        draft.created,
        draft.decided,
        draft.applied_version,
      );
      return improvementToRecord(draft);
    }),
  );
}

export function getSkillImprovementDraft(file: string, scope: Scope, draftId: string) {
  return withRegistry(file, (db) => {
    const row = db
      .prepare(`
      SELECT * FROM skill_improvement_drafts WHERE id=? AND tenant=? AND owner=?
    `)
      .get(draftId, scope.tenant, scope.user) as ImprovementRow | undefined;
    return row ? improvementToRecord(row) : undefined;
  });
}

export function listSkillImprovementDrafts(file: string, scope: Scope, skillId: string) {
  return withRegistry(file, (db) => {
    if (!skillExists(db, scope, skillId)) return undefined;
    return (
      db
        .prepare(`
      SELECT * FROM skill_improvement_drafts
      WHERE skill_id=? AND tenant=? AND owner=? ORDER BY created
    `)
        .all(skillId, scope.tenant, scope.user) as ImprovementRow[]
    ).map(improvementToRecord);
  });
}

/**
 * The decision half of an improvement: applies a PENDING draft as
 * a new version of the skill, through the ordinary update path
 * (source "agent", platform-stamped provenance naming the version
 * it improves, executable content lands disabled behind the same
 * validation gate). This is the only function that can turn a
 * draft into registry state, and it refuses anything that is not
 * a pending draft, a draft whose base version has been superseded,
 * and content identical to the current version (an "improvement"
 * that changes nothing). A decided draft cannot be decided again.
 */
export function applySkillImprovementDraft(file: string, scope: Scope, draftId: string) {
  return withRegistry(file, (db) =>
    inTransaction(db, () => {
      const row = db
        .prepare(`
      SELECT * FROM skill_improvement_drafts WHERE id=? AND tenant=? AND owner=?
    `)
        .get(draftId, scope.tenant, scope.user) as ImprovementRow | undefined;
      if (!row || row.status !== "pending") return undefined;
      const draft = improvementToRecord(row);
      const skill = parseSkill(draft.markdown);
      const current = db
        .prepare(`
      SELECT version,sha256 FROM personal_skills WHERE id=? AND tenant=? AND owner=?
    `)
        .get(draft.skillId, scope.tenant, scope.user) as
        | { version: number; sha256: string }
        | undefined;
      if (!current) return undefined;
      if (current.version !== draft.baseVersion)
        throw new InvalidSkill(
          "This improvement was drafted against a superseded version; draft a new improvement against the current version.",
        );
      if (
        current.sha256 === draft.sha256 &&
        sameFileSet(skillFileRecords(db, scope, draft.skillId, current.version), draft.files)
      )
        throw new InvalidSkill("This improvement does not change the skill's content.");
      const applied = updateSkillInDb(db, scope, draft.skillId, skill, "agent", draft.files);
      if (applied === undefined) return undefined;
      const now = Date.now();
      db.prepare(`
      INSERT INTO personal_skill_provenance
        (skill_id,tenant,owner,version,authoring_run,conversation_id,gap_id,parent,recorded)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(
        draft.skillId,
        scope.tenant,
        scope.user,
        applied,
        draft.proposingRun,
        draft.conversationId,
        null,
        `${draft.name}@${draft.baseVersion}`,
        now,
      );
      db.prepare(`
      UPDATE skill_improvement_drafts SET status='approved',decided=?,applied_version=?
      WHERE id=? AND tenant=? AND owner=?
    `).run(now, applied, draftId, scope.tenant, scope.user);
      return { skillId: draft.skillId, version: applied };
    }),
  );
}

/**
 * Rejection discards the improvement draft outright — the draft
 * row is the only copy of the unapplied content — and changes
 * nothing in the registry.
 */
export function rejectSkillImprovementDraft(file: string, scope: Scope, draftId: string) {
  return withRegistry(file, (db) =>
    inTransaction(db, () => {
      const draft = db
        .prepare(`
      SELECT status FROM skill_improvement_drafts WHERE id=? AND tenant=? AND owner=?
    `)
        .get(draftId, scope.tenant, scope.user) as
        | { status: SkillImprovementDraftStatus }
        | undefined;
      if (!draft || draft.status !== "pending") return false;
      return Boolean(
        db
          .prepare(`
      DELETE FROM skill_improvement_drafts WHERE id=? AND tenant=? AND owner=?
    `)
          .run(draftId, scope.tenant, scope.user).changes,
      );
    }),
  );
}

export type SkillTaskResumptionRecord = {
  draftId: string;
  gapId: string | null;
  skillId: string;
  status: "resumed_with_skill" | "resumed_without_skill";
  note: string;
  recordedAt: number;
};

export function recordSkillTaskResumption(
  file: string,
  scope: Scope,
  input: {
    draftId: string;
    gapId?: string | null;
    skillId: string;
    status: SkillTaskResumptionRecord["status"];
    note: string;
  },
) {
  return withRegistry(file, (db) => {
    const record: SkillTaskResumptionRecord = {
      draftId: input.draftId,
      gapId: input.gapId ?? null,
      skillId: input.skillId,
      status: input.status,
      note: input.note,
      recordedAt: Date.now(),
    };
    db.prepare(`
      INSERT OR IGNORE INTO skill_task_resumptions
        (draft_id,tenant,owner,gap_id,skill_id,status,note,recorded)
      VALUES (?,?,?,?,?,?,?,?)
    `).run(
      record.draftId,
      scope.tenant,
      scope.user,
      record.gapId,
      record.skillId,
      record.status,
      record.note,
      record.recordedAt,
    );
    return record;
  });
}

export function getSkillTaskResumption(file: string, scope: Scope, draftId: string) {
  return withRegistry(file, (db) => {
    const row = db
      .prepare(`
      SELECT draft_id AS draftId,gap_id AS gapId,skill_id AS skillId,status,note,
        recorded AS recordedAt FROM skill_task_resumptions
      WHERE draft_id=? AND tenant=? AND owner=?
    `)
      .get(draftId, scope.tenant, scope.user) as SkillTaskResumptionRecord | undefined;
    return row;
  });
}

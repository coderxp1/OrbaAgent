import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  convertSkill,
  deleteSkill,
  installSkill,
  listSkillVersions,
  listSkills,
  parseSkill,
  readSkill,
  readSkillVersion,
  rollbackSkill,
  setSkillEnabled,
  updateSkill,
} from "./personal-skills";

const draftV1 =
  "---\nname: premium-fashion-design\ndescription: Editorial direction for fashion.\n---\nUse campaign photography.";
const draftV2 =
  "---\nname: premium-fashion-design\ndescription: Editorial direction for fashion, revised.\n---\nUse campaign photography and runway video.";

it("installs and disables a persisted skill within the authenticated owner and tenant", () => {
  const temp = mkdtempSync(join(tmpdir(), "orba-skills-"));
  const file = join(temp, "skills.sqlite");
  const owner = { tenant: "tenant", user: "owner" };
  const otherUser = { ...owner, user: "member" };
  const otherTenant = { ...owner, tenant: "other" };
  try {
    const draft = parseSkill(
      "---\nname: premium-fashion-design\ndescription: >\n  Editorial direction for fashion.\n---\nUse campaign photography.",
    );
    const id = installSkill(file, owner, draft, "upload")!;
    expect(id).toBeTruthy();
    expect(installSkill(file, owner, draft, "upload")).toBeUndefined();
    expect(listSkills(file, owner)[0]).toMatchObject({ id, sha256: draft.sha256, enabled: 1 });
    for (const scope of [otherUser, otherTenant]) {
      expect(listSkills(file, scope)).toEqual([]);
      expect(setSkillEnabled(file, scope, id, false)).toBe(false);
    }
    expect(setSkillEnabled(file, owner, id, false)).toBe(true);
    expect(listSkills(file, owner)[0]).toMatchObject({ id, enabled: 0 });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("requires explicit conversion of plain Markdown and rejects invalid metadata and aliases", () => {
  expect(() => parseSkill("# Use editorial art direction")).toThrow("YAML metadata");
  expect(
    convertSkill("premium-fashion-design", "Fashion design", "# Use editorial art direction").name,
  ).toBe("premium-fashion-design");
  expect(() => parseSkill("---\nname: &id abc\ndescription: *id\n---\nText")).toThrow("aliases");
  expect(() => parseSkill("---\nname: ../other\ndescription: Sample\n---\nText")).toThrow(
    "lowercase",
  );
});

it("updates a skill with a version increment and retains the superseded version", () => {
  const temp = mkdtempSync(join(tmpdir(), "orba-skills-"));
  const file = join(temp, "skills.sqlite");
  const owner = { tenant: "tenant", user: "owner" };
  const otherUser = { ...owner, user: "member" };
  try {
    const v1 = parseSkill(draftV1);
    const v2 = parseSkill(draftV2);
    const id = installSkill(file, owner, v1, "upload")!;
    expect(setSkillEnabled(file, owner, id, false)).toBe(true);
    expect(updateSkill(file, owner, id, v2, "editor")).toBe(2);
    expect(readSkill(file, owner, id)).toMatchObject({
      id,
      version: 2,
      sha256: v2.sha256,
      enabled: 0,
    });
    const versions = listSkillVersions(file, owner, id)!;
    expect(versions.map((entry) => entry.version)).toEqual([1, 2]);
    expect(versions[0]).toMatchObject({ sha256: v1.sha256, origin: "install" });
    expect(versions[1]).toMatchObject({ sha256: v2.sha256, origin: "update" });
    expect(readSkillVersion(file, owner, id, 1)).toMatchObject({
      markdown: v1.markdown,
      sha256: v1.sha256,
    });
    // Identical content is not an update: no increment, no new history row.
    expect(updateSkill(file, owner, id, v2, "editor")).toBe(2);
    expect(listSkillVersions(file, owner, id)).toHaveLength(2);
    // The name is the skill's identity; an update may not rename it.
    const renamed = parseSkill(
      "---\nname: other-name\ndescription: Editorial direction for fashion.\n---\nUse campaign photography.",
    );
    expect(() => updateSkill(file, owner, id, renamed, "editor")).toThrow(
      "keep the installed skill name",
    );
    // Scope isolation holds for every lifecycle operation.
    expect(updateSkill(file, otherUser, id, v1, "upload")).toBeUndefined();
    expect(listSkillVersions(file, otherUser, id)).toBeUndefined();
    expect(readSkillVersion(file, otherUser, id, 1)).toBeUndefined();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("rolls back to a prior version as a new version and deletes skill plus history", () => {
  const temp = mkdtempSync(join(tmpdir(), "orba-skills-"));
  const file = join(temp, "skills.sqlite");
  const owner = { tenant: "tenant", user: "owner" };
  const otherTenant = { ...owner, tenant: "other" };
  try {
    const v1 = parseSkill(draftV1);
    const v2 = parseSkill(draftV2);
    const id = installSkill(file, owner, v1, "upload")!;
    expect(updateSkill(file, owner, id, v2, "editor")).toBe(2);
    // Rolling back restores the earlier content under a fresh version number;
    // history is append-only so activation records stay meaningful.
    expect(rollbackSkill(file, owner, id, 1)).toBe(3);
    expect(readSkill(file, owner, id)).toMatchObject({
      version: 3,
      sha256: v1.sha256,
      markdown: v1.markdown,
    });
    const versions = listSkillVersions(file, owner, id)!;
    expect(versions.map((entry) => entry.version)).toEqual([1, 2, 3]);
    expect(versions[2]).toMatchObject({ origin: "rollback", basedOn: 1, sha256: v1.sha256 });
    // Rolling back to the content already current, or to a missing version, changes nothing.
    expect(rollbackSkill(file, owner, id, 3)).toBe(3);
    expect(rollbackSkill(file, owner, id, 99)).toBeUndefined();
    expect(rollbackSkill(file, otherTenant, id, 1)).toBeUndefined();
    expect(listSkillVersions(file, owner, id)).toHaveLength(3);
    // Delete removes the skill and its history for the owner only.
    expect(deleteSkill(file, otherTenant, id)).toBe(false);
    expect(deleteSkill(file, owner, id)).toBe(true);
    expect(readSkill(file, owner, id)).toBeUndefined();
    expect(listSkillVersions(file, owner, id)).toBeUndefined();
    expect(listSkills(file, owner)).toEqual([]);
    expect(deleteSkill(file, owner, id)).toBe(false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("seeds version history for registries created before history existed", () => {
  const temp = mkdtempSync(join(tmpdir(), "orba-skills-"));
  const file = join(temp, "skills.sqlite");
  const owner = { tenant: "tenant", user: "owner" };
  try {
    // A pre-history registry: only the original table, a skill already at version 3.
    const legacy = new DatabaseSync(file);
    legacy.exec(`CREATE TABLE personal_skills (
      id TEXT PRIMARY KEY, tenant TEXT NOT NULL, owner TEXT NOT NULL,
      name TEXT NOT NULL, description TEXT NOT NULL, source TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1, markdown TEXT NOT NULL, sha256 TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
      installed INTEGER NOT NULL, updated INTEGER NOT NULL,
      UNIQUE (tenant,owner,name))`);
    const v1 = parseSkill(draftV1);
    legacy
      .prepare(`INSERT INTO personal_skills (id,tenant,owner,name,description,source,version,markdown,sha256,enabled,installed,updated)
      VALUES (?,?,?,?,?,?,3,?,?,1,?,?)`)
      .run(
        "123e4567-e89b-42d3-a456-426614174000",
        "tenant",
        "owner",
        v1.name,
        v1.description,
        "upload",
        v1.markdown,
        v1.sha256,
        1000,
        2000,
      );
    legacy.close();
    const id = "123e4567-e89b-42d3-a456-426614174000";
    const versions = listSkillVersions(file, owner, id)!;
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ version: 3, sha256: v1.sha256, origin: "install" });
    const v2 = parseSkill(draftV2);
    expect(updateSkill(file, owner, id, v2, "editor")).toBe(4);
    expect(rollbackSkill(file, owner, id, 3)).toBe(5);
    expect(readSkill(file, owner, id)).toMatchObject({ version: 5, sha256: v1.sha256 });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

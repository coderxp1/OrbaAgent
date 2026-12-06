import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { convertSkill, installSkill, listSkills, parseSkill, setSkillEnabled } from "./personal-skills";

it("installs and disables a persisted skill within the authenticated owner and tenant", () => {
  const temp=mkdtempSync(join(tmpdir(),"orba-skills-"));
  const file=join(temp,"skills.sqlite");
  const owner={tenant:"tenant",user:"owner"};
  const otherUser={...owner,user:"member"};
  const otherTenant={...owner,tenant:"other"};
  try {
    const draft=parseSkill("---\nname: premium-fashion-design\ndescription: >\n  Editorial direction for fashion.\n---\nUse campaign photography.");
    const id=installSkill(file,owner,draft,"upload")!;
    expect(id).toBeTruthy();
    expect(installSkill(file,owner,draft,"upload")).toBeUndefined();
    expect(listSkills(file,owner)[0]).toMatchObject({id,sha256:draft.sha256,enabled:1});
    for (const scope of [otherUser,otherTenant]) {
      expect(listSkills(file,scope)).toEqual([]);
      expect(setSkillEnabled(file,scope,id,false)).toBe(false);
    }
    expect(setSkillEnabled(file,owner,id,false)).toBe(true);
    expect(listSkills(file,owner)[0]).toMatchObject({id,enabled:0});
  } finally { rmSync(temp,{recursive:true,force:true}); }
});

it("requires explicit conversion of plain Markdown and rejects invalid metadata and aliases", () => {
  expect(() => parseSkill("# Use editorial art direction")).toThrow("YAML metadata");
  expect(convertSkill("premium-fashion-design","Fashion design","# Use editorial art direction").name).toBe("premium-fashion-design");
  expect(() => parseSkill("---\nname: &id abc\ndescription: *id\n---\nText")).toThrow("aliases");
  expect(() => parseSkill("---\nname: ../other\ndescription: Sample\n---\nText")).toThrow("lowercase");
});

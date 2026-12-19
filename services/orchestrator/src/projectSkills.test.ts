import { expect, it } from "vitest";
import { projectSkillInstructions, projectSkillRegistry, selectProjectSkills } from "./projectSkills.js";

const tools = ["project_write_file", "project_validate", "project_publish"];

it("keeps the original project domain after a short clarification and marks unavailable capabilities", () => {
  const selected = selectProjectSkills([
    {role:"user", content:"Build me a landing page about pets."},
    {role:"assistant", content:"What kind of business?"},
    {role:"user", content:"Let's name the store HappyFeet."},
  ], tools);
  expect(selected.map(item => item.skill.id)).toContain("ecommerce-design");
  expect(selected.find(item => item.skill.id === "visual-qa")?.missing).toEqual(["project_visual_review"]);
  expect(projectSkillInstructions(selected)).toContain("Do not claim these steps occurred");
  expect(selectProjectSkills([{role:"user",content:"Write a Python script to summarize a CSV."}],tools)).toEqual([]);
});

it("selects motion when requested and never grants a capability", () => {
  expect(new Set(projectSkillRegistry.map(skill=>skill.id)).size).toBe(14); // 14 with the hallmark skill (2026-12-07)
  // project_import_font belongs in this fixture: unlike the conditional
  // image/review tools it is unconditionally part of the managed-project
  // toolset (managedProjectTools), so an authorized list that models the
  // full toolset includes it and the typography skill reports nothing
  // missing. The first test covers honest "missing" reporting for a
  // capability that is genuinely not authorized.
  const selected = selectProjectSkills([{role:"user",content:"Build a website with animated transitions."}],
    [...tools,"project_generate_image","project_visual_review","project_import_font"]);
  expect(selected.every(item => item.missing.length === 0)).toBe(true);
  expect(selected.map(item => item.skill.id)).toContain("motion-design");
});

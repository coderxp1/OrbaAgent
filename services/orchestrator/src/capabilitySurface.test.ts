import { describe, expect, it } from "vitest";
import { ProjectSkillWorkflow } from "./projectSkillWorkflow.js";

// The canonical managed-project tool surface. Every name the project
// workflow can allow at any stage must appear here, and every name
// here must be registered by the web app's managedProjectTools or
// added by the chat route (mirrored in
// apps/web/src/lib/capability-consistency.test.ts). The staging
// failures of 2026-12-08 — the workflow directing the model to
// project_generate_image / project_patch_file while neither was
// registered in project runs — are the regression this pins.
const CANONICAL_PROJECT_SURFACE = new Set([
  "project_write_file",
  "project_read_file",
  "project_run_command",
  "project_generate_image",
  "project_generate_video",
  "project_import_font",
  "project_validate",
  "project_publish",
  "project_visual_review",
  "project_patch_file",
  "project_specialist_proposal",
  "project_specialist_build",
  "project_specialist_photography",
]);

const ok = { success: true } as never;

function allowedAcrossStages(reviewEnabled: boolean): Set<string> {
  const workflow = new ProjectSkillWorkflow({ existingProject: false, reviewEnabled });
  const seen = new Set<string>();
  const collect = () => workflow.allowedNow().forEach((name) => seen.add(name));
  collect();
  workflow.observe("project_write_file", ok);
  collect();
  workflow.observe("project_generate_image", ok);
  collect();
  workflow.observe("project_validate", { success: true, metadata: { dispatchId: "d1" } } as never);
  collect();
  workflow.observe("project_publish", ok);
  collect();
  return seen;
}

describe("project workflow capability surface", () => {
  it("only ever allows tools on the canonical surface (no review)", () => {
    for (const name of allowedAcrossStages(false))
      expect(CANONICAL_PROJECT_SURFACE.has(name), `workflow allows unregistered-surface tool ${name}`).toBe(true);
  });

  it("only ever allows tools on the canonical surface (review enabled)", () => {
    for (const name of allowedAcrossStages(true))
      expect(CANONICAL_PROJECT_SURFACE.has(name), `workflow allows unregistered-surface tool ${name}`).toBe(true);
  });

  it("gate messages name only tools on the canonical surface", () => {
    const workflow = new ProjectSkillWorkflow({ existingProject: false, reviewEnabled: false });
    const message = workflow.gateMessage("project_publish");
    for (const match of message.matchAll(/project_[a-z_]+/g))
      expect(CANONICAL_PROJECT_SURFACE.has(match[0]), `gate message references ${match[0]}`).toBe(true);
  });
});

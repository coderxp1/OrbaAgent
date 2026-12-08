import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ITool } from "@orbaagent/agent-runtime";
import { entitlementsForPlan, type CallerIdentity } from "@orbaagent/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { managedProjectTools } from "./managed-project-task";

// Capability consistency audit (paul's unified-registry directive,
// 2026-12-08). The staging Bean & Leaf failures came from tools the
// workflow and policy advertised but the project run had not
// registered (project_generate_image gated on an unrelated review
// configuration; project_patch_file only on the non-project branch).
// This suite pins the registration side: in the staging-like
// configuration, every always-on surface tool must be registered,
// and the configuration-gated tools must appear exactly when their
// configuration is present. The workflow side is pinned in
// services/orchestrator/src/capabilitySurface.test.ts against the
// same canonical surface.
const ALWAYS_REGISTERED = [
  "project_run_command",
  "project_write_file",
  "project_read_file",
  "project_import_font",
  "project_validate",
  "project_publish",
];
// Added by the chat route beside managedProjectTools (not by this
// factory): project_patch_file for every project run, and the
// project_specialist_* tools when specialist execution is configured.
const ROUTE_ADDED = [
  "project_patch_file",
  "project_specialist_proposal",
  "project_specialist_build",
  "project_specialist_photography",
];

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const command: ITool = {
  definition: { name: "project_run_command", description: "stub command",
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false } },
  metadata: { name: "project_run_command", description: "stub command",
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    category: "process", provider: "native", riskTier: "TIER_2_EXEC", keywords: [] },
  async execute(args) {
    return { name: "project_run_command", toolCallId: String(args._toolCallId ?? ""), success: true, output: "{}" };
  },
};

function buildTools(imageEnabled: boolean, videoEnabled = false): string[] {
  const root = mkdtempSync(join(tmpdir(), "orba-capability-"));
  roots.push(root);
  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", join(root, "state.sqlite"));
  vi.stubEnv("ORBA_PROJECT_IMAGE_ENABLED", imageEnabled ? "true" : "false");
  vi.stubEnv("ORBA_PROJECT_VIDEO_ENABLED", videoEnabled ? "true" : "false");
  const identity: CallerIdentity = {
    tenantId: "tenant", userId: "owner", authenticated: true, source: "session",
    entitlements: entitlementsForPlan("pro"),
  };
  const tools = managedProjectTools(command, identity, "session_1760000000000", "run-1",
    new AbortController().signal, { required: false, photography: false });
  return tools.map((tool) => tool.definition.name);
}

describe("managed project capability registration", () => {
  it("registers the always-on surface in the staging configuration", () => {
    const names = buildTools(true);
    for (const name of ALWAYS_REGISTERED)
      expect(names, `missing always-on project tool ${name}`).toContain(name);
  });

  it("registers project_generate_image when image generation is enabled", () => {
    expect(buildTools(true)).toContain("project_generate_image");
  });

  it("withholds project_generate_image when the deployment flag is off", () => {
    // The orchestrator's availability guard answers calls to a
    // withheld tool with the real surface; registration must still
    // track the flag exactly so the audit detects drift.
    expect(buildTools(false)).not.toContain("project_generate_image");
  });

  it("registers project_generate_video only when video generation is enabled", () => {
    expect(buildTools(true, true)).toContain("project_generate_video");
    expect(buildTools(true, false)).not.toContain("project_generate_video");
  });

  it("keeps the canonical surface fully accounted for", () => {
    const names = new Set([...buildTools(true, true), ...ROUTE_ADDED]);
    for (const name of [...ALWAYS_REGISTERED, "project_generate_image", "project_generate_video", ...ROUTE_ADDED])
      expect(names.has(name), `canonical surface tool ${name} is unaccounted for`).toBe(true);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { PersonalSkillsMethodSource } from "./capability-methods/skills";
import { type RouteRequest, routeOperation } from "./capability-router";
import { listRouterDecisions } from "./capability-router-store";
import {
  createPermissionRequest,
  decidePermissionRequest,
  permissionSummaryHash,
  setToolPolicy,
} from "./permissions-store";
import {
  InvalidSkill,
  enabledSkillMetadata,
  getSkillEnablement,
  installSkill,
  listSkillActivationLineage,
  listSkillVersions,
  listSkills,
  parseSkill,
  readSkill,
  recordSkillActivation,
  recordSkillExecutionOutcome,
  rollbackSkill,
  setSkillEnabled,
  updateSkill,
} from "./personal-skills";
import type { WorkerCapabilities } from "./project-worker-capabilities";
import { assembleSkillDraft, decideSkillDraft, recordRouteOutcomeGap } from "./skill-creation";
import {
  decideSkillImprovement,
  getSkillImprovementCard,
  proposeSkillImprovement,
  resumeTaskAfterSkillRegistration,
} from "./skill-loop";

/**
 * Skills engine slice 4: the remaining loop (design §5 steps 6–8)
 * bound to the real capability router.
 * - rung 6: enabled validated skills are router candidates, under
 *   the same denied-means-denied discipline as every other rung;
 *   a skill's declared scope can only narrow;
 * - resumption: the interrupted task resumes after registration,
 *   with the skill when validation passes and without it — the
 *   failure stated — when it does not; a recorded resumption is
 *   never silently retried;
 * - improvements: measured outcomes generate a DRAFT that cannot
 *   self-apply; the decision applies it as a new version through
 *   the lifecycle, with rollback intact;
 * - reuse: a later conversation routes to the registered skill
 *   with no re-registration, journaled in router_decisions, with
 *   the activation and outcome in the registry's audit records.
 */

const tenantId = "tenant-loop";
const userId = "owner-loop";
const scope = { tenant: tenantId, user: userId };
const identity = { tenantId, userId };

// Each test gets a fresh registry + router state database (the
// registry keys skills by name per owner, and the router journal
// reads its path from the environment at call time).
const tempDirs: string[] = [];
let file: string;
let previousStateDb: string | undefined;

beforeAll(() => {
  previousStateDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
});

function freshFiles(): string {
  const dir = mkdtempSync(join(tmpdir(), "orba-skill-loop-"));
  tempDirs.push(dir);
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
  file = join(dir, "personal-skills.sqlite");
  return file;
}

afterAll(() => {
  if (previousStateDb === undefined)
    Reflect.deleteProperty(process.env, "ORBA_PROJECT_WORKER_STATE_DB");
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousStateDb;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const inventory: WorkerCapabilities = { executables: ["python3"], versions: {} };
const passingPorts = {
  fetchCapabilities: async () => inventory,
  execute: async () => ({ code: 0, stdout: "ok", stderr: "" }),
};

function routeRequest(
  partial: Partial<RouteRequest["intent"]> & { conversationId?: string; runId?: string },
): RouteRequest {
  return {
    identity,
    conversationId: partial.conversationId ?? "conv-loop-1",
    runId: partial.runId ?? "run-loop-1",
    profile: "max",
    intent: {
      operationClass: "execute",
      summary: "Reconcile the invoices",
      summaryHash: "loop-hash",
      costClass: "non-billable",
      location: "cloud",
      ...partial,
    },
  };
}

const executableMarkdown = (body: string) =>
  [
    "---",
    "name: invoice-reconciler",
    "description: Reconciles invoices against orders.",
    "executables:",
    "  - name: reconcile",
    "    entry: reconcile.py",
    "requires:",
    "  - tool: project_run_command",
    "    scope: workspace",
    "dependencies:",
    "  executables: [python3]",
    "tests:",
    "  - name: dry-run",
    "    entry: reconcile.py",
    '    args: ["--dry-run"]',
    "    expect_exit: 0",
    "---",
    body,
  ].join("\n");

const componentFiles = [{ path: "reconcile.py", content: "print('reconciled')\n" }];

/** Runs the creation pipeline end to end for the executable skill:
 *  exhausted route → gap → draft → user approval. Returns ids. */
async function createRegisteredSkill(conversationId = "conv-loop-1", runId = "run-loop-1") {
  const outcome = await routeOperation(
    routeRequest({
      conversationId,
      runId,
      capability: "invoice-reconciling",
    }),
    { sources: [] },
  );
  expect(outcome.outcome).toBe("unavailable");
  const request = recordRouteOutcomeGap(
    file,
    scope,
    { conversationId, runId, taskRef: "task-loop-1" },
    routeRequest({ conversationId, runId, capability: "invoice-reconciling" }).intent,
    outcome,
  );
  expect(request).toBeDefined();
  const draft = assembleSkillDraft(file, scope, {
    gapId: request!.gapId,
    conversationId,
    authoringRun: runId,
    markdown: executableMarkdown("Run reconcile.py for the requested month."),
    files: componentFiles,
  });
  const decided = decideSkillDraft(file, scope, draft.id, "approve");
  expect(decided).toMatchObject({ version: 1 });
  return {
    draftId: draft.id,
    gapId: request!.gapId,
    skillId: (decided as { skillId: string }).skillId,
  };
}

it("resumes the interrupted task with the skill after approval and passing validation", async () => {
  freshFiles();
  const { draftId, skillId } = await createRegisteredSkill();
  // Registration alone did not enable the executable skill.
  expect((readSkill(file, scope, skillId) as { enabled: number }).enabled).toBe(0);

  const resumed = await resumeTaskAfterSkillRegistration(file, scope, draftId, passingPorts);
  expect(resumed).toMatchObject({
    status: "resumed_with_skill",
    replayed: false,
    skillName: "invoice-reconciler",
  });
  expect(resumed!.context).toMatchObject({
    conversationId: "conv-loop-1",
    runId: "run-loop-1",
    taskRef: "task-loop-1",
    capability: "invoice-reconciling",
  });
  expect(resumed!.note).toContain("available");
  expect((readSkill(file, scope, skillId) as { enabled: number }).enabled).toBe(1);
  expect(enabledSkillMetadata(file, scope).map((s) => s.name)).toContain("invoice-reconciler");

  // A repeated resumption returns the recorded outcome and does
  // not re-run validation (the ports would throw if called).
  const replayed = await resumeTaskAfterSkillRegistration(file, scope, draftId, {
    fetchCapabilities: async () => {
      throw new Error("must not be called");
    },
    execute: async () => {
      throw new Error("must not be called");
    },
  });
  expect(replayed).toMatchObject({ status: "resumed_with_skill", replayed: true });
});

it("resumes without the skill when validation fails, states it, and never silently retries", async () => {
  freshFiles();
  const { draftId, skillId } = await createRegisteredSkill("conv-loop-2", "run-loop-2");
  const execute = vi.fn(async () => ({ code: 1, stdout: "", stderr: "boom" }));
  const resumed = await resumeTaskAfterSkillRegistration(file, scope, draftId, {
    fetchCapabilities: async () => inventory,
    execute,
  });
  expect(resumed!.status).toBe("resumed_without_skill");
  expect(resumed!.note).toContain("invoice-reconciler");
  expect(resumed!.note).toContain("sandbox validation failed");
  expect((readSkill(file, scope, skillId) as { enabled: number }).enabled).toBe(0);
  expect(setSkillEnabled(file, scope, skillId, true)).toBe(false);
  expect(execute).toHaveBeenCalledTimes(1);

  const replayed = await resumeTaskAfterSkillRegistration(file, scope, draftId, {
    fetchCapabilities: async () => inventory,
    execute,
  });
  expect(replayed).toMatchObject({ status: "resumed_without_skill", replayed: true });
  expect(execute).toHaveBeenCalledTimes(1);
});

it("never offers a skill on a denied route, and a denial opens no creation gap", async () => {
  freshFiles();
  const { draftId } = await createRegisteredSkill("conv-loop-3", "run-loop-3");
  const resumed = await resumeTaskAfterSkillRegistration(file, scope, draftId, passingPorts);
  expect(resumed!.status).toBe("resumed_with_skill");
  const source = new PersonalSkillsMethodSource(file);

  // (a) Standing deny on the skill's bridge tool: the candidate is
  // removed by the router's candidate filter and the route ends
  // denied — the skill is not offered through any other shape.
  setToolPolicy(identity, "project_run_command", "deny");
  try {
    const outcome = await routeOperation(
      routeRequest({
        conversationId: "conv-loop-3",
        capability: "invoice-reconciling",
      }),
      { sources: [source] },
    );
    expect(outcome.outcome).toBe("denied");
    if (outcome.outcome === "denied") expect(outcome.filters).toContain("standing_deny");
  } finally {
    setToolPolicy(identity, "project_run_command", null);
  }

  // (b) A decided denial of the operation itself ends the route
  // before ranking, and reporting that outcome records NO gap: a
  // skill must never be created to circumvent a denial.
  const row = createPermissionRequest({
    id: "perm_loop_denied",
    identity,
    conversationId: "conv-loop-3",
    tool: "project_run_command",
    summary: "Reconcile the invoices destructively",
  });
  decidePermissionRequest(identity, row.id, "deny_once");
  const intent = routeRequest({
    conversationId: "conv-loop-3",
    tool: "project_run_command",
    summary: "Reconcile the invoices destructively",
    summaryHash: permissionSummaryHash(
      "project_run_command",
      "Reconcile the invoices destructively",
    ),
  }).intent;
  const outcome = await routeOperation(
    routeRequest({
      conversationId: "conv-loop-3",
      tool: "project_run_command",
      summary: "Reconcile the invoices destructively",
      summaryHash: intent.summaryHash,
    }),
    { sources: [source] },
  );
  expect(outcome.outcome).toBe("denied");
  expect(
    recordRouteOutcomeGap(
      file,
      scope,
      { conversationId: "conv-loop-3", runId: "run-loop-3", taskRef: "task-loop-1" },
      intent,
      outcome,
    ),
  ).toBeUndefined();
});

it("a skill's declared scope only narrows: an undeclared tool intent is not offered the skill", async () => {
  freshFiles();
  const { draftId } = await createRegisteredSkill();
  await resumeTaskAfterSkillRegistration(file, scope, draftId, passingPorts);
  const source = new PersonalSkillsMethodSource(file);
  const offered = await source.enumerate(
    routeRequest({
      capability: "invoice-reconciling",
      tool: "project_run_command",
    }),
  );
  expect(offered.map((c) => c.methodId)).toContain("skill:invoice-reconciler");
  const narrowed = await source.enumerate(
    routeRequest({
      capability: "invoice-reconciling",
      tool: "send_email",
    }),
  );
  expect(narrowed.map((c) => c.methodId)).not.toContain("skill:invoice-reconciler");
});

it("a later conversation reuses the registered skill through the router, journaled, with no re-registration", async () => {
  freshFiles();
  const { draftId } = await createRegisteredSkill();
  await resumeTaskAfterSkillRegistration(file, scope, draftId, passingPorts);
  const skillsBefore = listSkills(file, scope).length;
  const outcome = await routeOperation(
    routeRequest({
      conversationId: "conv-loop-later",
      runId: "run-loop-later",
      capability: "invoice-reconciling",
    }),
    { sources: [new PersonalSkillsMethodSource(file)] },
  );
  expect(outcome.outcome).toBe("routed");
  if (outcome.outcome === "routed") {
    expect(outcome.candidate.methodId).toBe("skill:invoice-reconciler");
    expect(outcome.candidate.rung).toBe(6);
  }
  // No re-registration happened: the registry is unchanged.
  expect(listSkills(file, scope).length).toBe(skillsBefore);

  // The selection is in the router's journal for that conversation.
  const decisions = listRouterDecisions(identity, { conversationId: "conv-loop-later" });
  expect(
    decisions.some(
      (d) => d.outcome === "routed" && d.chosenMethodId === "skill:invoice-reconciler",
    ),
  ).toBe(true);

  // The load and its measured outcome land in the audit records,
  // with the lineage back to the creating gap.
  const meta = enabledSkillMetadata(file, scope).find((s) => s.name === "invoice-reconciler")!;
  const skill = readSkill(file, scope, meta.id) as { sha256: string };
  recordSkillActivation(file, scope, {
    id: meta.id,
    name: meta.name,
    version: meta.version,
    ownership: "personal",
    sha256: skill.sha256,
    traceId: "trace-later",
    runId: "run-loop-later",
    phase: "load",
  });
  const lineage = listSkillActivationLineage(file, scope, meta.id) as Array<{
    run: string;
    taskRef: string;
  }>;
  expect(
    lineage.some((entry) => entry.run === "run-loop-later" && entry.taskRef === "task-loop-1"),
  ).toBe(true);
  const outcomeRecord = recordSkillExecutionOutcome(file, scope, {
    skillId: meta.id,
    runId: "run-loop-later",
    conversationId: "conv-loop-later",
    outcome: "succeeded",
    durationMs: 420,
    verdict: "totals matched",
  });
  expect(outcomeRecord).toMatchObject({ version: meta.version, outcome: "succeeded" });
});

it("improvement drafts cannot self-apply; an approved improvement is a new version and rollback restores the old content", async () => {
  freshFiles();
  const created = await createRegisteredSkill();
  await resumeTaskAfterSkillRegistration(file, scope, created.draftId, passingPorts);
  const meta = enabledSkillMetadata(file, scope).find((s) => s.name === "invoice-reconciler")!;
  const skillId = meta.id;
  const before = readSkill(file, scope, skillId) as { version: number; markdown: string };
  recordSkillExecutionOutcome(file, scope, {
    skillId,
    runId: "run-imp-0",
    outcome: "succeeded",
    durationMs: 300,
    verdict: "totals matched",
  });
  recordSkillExecutionOutcome(file, scope, {
    skillId,
    runId: "run-imp-1",
    outcome: "failed",
    durationMs: 900,
    verdict: "missed a duplicate invoice",
  });

  const improved = executableMarkdown(
    "Run reconcile.py for the requested month, skipping duplicates already reconciled.",
  );
  const draft = proposeSkillImprovement(file, scope, {
    skillId,
    proposingRun: "run-imp-2",
    conversationId: "conv-loop-later",
    markdown: improved,
    files: componentFiles,
    rationale: "One recorded failure: a duplicate invoice was reconciled twice.",
  });
  expect(draft).toBeDefined();
  expect(draft!.baseVersion).toBe(before.version);
  // Generation changed nothing in the registry.
  const afterDraft = readSkill(file, scope, skillId) as { version: number; markdown: string };
  expect(afterDraft.version).toBe(before.version);
  expect(afterDraft.markdown).toBe(before.markdown);
  expect(listSkillVersions(file, scope, skillId)).toHaveLength(before.version);
  // The card carries the measured evidence, computed from outcomes.
  const card = getSkillImprovementCard(file, scope, draft!.id)!;
  expect(card.evidence.total).toBeGreaterThanOrEqual(2);
  expect(card.evidence.failed).toBeGreaterThanOrEqual(1);
  expect(card.provenance.parent).toBe(`invoice-reconciler@${before.version}`);
  // A second proposal while one is pending is refused.
  expect(() =>
    proposeSkillImprovement(file, scope, {
      skillId,
      proposingRun: "run-imp-3",
      markdown: improved,
      files: componentFiles,
      rationale: "duplicate proposal",
    }),
  ).toThrow(InvalidSkill);

  // Approval applies it as a new version, behind the same gate:
  // executable content lands disabled until re-validated.
  const applied = decideSkillImprovement(file, scope, draft!.id, "approve");
  expect(applied).toEqual({ skillId, version: before.version + 1 });
  const vNext = readSkill(file, scope, skillId) as {
    version: number;
    markdown: string;
    enabled: number;
  };
  expect(vNext.markdown).toBe(improved);
  expect(vNext.enabled).toBe(0);
  expect(getSkillEnablement(file, scope, skillId)?.enableable).toBe(false);
  // A decided draft cannot be applied again.
  expect(decideSkillImprovement(file, scope, draft!.id, "approve")).toBeUndefined();
  expect((readSkill(file, scope, skillId) as { version: number }).version).toBe(before.version + 1);

  // Rollback restores the prior content as a further new version.
  const rolled = rollbackSkill(file, scope, skillId, before.version);
  expect(rolled).toBe(before.version + 2);
  expect((readSkill(file, scope, skillId) as { markdown: string }).markdown).toBe(before.markdown);
});

it("a rejected improvement is discarded and a stale improvement is refused at decision time", async () => {
  freshFiles();
  const skill = installSkill(
    file,
    scope,
    parseSkill(
      [
        "---",
        "name: tide-reader",
        "description: Reads tide tables.",
        "---",
        "Read the tide table.",
      ].join("\n"),
    ),
    "editor",
  )!;
  recordSkillExecutionOutcome(file, scope, {
    skillId: skill,
    runId: "run-tide-1",
    outcome: "succeeded",
    durationMs: 100,
    verdict: "ok",
  });
  const v2 = [
    "---",
    "name: tide-reader",
    "description: Reads tide tables.",
    "---",
    "Read the tide table and report the next low tide.",
  ].join("\n");
  const draft = proposeSkillImprovement(file, scope, {
    skillId: skill,
    proposingRun: "run-tide-2",
    markdown: v2,
    rationale: "Add the low-tide report.",
  })!;
  expect(decideSkillImprovement(file, scope, draft.id, "reject")).toEqual({ rejected: true });
  expect((readSkill(file, scope, skill) as { version: number }).version).toBe(1);
  expect(decideSkillImprovement(file, scope, draft.id, "approve")).toBeUndefined();

  // Stale: drafted against v1, but the skill moved to v2 first.
  const stale = proposeSkillImprovement(file, scope, {
    skillId: skill,
    proposingRun: "run-tide-3",
    markdown: v2,
    rationale: "Add the low-tide report.",
  })!;
  expect(
    updateSkill(
      file,
      scope,
      skill,
      parseSkill(
        [
          "---",
          "name: tide-reader",
          "description: Reads tide tables.",
          "---",
          "Read the tide table carefully.",
        ].join("\n"),
      ),
      "editor",
    ),
  ).toBe(2);
  expect(() => decideSkillImprovement(file, scope, stale.id, "approve")).toThrow(InvalidSkill);
  expect((readSkill(file, scope, skill) as { version: number }).version).toBe(2);
});

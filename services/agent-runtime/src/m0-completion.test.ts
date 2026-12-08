import { beforeEach, describe, expect, it } from "vitest";
import { TaskPlanManager } from "./taskPlan.js";
import { TaskCompleteTool } from "./tools/taskComplete.js";
const context = { tenantId: "a", userId: "u", agentRunId: "run", workspaceDir: "/tmp/fixture" };
const input = { summary: "Done", verified: true, verificationEvidence: "check" };
beforeEach(() => TaskPlanManager.resetInstance());
function prepare() {
  const manager = TaskPlanManager.getInstance();
  const plan = manager.createPlan({
    workspaceId: "a",
    scope: context,
    goal: "Verify fixture",
    steps: [{ id: "step", title: "Test", acceptanceCriteria: ["Tests pass"] }],
  });
  manager.recordExecution(
    context,
    "check",
    "test_runner",
    { action: "run" },
    {
      toolCallId: "check",
      name: "test_runner",
      success: true,
      output: "pass",
      metadata: { exitCode: 0, passed: 2, failed: 0, skipped: 0 },
    },
    "TIER_2_EXEC",
  );
  manager.markStepCompleted(plan.planId, "step", "check");
  return { manager, plan };
}
describe("M0 completion evidence", () => {
  it("rejects summary-only completion without a plan", async () =>
    expect((await new TaskCompleteTool().execute({ summary: "done" }, context)).success).toBe(
      false,
    ));
  it("rejects forged verification text", async () => {
    // A plan and a completed step exist, but NO verified execution was
    // recorded by the runtime: confident prose is not evidence.
    const manager = TaskPlanManager.getInstance();
    const plan = manager.createPlan({
      workspaceId: "a",
      scope: context,
      goal: "Verify fixture",
      steps: [{ id: "step", title: "Test", acceptanceCriteria: ["Tests pass"] }],
    });
    manager.recordExecution(
      context,
      "work",
      "project_run_command",
      { argv: ["bash", "-lc", "echo hi"] },
      { toolCallId: "work", name: "project_run_command", success: false, output: "", error: "boom" },
      "TIER_2_EXEC",
    );
    manager.markStepCompleted(plan.planId, "step", "work");
    expect(
      (
        await new TaskCompleteTool().execute(
          { ...input, verificationEvidence: "all tests passed" },
          context,
        )
      ).success,
    ).toBe(false);
  });
  it("completes on runtime-recorded verification when the citation is prose", async () => {
    // The runtime recorded a real passing verification in this scope;
    // the server resolves it — the model's citation is advisory.
    prepare();
    expect(
      (
        await new TaskCompleteTool().execute(
          { ...input, verificationEvidence: "all tests passed" },
          context,
        )
      ).success,
    ).toBe(true);
  });
  it("rejects skipped required deliverables", async () => {
    const { manager, plan } = prepare();
    manager.updateStep(plan.planId, "step", { status: "skipped" });
    expect(manager.evaluatePlanCompletion(plan.planId).canComplete).toBe(false);
    expect((await new TaskCompleteTool().execute(input, context)).success).toBe(false);
  });
  it("rejects missing step evidence", async () => {
    // Two steps, one recorded success. The success can reconcile the
    // first step's missing citation (the runtime record is the ground
    // truth), but nothing in the record backs the second step, so
    // completion stays rejected.
    const manager = TaskPlanManager.getInstance();
    const plan = manager.createPlan({
      workspaceId: "a",
      scope: context,
      goal: "Verify fixture",
      steps: [
        { id: "one", title: "Test", acceptanceCriteria: ["Tests pass"] },
        { id: "two", title: "Ship", acceptanceCriteria: ["Shipped"] },
      ],
    });
    manager.recordExecution(
      context,
      "check",
      "test_runner",
      { action: "run" },
      {
        toolCallId: "check",
        name: "test_runner",
        success: true,
        output: "pass",
        metadata: { exitCode: 0, passed: 2, failed: 0, skipped: 0 },
      },
      "TIER_2_EXEC",
    );
    manager.markStepCompleted(plan.planId, "one", "check");
    manager.markStepCompleted(plan.planId, "two", "never-ran");
    expect((await new TaskCompleteTool().execute(input, context)).success).toBe(false);
  });
  it.each([{ tenantId: "other" }, { userId: "other" }, { agentRunId: "other" }])(
    "isolates proof from another scope %j",
    async (scope) => {
      prepare();
      expect((await new TaskCompleteTool().execute(input, { ...context, ...scope })).success).toBe(
        false,
      );
    },
  );
  it("invalidates verification after a write", async () => {
    const { manager } = prepare();
    manager.recordExecution(
      context,
      "write",
      "write_file",
      {},
      { toolCallId: "write", name: "write_file", success: true, output: "written" },
      "TIER_1_WRITE",
    );
    expect((await new TaskCompleteTool().execute(input, context)).success).toBe(false);
  });
  it("invalidates prior proof after a failed verification", async () => {
    const { manager } = prepare();
    manager.recordExecution(
      context,
      "failed",
      "test_runner",
      { action: "run" },
      { toolCallId: "failed", name: "test_runner", success: false, output: "failed" },
      "TIER_2_EXEC",
    );
    expect((await new TaskCompleteTool().execute(input, context)).success).toBe(false);
  });
  it("accepts current executed proof only for its owner", async () => {
    const { plan } = prepare();
    expect(plan.status).toBe("in_progress");
    expect((await new TaskCompleteTool().execute(input, context)).success).toBe(true);
    expect(plan.status).toBe("completed");
  });
  it("never treats arbitrary shell text as a verification", () => {
    const { manager } = prepare();
    manager.recordExecution(
      context,
      "echo",
      "execute_shell",
      { command: "echo PASS" },
      { toolCallId: "echo", name: "execute_shell", success: true, output: "PASS" },
      "TIER_2_EXEC",
    );
    expect(manager.hasCurrentVerification(context, "echo")).toBe(false);
  });
});

describe("M0 completion integrity across runs (staging fabrication, 2026-12-08)", () => {
  const conv = { tenantId: "a", userId: "u", workspaceDir: "/tmp/fixture", conversationId: "conv-1" };
  const run1 = { ...conv, agentRunId: "run-1" };
  const run2 = { ...conv, agentRunId: "run-2" };
  const testResult = {
    toolCallId: "check", name: "test_runner", success: true, output: "pass",
    metadata: { exitCode: 0, passed: 2, failed: 0, skipped: 0 },
  } as const;

  it("a completed plan never resurfaces as active for the next request", async () => {
    const manager = TaskPlanManager.getInstance();
    const plan = manager.createPlan({
      workspaceId: "conv-1", scope: run1, goal: "First task",
      steps: [{ id: "step", title: "Test", acceptanceCriteria: ["Tests pass"] }],
    });
    manager.recordExecution(run1, "check", "test_runner", { action: "run" }, { ...testResult }, "TIER_2_EXEC");
    manager.markStepCompleted(plan.planId, "step", "check");
    expect((await new TaskCompleteTool().execute({ ...input }, run1)).success).toBe(true);
    // The next request in the same conversation finds NO active plan.
    expect(manager.getScopedActivePlan(run2)).toBeUndefined();
    expect((await new TaskCompleteTool().execute({ ...input }, run2)).success).toBe(false);
  });

  it("verification from an earlier run does not verify the current run", () => {
    const manager = TaskPlanManager.getInstance();
    manager.recordExecution(run1, "check", "test_runner", { action: "run" }, { ...testResult }, "TIER_2_EXEC");
    expect(manager.hasCurrentVerification(run1, "check")).toBe(true);
    expect(manager.hasCurrentVerification(run2, "check")).toBe(false);
    expect(manager.latestVerifiedEvidence(run2)).toBeUndefined();
  });

  it("runtime-verified deliverables verify in their own run only", () => {
    const manager = TaskPlanManager.getInstance();
    // A successful publish is the server-side deliverable check passing.
    manager.recordExecution(run1, "pub1", "project_publish", {},
      { toolCallId: "pub1", name: "project_publish", success: true, output: "ok", metadata: {} }, "TIER_2_EXEC");
    expect(manager.hasCurrentVerification(run1, "pub1")).toBe(true);
    expect(manager.hasCurrentVerification(run2, "pub1")).toBe(false);
    // A generated project video verifies only when it actually installed.
    manager.recordExecution(run1, "vid1", "project_generate_video", { prompt: "waves" },
      { toolCallId: "vid1", name: "project_generate_video", success: true, output: "ok",
        metadata: { verification: { verified: true } } }, "TIER_2_EXEC");
    expect(manager.hasCurrentVerification(run1, "vid1")).toBe(true);
    // A Video Studio submission alone (no installed asset) never verifies.
    manager.recordExecution(run1, "vid0", "project_generate_video", { prompt: "waves" },
      { toolCallId: "vid0", name: "project_generate_video", success: true, output: "ok",
        metadata: { submitted: true } }, "TIER_2_EXEC");
    expect(manager.hasCurrentVerification(run1, "vid0")).toBe(false);
    manager.recordExecution(run1, "vid2", "project_generate_video", { prompt: "waves" },
      { toolCallId: "vid2", name: "project_generate_video", success: false, output: "", metadata: {} }, "TIER_2_EXEC");
    expect(manager.hasCurrentVerification(run1, "vid2")).toBe(false);
    // Chat video verifies only on the finalize pipeline's own verdict.
    manager.recordExecution(run1, "mv1", "media_video_generate", { prompt: "waves" },
      { toolCallId: "mv1", name: "media_video_generate", success: true, output: "ok",
        metadata: { verification: { verified: true } } }, "TIER_2_EXEC");
    expect(manager.hasCurrentVerification(run1, "mv1")).toBe(true);
    manager.recordExecution(run1, "mv2", "media_video_generate", { prompt: "waves" },
      { toolCallId: "mv2", name: "media_video_generate", success: true, output: "ok",
        metadata: { verification: { verified: false } } }, "TIER_2_EXEC");
    expect(manager.hasCurrentVerification(run1, "mv2")).toBe(false);
  });

  it("plain worker commands are not verification; check commands are", () => {
    const manager = TaskPlanManager.getInstance();
    manager.recordExecution(run1, "ls1", "project_run_command", { argv: ["bash", "-lc", "ls -R conttest"] },
      { toolCallId: "ls1", name: "project_run_command", success: true, output: "ok", metadata: { exitCode: 0 } }, "TIER_2_EXEC");
    expect(manager.hasCurrentVerification(run1, "ls1")).toBe(false);
    manager.recordExecution(run1, "t1", "project_run_command", { argv: ["bash", "-lc", "npm test"] },
      { toolCallId: "t1", name: "project_run_command", success: true, output: "ok", metadata: { exitCode: 0 } }, "TIER_2_EXEC");
    expect(manager.hasCurrentVerification(run1, "t1")).toBe(true);
  });
});

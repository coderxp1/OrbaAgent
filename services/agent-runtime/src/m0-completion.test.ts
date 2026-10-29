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
    prepare();
    expect(
      (
        await new TaskCompleteTool().execute(
          { ...input, verificationEvidence: "all tests passed" },
          context,
        )
      ).success,
    ).toBe(false);
  });
  it("rejects skipped required deliverables", async () => {
    const { manager, plan } = prepare();
    manager.updateStep(plan.planId, "step", { status: "skipped" });
    expect(manager.evaluatePlanCompletion(plan.planId).canComplete).toBe(false);
    expect((await new TaskCompleteTool().execute(input, context)).success).toBe(false);
  });
  it("rejects missing step evidence", async () => {
    const { plan } = prepare();
    plan.steps[0].resultEvidence = undefined;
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

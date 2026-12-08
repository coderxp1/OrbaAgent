import type { ToolDefinition, ToolExecutionResult, ToolMetadata } from "@orbaagent/shared";
import { TaskPlanManager } from "../taskPlan.js";
import type { ITool, ToolExecutionContext } from "./base.js";

export class TaskCompleteTool implements ITool {
  public readonly definition: ToolDefinition = {
    name: "task_complete",
    description:
      "Call this tool when you have fully completed the requested task or objective. Provide a conclusive summary of the completed work, verified test results, and final findings. If an active task plan exists, all steps must be completed and verified before calling this tool.",
    parameters: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "Clear, comprehensive summary of the work executed and results achieved.",
        },
        verified: {
          type: "boolean",
          description:
            "Whether all tests, builds, or checks passed successfully. Must be true for verified completion.",
        },
        verificationEvidence: {
          type: "string",
          description:
            "Tool call ID of a successful test_runner, code_quality or verified image result in this run, after the last change.",
        },
      },
      required: ["summary", "verified", "verificationEvidence"],
    },
  };

  public readonly metadata: ToolMetadata = {
    name: "task_complete",
    description: "Mark agent objective as finished with verified summary and evidence",
    category: "system",
    provider: "native",
    riskTier: "TIER_0_READ",
    keywords: ["complete", "finish", "done", "objective", "task", "verify"],
    parameters: this.definition.parameters,
    version: "1.1.0",
    isCore: true,
  };

  async execute(
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const startTime = Date.now();
    const toolCallId = (args._toolCallId as string) || `tc_complete_${Date.now()}`;
    const summary = typeof args.summary === "string" ? args.summary.trim() : "";
    const evidenceId =
      typeof args.verificationEvidence === "string" ? args.verificationEvidence.trim() : "";
    const manager = TaskPlanManager.getInstance();
    const plan = manager.getScopedActivePlan(context);
    // The server resolves verification evidence from its own records:
    // models cannot reliably read protocol call IDs out of results,
    // and twice on staging (2026-12-07) real, fully verified work
    // could not complete because the citation was prose or stale.
    // The cited ID is honored when it resolves; otherwise the latest
    // verified, still-current execution in this run scope is used.
    // Nothing here trusts the model's word: completion still requires
    // a scoped plan, every step evidenced, and a real verified
    // execution recorded by the runtime itself.
    const resolvedEvidence =
      evidenceId && plan && manager.hasCurrentVerification(context, evidenceId)
        ? evidenceId
        : (manager.latestVerifiedEvidence(context) ?? evidenceId);
    const verified =
      summary.length > 0 &&
      args.verified === true &&
      Boolean(plan) &&
      manager.completeVerifiedPlan(plan!.planId, context, resolvedEvidence);
    if (!verified) {
      // Name the exact blockers so a retry is surgical instead of the
      // model guessing (and burning its step budget) — staging,
      // 2026-12-07.
      const blockers: string[] = [];
      if (!summary) blockers.push("a non-empty summary is required");
      if (args.verified !== true) blockers.push("verified must be true");
      if (!plan) blockers.push("no active plan exists for this run");
      else {
        const evaluation = manager.evaluatePlanCompletion(plan.planId);
        if (evaluation.pendingSteps.length > 0)
          blockers.push(
            `steps not yet marked complete: ${evaluation.pendingSteps.map((step) => step.title).join("; ")} (mark each with task_step, citing its execution — the latest successful call is accepted)`,
          );
        if (evaluation.failedSteps.length > 0)
          blockers.push(`steps marked failed: ${evaluation.failedSteps.map((step) => step.title).join("; ")}`);
        if (!manager.latestVerifiedEvidence(context))
          blockers.push("no current verified execution exists yet: run the verification (tests/check command) so it succeeds, then complete");
      }
      return {
        toolCallId,
        name: this.definition.name,
        success: false,
        output: "",
        error: `COMPLETION_NOT_VERIFIED: ${blockers.join(" | ") || "a scoped plan, all required steps with execution evidence, and a current successful verification tool call are required"}`,
        metadata: { verified: false },
        executionTimeMs: Date.now() - startTime,
      };
    }
    return {
      toolCallId,
      name: this.definition.name,
      success: true,
      output: `[TASK_COMPLETE] Verified Success: ${summary}`,
      metadata: { summary, verified: true, verificationEvidence: evidenceId, planId: plan!.planId },
      executionTimeMs: Date.now() - startTime,
    };
  }
}

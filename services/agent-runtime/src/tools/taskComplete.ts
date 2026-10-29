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
    const verified =
      summary.length > 0 &&
      args.verified === true &&
      Boolean(plan) &&
      manager.completeVerifiedPlan(plan!.planId, context, evidenceId);
    if (!verified)
      return {
        toolCallId,
        name: this.definition.name,
        success: false,
        output: "",
        error:
          "COMPLETION_NOT_VERIFIED: a scoped plan, all required steps with execution evidence, and a current successful verification tool call are required",
        metadata: { verified: false },
        executionTimeMs: Date.now() - startTime,
      };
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

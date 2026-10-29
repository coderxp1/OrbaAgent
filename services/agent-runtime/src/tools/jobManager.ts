import type { ToolDefinition, ToolExecutionResult, ToolMetadata } from "@orbaagent/shared";
import type { ITool, ToolExecutionContext } from "./base.js";
import { unavailableTool } from "./unavailable.js";

export class BackgroundJobTool implements ITool {
  public readonly definition: ToolDefinition = {
    name: "job_manager",
    description:
      "Background job interface. Execution is unavailable until the durable executor is configured.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["start", "status", "list", "pause", "resume", "cancel", "schedule"],
          description: "Job management action.",
        },
        jobId: {
          type: "string",
          description: "Target job ID for status, pause, resume, or cancel.",
        },
        name: {
          type: "string",
          description: "Name or descriptive label for the background job.",
        },
        delayMs: {
          type: "number",
          description: "Delay in milliseconds for scheduled jobs (default 1000).",
        },
        statusFilter: {
          type: "string",
          enum: ["QUEUED", "RUNNING", "WAITING", "COMPLETED", "FAILED", "CANCELLED", "PAUSED"],
          description: "Optional filter for list action.",
        },
        payload: {
          type: "object",
          description: "Task parameters or metadata to attach to the job.",
        },
      },
      required: ["action"],
    },
  };

  public readonly metadata: ToolMetadata = {
    name: "job_manager",
    description: "Background job execution (currently unavailable)",
    category: "jobs",
    provider: "native",
    riskTier: "TIER_2_EXEC",
    keywords: [
      "job",
      "background",
      "async",
      "schedule",
      "queue",
      "task",
      "persistent",
      "pause",
      "resume",
    ],
    parameters: this.definition.parameters,
    version: "1.0.0",
    isCore: false,
  };

  public async execute(
    args: Record<string, unknown>,
    _context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    return unavailableTool(
      this.definition.name,
      args,
      "EXECUTOR_UNAVAILABLE: durable background job execution is not implemented",
    );
  }
}

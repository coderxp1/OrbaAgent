import type { JobRecord, JobStatus, ToolDefinition, ToolExecutionResult, ToolMetadata } from "@orbaagent/shared";
import { JobManager } from "../jobs/manager.js";
import type { ITool, ToolExecutionContext } from "./base.js";
import { unavailableTool } from "./unavailable.js";

/**
 * Background job tool backed by the durable JobManager executor.
 *
 * Actions start/status/list/pause/resume/cancel operate on the durable job
 * journal for the caller's own tenant/user scope and report real recorded
 * state. When no durable store is configured for the process, every action
 * fails honestly with EXECUTOR_UNAVAILABLE rather than inventing state.
 * `schedule` always fails: no scheduling engine exists.
 */
export class BackgroundJobTool implements ITool {
  public readonly definition: ToolDefinition = {
    name: "job_manager",
    description:
      "Durable background jobs. 'start' enqueues a job for the in-process executor (idempotent with idempotencyKey), 'status' reports a job's recorded state, 'list' lists your jobs, 'pause'/'resume' hold and release a queued job, 'cancel' cancels a job. Jobs and their results survive restarts. 'schedule' is not available: no scheduling engine exists.",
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
        idempotencyKey: {
          type: "string",
          description:
            "Optional key for 'start': a second start with the same key returns the existing job instead of creating a duplicate.",
        },
      },
      required: ["action"],
    },
  };

  public readonly metadata: ToolMetadata = {
    name: "job_manager",
    description: "Durable background job execution and status",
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
    version: "1.1.0",
    isCore: false,
  };

  public async execute(
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const startTime = Date.now();
    const toolCallId = String(args._toolCallId || `tc_${this.definition.name}`);
    const fail = (error: string): ToolExecutionResult => ({
      toolCallId,
      name: this.definition.name,
      success: false,
      output: "",
      error,
      executionTimeMs: Date.now() - startTime,
    });
    const ok = (job: JobRecord | JobRecord[]): ToolExecutionResult => ({
      toolCallId,
      name: this.definition.name,
      success: true,
      output: JSON.stringify(job, null, 2),
      executionTimeMs: Date.now() - startTime,
      metadata: { job: Array.isArray(job) ? undefined : job },
    });

    const action = String(args.action || "");
    if (action === "schedule") {
      return unavailableTool(
        this.definition.name,
        args,
        "EXECUTOR_UNAVAILABLE: scheduling is not implemented; use 'start' for immediate background execution",
      );
    }
    if (!["start", "status", "list", "pause", "resume", "cancel"].includes(action)) {
      return fail(`Unknown job_manager action: ${action || "(missing)"}`);
    }

    const manager = JobManager.getInstance();
    if (!manager.hasJobStore()) {
      return unavailableTool(
        this.definition.name,
        args,
        "EXECUTOR_UNAVAILABLE: durable background job execution is not configured",
      );
    }
    const scope = { tenantId: context.tenantId, userId: context.userId };

    try {
      switch (action) {
        case "start": {
          const name = typeof args.name === "string" ? args.name.trim() : "";
          if (!name) return fail("A non-empty 'name' is required to start a background job.");
          const { job, created } = manager.enqueueJob({
            ...scope,
            name,
            payload:
              args.payload && typeof args.payload === "object"
                ? (args.payload as Record<string, unknown>)
                : undefined,
            idempotencyKey:
              typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined,
          });
          return {
            ...ok(job),
            metadata: { job, created },
          };
        }
        case "status": {
          const jobId = typeof args.jobId === "string" ? args.jobId : "";
          const job = jobId ? manager.getDurableJob(scope, jobId) : undefined;
          if (!job) return fail(`No background job '${jobId}' exists for this caller.`);
          return ok(job);
        }
        case "list": {
          const filter =
            typeof args.statusFilter === "string" ? (args.statusFilter as JobStatus) : undefined;
          return ok(manager.listDurableJobs(scope, filter));
        }
        case "pause":
        case "resume":
        case "cancel": {
          const jobId = typeof args.jobId === "string" ? args.jobId : "";
          if (!jobId) return fail(`A 'jobId' is required for ${action}.`);
          const job =
            action === "pause"
              ? manager.pauseDurableJob(scope, jobId)
              : action === "resume"
                ? manager.resumeDurableJob(scope, jobId)
                : manager.cancelDurableJob(scope, jobId);
          if (!job) return fail(`No background job '${jobId}' exists for this caller.`);
          return ok(job);
        }
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
    return fail(`Unhandled job_manager action: ${action}`);
  }
}

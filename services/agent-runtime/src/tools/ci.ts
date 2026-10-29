import type { ToolDefinition, ToolExecutionResult, ToolMetadata } from "@orbaagent/shared";
import { SecretManager } from "../secrets.js";
import type { ITool, ToolExecutionContext } from "./base.js";
import { unavailableTool } from "./unavailable.js";

export interface WorkflowRunInfo {
  id: number;
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "cancelled" | "timed_out" | "neutral";
  branch: string;
  commitSha: string;
  url: string;
  createdAt: string;
  updatedAt: string;
}

export class CITool implements ITool {
  public readonly definition: ToolDefinition = {
    name: "ci_action",
    description:
      "Inspect and manage CI/CD pipelines and GitHub Actions workflows (status, logs, rerun, cancel, artifacts). Integrates with connected GitHub repositories.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "logs", "rerun", "cancel", "artifacts"],
          description: "CI action to perform.",
        },
        repo: {
          type: "string",
          description: "Target repository in 'owner/repo' format (e.g. 'octocat/Hello-World').",
        },
        runId: {
          type: "number",
          description: "GitHub Actions workflow run ID.",
        },
        branch: {
          type: "string",
          description: "Filter runs by Git branch name.",
        },
        stepName: {
          type: "string",
          description: "Optional step or job name to isolate logs for.",
        },
      },
      required: ["action"],
    },
  };

  public readonly metadata: ToolMetadata = {
    name: "ci_action",
    description: "Monitor, inspect, and trigger CI/CD pipelines with log analysis",
    category: "ci",
    provider: "native",
    riskTier: "TIER_0_READ",
    keywords: [
      "ci",
      "cd",
      "github_actions",
      "pipeline",
      "build",
      "workflow",
      "run",
      "status",
      "logs",
      "rerun",
      "test",
    ],
    parameters: this.definition.parameters,
    version: "1.0.0",
    isCore: false,
  };

  public async execute(
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const fail = (message: string) => unavailableTool(this.definition.name, args, message);
    const action = String(args.action || "");
    if (action !== "status" && action !== "logs")
      return fail("UNSUPPORTED_ACTION: CI writes/artifact discovery are not implemented");
    const repo = typeof args.repo === "string" ? args.repo : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repo))
      return fail("INVALID_REPOSITORY");
    const token = context.githubToken;
    if (!token) return fail("CONNECTION_REQUIRED: request-scoped GitHub credential required");
    const runId = args.runId;
    if (
      action === "logs" &&
      (typeof runId !== "number" || !Number.isSafeInteger(runId) || runId <= 0)
    )
      return fail("INVALID_RUN_ID");
    const branch = typeof args.branch === "string" ? args.branch : "main";
    const endpoint =
      action === "status"
        ? `https://api.github.com/repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100`
        : `https://api.github.com/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`;
    const secrets = SecretManager.getInstance();
    secrets.registerSecret(token, "GITHUB_TOKEN");
    try {
      const response = await fetch(endpoint, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) return fail(`GITHUB_HTTP_ERROR: ${response.status}`);
      const body = await response.json();
      const rows = action === "status" ? body.workflow_runs : body.jobs;
      if (!Array.isArray(rows)) return fail("INVALID_PROVIDER_RESPONSE");
      return {
        toolCallId: String(args._toolCallId || "tc_ci_action"),
        name: this.definition.name,
        success: true,
        output: secrets.redact(JSON.stringify(body)),
        metadata: {
          source: "github",
          pageSize: 100,
          mayHaveMore: rows.length === 100,
          representation:
            action === "logs" ? "job-and-step-statuses-not-raw-logs" : "workflow-runs",
        },
      };
    } catch {
      return fail("GITHUB_REQUEST_FAILED: request failed or timed out");
    }
  }
}

import { randomUUID } from "node:crypto";
import { verifyRunToken, type RunTokenScope } from "./auth/run-token";
import { executeDelegation } from "./delegation";
import { authorizeBridgeTool } from "./permissions";
import { projectPatchTool, projectWorkerTool } from "./project-worker-tool";

/**
 * The Langdock execution bridge (paul, 2026-12-08): Orba's MCP
 * endpoint exposes the workspace execution engine to authenticated
 * external agents — principally the Langdock agents behind Orba
 * Light / Pro / Max — so they can plan, execute, inspect, correct
 * and complete real assignments inside Orba instead of merely
 * talking about them.
 *
 * Isolation and audit: every call runs under the MCP token owner's
 * identity; the worker gate additionally requires that identity to
 * be the deployment's configured execution owner, commands run as
 * root only inside the isolated execution VM, every dispatch is
 * journaled in the worker state database, and each call is logged
 * with owner, tool and conversation. Workspaces are keyed by the
 * Orba conversation id, so an agent working through this bridge
 * shares the exact project the user sees in Chat.
 */

const CONVERSATION_PATTERN = /^session_[0-9]{13}$/;
const OUTPUT_CAP = 24_000;

export interface McpScope {
  tenantId: string;
  userId: string;
  /**
   * True when the caller authenticated with the platform
   * connection key (the Langdock workspace connection). Platform
   * calls carry no user identity of their own: every execution
   * call must present a run_token, and execution runs as the
   * token's user in the token's conversation.
   */
  platform?: boolean;
}

const RUN_TOKEN_PROPERTY = {
  run_token: {
    type: "string",
    description:
      "Required on the platform connection: the run token given in the assignment. It authorizes this call for one user and one conversation. Direct user-key connections omit it.",
  },
} as const;

const EXECUTION_TOOLS = [
  {
    name: "project_run_command",
    description:
      "Run a command (argument vector, no shell) in the Orba project workspace for a conversation, as root inside Orba's isolated execution VM. The VM has internet access: git, node, pnpm, python3 and apt are available; builds and tests may run for up to eight minutes. The workspace persists across calls for the same conversation_id. Use this to create and edit files (heredocs via sh -c are allowed as argv), run builds and tests, and operate git. Always pass the conversation_id given in your assignment.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "The Orba conversation id, format session_<13 digits>." },
        ...RUN_TOKEN_PROPERTY,
        argv: {
          type: "array", minItems: 1, maxItems: 64,
          items: { type: "string", maxLength: 4096 },
          description: "Command and arguments, e.g. [\"git\",\"status\"] or [\"sh\",\"-c\",\"npm test\"].",
        },
      },
      required: ["conversation_id", "argv"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "project_patch_file",
    description:
      "Edit an existing file in the Orba project workspace with validated exact-match replacements. Each replacement's find text must occur exactly once in the live file; the patch applies completely or not at all and is verified by content hash. Prefer this over shell text manipulation for editing source files.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string" },
        ...RUN_TOKEN_PROPERTY,
        path: { type: "string", maxLength: 512, description: "Path relative to the workspace root." },
        replacements: {
          type: "array", minItems: 1, maxItems: 50,
          items: {
            type: "object",
            properties: { find: { type: "string" }, replace: { type: "string" } },
            required: ["find", "replace"],
            additionalProperties: false,
          },
        },
      },
      required: ["conversation_id", "path", "replacements"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "delegate_task",
    description:
      "Delegate a self-contained subtask to a sibling Orba profile, which executes it in THIS SAME workspace and conversation and reports back: profile \"image\" (Orba Image) for original photography and illustration, \"video\" (Orba Video) for rendered video (subject to workspace authorization), \"light\" / \"pro\" / \"max\" for a second specialist's engineering, research, writing or analysis. The delegated agent's generated assets are saved into this workspace and their paths are returned with its summary. Use it when the specialist's craft is the point of the subtask; do routine work yourself. Delegation is recorded, bounded, and cannot recurse.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "The Orba conversation id, format session_<13 digits>." },
        ...RUN_TOKEN_PROPERTY,
        profile: {
          type: "string",
          enum: ["light", "pro", "max", "image", "video"],
          description: "The Orba profile to delegate to.",
        },
        task: {
          type: "string", maxLength: 8000,
          description: "A complete, self-contained brief for the specialist: what to produce, requirements, and where the result belongs. The specialist sees this brief and the shared workspace, not your conversation.",
        },
      },
      required: ["conversation_id", "profile", "task"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "project_list_files",
    description: "List files in the Orba project workspace for a conversation (ls -la of a relative directory, default the workspace root).",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string" },
        ...RUN_TOKEN_PROPERTY,
        path: { type: "string", maxLength: 512, description: "Relative directory path; omit for the workspace root." },
      },
      required: ["conversation_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "project_read_file",
    description: "Read a text file from the Orba project workspace for a conversation. Output is truncated at 24000 characters.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string" },
        ...RUN_TOKEN_PROPERTY,
        path: { type: "string", maxLength: 512, description: "Path relative to the workspace root." },
      },
      required: ["conversation_id", "path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
] as const;

export type McpExecutionToolName = (typeof EXECUTION_TOOLS)[number]["name"];

export function isMcpExecutionTool(name: unknown): name is McpExecutionToolName {
  return typeof name === "string" && EXECUTION_TOOLS.some((tool) => tool.name === name);
}

function executionAvailable(scope: McpScope): boolean {
  const probe = projectWorkerTool(
    { tenantId: scope.tenantId, userId: scope.userId, authenticated: true },
    "mcp_probe",
    "session_0000000000000",
    new AbortController().signal,
  );
  return probe !== undefined;
}

export function mcpExecutionTools(scope: McpScope): readonly object[] {
  // The platform connection always sees the tools; authorization
  // is enforced per call by the run token, not by visibility.
  if (scope.platform) return EXECUTION_TOOLS;
  return executionAvailable(scope) ? EXECUTION_TOOLS : [];
}

function textResult(text: string, isError = false) {
  return {
    content: [{ type: "text", text: text.slice(0, OUTPUT_CAP * 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function safeRelativePath(path: unknown): string | null {
  if (typeof path !== "string" || !path || path.length > 512) return null;
  if (path.startsWith("/") || path.includes("\0")) return null;
  if (path.split("/").some((segment) => segment === "..")) return null;
  return path;
}

interface WorkerRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  success: boolean;
  error?: string;
}

async function runWorker(
  scope: McpScope,
  conversationId: string,
  argv: string[],
): Promise<WorkerRun> {
  const runId = `mcp_${randomUUID()}`;
  const signal = AbortSignal.timeout(560_000);
  const identity = { tenantId: scope.tenantId, userId: scope.userId, authenticated: true };
  const tool = projectWorkerTool(identity, runId, conversationId, signal);
  if (!tool) return { exitCode: null, stdout: "", stderr: "", success: false, error: "Execution is not available for this account." };
  const result = await tool.execute(
    { argv, _toolCallId: randomUUID() },
    { ...identity, agentRunId: runId, workspaceDir: "/unused" },
  );
  let parsed: { code?: number | null; stdout?: { text?: string }; stderr?: { text?: string } } = {};
  try { parsed = JSON.parse(result.output || "{}"); } catch { /* keep raw error path */ }
  return {
    exitCode: typeof parsed.code === "number" ? parsed.code : null,
    stdout: (parsed.stdout?.text ?? "").slice(0, OUTPUT_CAP),
    stderr: (parsed.stderr?.text ?? "").slice(0, OUTPUT_CAP),
    success: result.success,
    error: result.success ? undefined : result.error ?? "Command failed.",
  };
}

export async function callMcpExecutionTool(
  scope: McpScope,
  name: McpExecutionToolName,
  args: Record<string, unknown>,
): Promise<object> {
  const conversationId = args.conversation_id;
  if (typeof conversationId !== "string" || !CONVERSATION_PATTERN.test(conversationId))
    return textResult("Invalid conversation_id: expected the Orba conversation id in the form session_<13 digits>, exactly as given in the assignment.", true);
  // Platform connections execute as the run token's user, in the
  // token's conversation — never as the connection itself.
  let verifiedToken: (RunTokenScope & { expiresAt: number }) | null = null;
  if (scope.platform) {
    const verified = verifyRunToken(args.run_token);
    if (!verified)
      return textResult("A valid run_token is required on the platform connection: pass the run_token given in the assignment, exactly as provided.", true);
    if (verified.conversationId !== conversationId)
      return textResult("The run_token is bound to a different conversation than conversation_id.", true);
    verifiedToken = verified;
    scope = { tenantId: verified.tenantId, userId: verified.userId };
  }
  // Delegation (paul, 2026-12-09): platform-connection only, and
  // a delegated run's token can never authorize another delegation
  // — depth is exactly one, enforced here rather than by wording.
  if (name === "delegate_task") {
    if (!verifiedToken)
      return textResult("delegate_task is available on the platform connection with a run_token.", true);
    if (verifiedToken.delegated)
      return textResult("Delegated runs cannot delegate further. Complete the task with your own tools and report back.", true);
    const outcome = await executeDelegation({
      tenantId: scope.tenantId,
      userId: scope.userId,
      conversationId,
      parentRunId: verifiedToken.runId,
      callerProfile: verifiedToken.profile ?? "unknown",
      profile: args.profile,
      task: args.task,
    });
    console.info(`[MCP] tool=delegate_task owner=${scope.userId} conversation=${conversationId} target=${String(args.profile)} status=${outcome.status}`);
    return textResult(JSON.stringify(outcome, null, 1), outcome.status === "failed");
  }
  try {
    if (name === "project_run_command") {
      const argv = args.argv;
      if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== "string"))
        return textResult("Invalid argv: a non-empty array of strings is required.", true);
      // Permission enforcement (paul, 2026-12-08): destructive
      // commands ask the user in the conversation before anything
      // runs; the user's stored policy decides the rest.
      const authorization = await authorizeBridgeTool({
        tenantId: scope.tenantId,
        userId: scope.userId,
        conversationId,
        tool: name,
        summary: (argv as string[]).join(" "),
      });
      if (authorization.decision === "deny")
        return textResult(`Permission denied: this command was not run. Reason: ${authorization.reason} Do not retry it or work around the refusal; tell the user what was blocked and continue with the rest of the assignment if you can.`, true);
      if (authorization.decision === "pending")
        return textResult("This command needs the user's permission first. A permission card is now showing in the user's conversation; the command has NOT run. Do not retry it in this run — tell the user the card is waiting for their decision, and continue with any work that does not need this command. The card expires when this run ends: a decision only counts while this run is still going, so never promise the user you will run the command after they approve it once this run is over. If the user allows it in time, the same command will go through on a later attempt.", true);
      const run = await runWorker(scope, conversationId, argv as string[]);
      console.info(`[MCP] tool=project_run_command owner=${scope.userId} conversation=${conversationId} exit=${run.exitCode} ok=${run.success}`);
      return textResult(JSON.stringify(run, null, 1), !run.success);
    }
    if (name === "project_patch_file") {
      const path = safeRelativePath(args.path);
      const replacements = args.replacements;
      if (!path) return textResult("Invalid path: a relative workspace path is required.", true);
      if (!Array.isArray(replacements) || !replacements.length ||
          replacements.some((r) => !r || typeof r !== "object" || typeof (r as { find?: unknown }).find !== "string" || typeof (r as { replace?: unknown }).replace !== "string"))
        return textResult("Invalid replacements: a non-empty array of {find, replace} string pairs is required.", true);
      // Same permission enforcement as commands; the default
      // policy allows workspace edits, a tightened policy asks.
      const authorization = await authorizeBridgeTool({
        tenantId: scope.tenantId,
        userId: scope.userId,
        conversationId,
        tool: name,
        summary: `Edit ${path} (${replacements.length} replacement${replacements.length === 1 ? "" : "s"})`,
      });
      if (authorization.decision === "deny")
        return textResult(`Permission denied: this edit was not applied. Reason: ${authorization.reason} Do not retry it or work around the refusal; tell the user what was blocked and continue with the rest of the assignment if you can.`, true);
      if (authorization.decision === "pending")
        return textResult("This edit needs the user's permission first. A permission card is now showing in the user's conversation; the edit has NOT been applied. Do not retry it in this run — tell the user the card is waiting for their decision, and continue with any work that does not need this edit. The card expires when this run ends: a decision only counts while this run is still going, so never promise the user you will apply the edit after they approve it once this run is over.", true);
      const runId = `mcp_${randomUUID()}`;
      const signal = AbortSignal.timeout(560_000);
      const identity = { tenantId: scope.tenantId, userId: scope.userId, authenticated: true };
      const tool = projectPatchTool(identity, runId, conversationId, signal);
      if (!tool) return textResult("Execution is not available for this account.", true);
      const result = await tool.execute(
        { path, replacements, _toolCallId: randomUUID() },
        { ...identity, agentRunId: runId, workspaceDir: "/unused" },
      );
      console.info(`[MCP] tool=project_patch_file owner=${scope.userId} conversation=${conversationId} path=${path} ok=${result.success}`);
      return textResult(result.success ? result.output || "Patch applied." : result.error ?? "Patch failed.", !result.success);
    }
    if (name === "project_list_files") {
      const path = args.path === undefined ? "." : safeRelativePath(args.path);
      if (!path) return textResult("Invalid path: a relative workspace path is required.", true);
      const run = await runWorker(scope, conversationId, ["ls", "-la", "--", path]);
      console.info(`[MCP] tool=project_list_files owner=${scope.userId} conversation=${conversationId} path=${path} ok=${run.success}`);
      return textResult(run.success ? run.stdout : run.error ?? run.stderr, !run.success);
    }
    // project_read_file
    const path = safeRelativePath(args.path);
    if (!path) return textResult("Invalid path: a relative workspace path is required.", true);
    const run = await runWorker(scope, conversationId, ["cat", "--", path]);
    console.info(`[MCP] tool=project_read_file owner=${scope.userId} conversation=${conversationId} path=${path} ok=${run.success}`);
    return textResult(run.success ? run.stdout : run.error ?? run.stderr, !run.success);
  } catch {
    console.warn(`[MCP] tool=${name} owner=${scope.userId} conversation=${conversationId} outcome=unavailable`);
    return textResult("The execution outcome is unavailable. Inspect the workspace state before retrying.", true);
  }
}

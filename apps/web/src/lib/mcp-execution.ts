import { createHash, randomUUID } from "node:crypto";
import { type RunTokenScope, verifyRunToken } from "./auth/run-token";
import { getRegisteredRunSignal } from "./chat-runs";
import { executeDelegation } from "./delegation";
import { authorizeBridgeTool } from "./permissions";
import {
  type PermissionRequestRecord,
  getToolCallOutcome,
  permissionRequestPayload,
  recordToolCallOutcome,
} from "./permissions-store";
import {
  WRITE_FILE_MAX_BYTES,
  projectPatchTool,
  projectWorkerTool,
  projectWriteTool,
} from "./project-worker-tool";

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
      "Run a command (argument vector, no shell) in the Orba project workspace for a conversation, as root inside Orba's isolated execution VM. The VM has internet access: git, node, pnpm, python3 and apt are available; builds and tests may run for up to eight minutes. The workspace persists across calls for the same conversation_id. Each argv entry is limited to 4096 characters: use this tool to run builds and tests and operate git, but NEVER to write or assemble file content through heredocs or append chunks — create or replace a whole file with project_write_file and edit part of a file with project_patch_file. Always pass the conversation_id given in your assignment.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "The Orba conversation id, format session_<13 digits>.",
        },
        ...RUN_TOKEN_PROPERTY,
        argv: {
          type: "array",
          minItems: 1,
          maxItems: 64,
          items: { type: "string", maxLength: 4096 },
          description: 'Command and arguments, e.g. ["git","status"] or ["sh","-c","npm test"].',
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
      "Edit an existing file in the Orba project workspace with validated exact-match replacements. Each replacement's find text must occur exactly once in the live file; the patch applies completely or not at all and is verified by content hash. Prefer this over shell text manipulation for editing source files. To create a file or replace its whole content, use project_write_file instead.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string" },
        ...RUN_TOKEN_PROPERTY,
        path: {
          type: "string",
          maxLength: 512,
          description: "Path relative to the workspace root.",
        },
        replacements: {
          type: "array",
          minItems: 1,
          maxItems: 50,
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
    name: "project_write_file",
    description:
      "Create a file in the Orba project workspace, or replace a file's whole content, in ONE operation: pass the complete file content and it is written byte-exact and verified by content hash. This is the way to write whole files — project_run_command arguments are capped at 4096 characters each, so never assemble a file from shell heredoc appends or echo chunks (that is how files end up truncated or carrying leftover build markers). Content limit is 160 KiB per file. To change part of an existing file, use project_patch_file instead.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string" },
        ...RUN_TOKEN_PROPERTY,
        path: {
          type: "string",
          maxLength: 512,
          description: "Path relative to the workspace root.",
        },
        content: {
          type: "string",
          maxLength: WRITE_FILE_MAX_BYTES,
          description: "The complete file content, written byte-exact.",
        },
      },
      required: ["conversation_id", "path", "content"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "delegate_task",
    description:
      'Delegate a self-contained subtask to a sibling Orba profile, which executes it in THIS SAME workspace and conversation and reports back: profile "image" (Orba Image) for original photography and illustration, "video" (Orba Video) for rendered video (subject to workspace authorization), "light" / "pro" / "max" for a second specialist\'s engineering, research, writing or analysis. The delegated agent\'s generated assets are saved into this workspace and their paths are returned with its summary. Use it when the specialist\'s craft is the point of the subtask; do routine work yourself. Delegation is recorded, bounded, and cannot recurse.',
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "The Orba conversation id, format session_<13 digits>.",
        },
        ...RUN_TOKEN_PROPERTY,
        profile: {
          type: "string",
          enum: ["light", "pro", "max", "image", "video"],
          description: "The Orba profile to delegate to.",
        },
        task: {
          type: "string",
          maxLength: 8000,
          description:
            "A complete, self-contained brief for the specialist: what to produce, requirements, and where the result belongs. The specialist sees this brief and the shared workspace, not your conversation.",
        },
      },
      required: ["conversation_id", "profile", "task"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "project_list_files",
    description:
      "List files in the Orba project workspace for a conversation (ls -la of a relative directory, default the workspace root).",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string" },
        ...RUN_TOKEN_PROPERTY,
        path: {
          type: "string",
          maxLength: 512,
          description: "Relative directory path; omit for the workspace root.",
        },
      },
      required: ["conversation_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "project_read_file",
    description:
      "Read a text file from the Orba project workspace for a conversation. Output is truncated at 24000 characters.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string" },
        ...RUN_TOKEN_PROPERTY,
        path: {
          type: "string",
          maxLength: 512,
          description: "Path relative to the workspace root.",
        },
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
  toolCallId?: string,
): Promise<WorkerRun> {
  const runId = `mcp_${randomUUID()}`;
  const signal = AbortSignal.timeout(560_000);
  const identity = { tenantId: scope.tenantId, userId: scope.userId, authenticated: true };
  const tool = projectWorkerTool(identity, runId, conversationId, signal);
  if (!tool)
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      success: false,
      error: "Execution is not available for this account.",
    };
  const result = await tool.execute(
    { argv, _toolCallId: toolCallId ?? randomUUID() },
    { ...identity, agentRunId: runId, workspaceDir: "/unused" },
  );
  let parsed: { code?: number | null; stdout?: { text?: string }; stderr?: { text?: string } } = {};
  try {
    parsed = JSON.parse(result.output || "{}");
  } catch {
    /* keep raw error path */
  }
  return {
    exitCode: typeof parsed.code === "number" ? parsed.code : null,
    stdout: (parsed.stdout?.text ?? "").slice(0, OUTPUT_CAP),
    stderr: (parsed.stderr?.text ?? "").slice(0, OUTPUT_CAP),
    success: result.success,
    error: result.success ? undefined : (result.error ?? "Command failed."),
  };
}

/**
 * The canonical execution identity of one bridge call (cycle
 * 147, item 19): a SHA-256 over the tool name and the call's
 * canonical arguments — for a command, the exact argv array;
 * for a patch, the path and every replacement's find AND
 * replace text; for a write, the path and the full content.
 * This digest, never the human-readable summary, is the
 * authoritative identity the recorded-outcome replay keys on:
 * the summary of a patch named only its path and replacement
 * COUNT, so two different edits to one file shared an identity
 * and the second could be answered with the first's recorded
 * success without executing (battery attempt 20 build 3).
 * Canonicalization is by construction — the digest input is a
 * fixed-shape JSON array built here, so argument objects with
 * extra caller-supplied fields hash by their operative fields
 * only, and no key-order or whitespace normalization can merge
 * two different operations into one identity.
 */
export function toolExecutionIdentityHash(
  tool: string,
  operation:
    | { kind: "command"; argv: readonly string[] }
    | {
        kind: "patch";
        path: string;
        replacements: ReadonlyArray<{ find: string; replace: string }>;
      }
    | { kind: "write"; path: string; content: string },
): string {
  const canonical =
    operation.kind === "command"
      ? JSON.stringify(["command", ...operation.argv])
      : operation.kind === "patch"
        ? JSON.stringify([
            "patch",
            operation.path,
            operation.replacements.map((replacement) => [replacement.find, replacement.replace]),
          ])
        : JSON.stringify(["write", operation.path, operation.content]);
  return createHash("sha256").update(`${tool}\n${canonical}`, "utf8").digest("hex");
}

/**
 * Internal call context (cycle 126). `toolCallId` is the caller's
 * own identity for this call (the MCP request id, threaded by the
 * route): when present, an executed call's outcome is recorded
 * under it and a retry with the same id and the same operation
 * returns the recorded outcome instead of executing twice (R5).
 * Callers that provide no stable id get today's behaviour —
 * stated plainly: their retries cannot be deduplicated.
 * `authorizedRequestId` is set ONLY by the permission resumption
 * dispatcher (lib/permission-resumption), for the one stored
 * operation the user approved on that request; it skips
 * authorization because the decision IS the authorization, and
 * the dispatcher's claim is what guarantees it happens once.
 */
export interface McpCallInternal {
  toolCallId?: string;
  authorizedRequestId?: string;
}

/**
 * Cycle 152 (DIAG-TOOL-ATTACHMENT): caller attribution for
 * bridge dispatches. Two caller classes exist:
 *
 * - "agent": a call that arrived through the platform MCP
 *   connection WITH a verified run token — an external agent
 *   (the Langdock specialists) executing under the token's
 *   user, conversation and run.
 * - "platform": everything else — Orba's own in-process calls
 *   into this dispatch, above all the chat route's generated-
 *   image ingest, which calls callMcpExecutionTool with the
 *   raw identity scope and no token, plus the permission
 *   resumption dispatcher's approved-operation executions and
 *   direct user-key connections.
 *
 * Until this cycle the two classes produced identical [MCP]
 * log lines, so a session whose agent never touched the bridge
 * still looked bridge-active whenever the platform ingested
 * images into its workspace (cycle 151 qualification,
 * run_d14efe46: 8 [MCP] project_run_command lines, all of them
 * the platform's own ingest). The class is therefore recorded
 * on every dispatch log line, and agent-class dispatches are
 * counted per run (keyed by the run token's run id) so the
 * delivery pipeline can read how many bridge calls a run's
 * AGENT actually made — platform calls never increment it.
 */
export type McpCallerClass = "agent" | "platform";

/** Bound on the per-run count registry: one small integer per
 * run id, evicted oldest-first beyond this many live runs so a
 * long-lived process cannot grow it without limit. Counts are
 * read by the delivery pipeline of the same run; an evicted
 * count can only belong to a run long finished. */
const AGENT_BRIDGE_CALL_RUN_LIMIT = 4096;
const agentBridgeCallsByRun = new Map<string, number>();

export function recordAgentBridgeCall(runId: string): void {
  if (
    !agentBridgeCallsByRun.has(runId) &&
    agentBridgeCallsByRun.size >= AGENT_BRIDGE_CALL_RUN_LIMIT
  ) {
    const oldest = agentBridgeCallsByRun.keys().next().value;
    if (oldest !== undefined) agentBridgeCallsByRun.delete(oldest);
  }
  agentBridgeCallsByRun.set(runId, (agentBridgeCallsByRun.get(runId) ?? 0) + 1);
}

/** The number of AGENT-attributed bridge calls recorded for a
 * run (cycle 152): platform-internal dispatches — image
 * ingest, permission resumptions — never count toward it. */
export function agentBridgeCallCount(runId: string): number {
  return agentBridgeCallsByRun.get(runId) ?? 0;
}

export function clearAgentBridgeCallCount(runId: string): void {
  agentBridgeCallsByRun.delete(runId);
}

export async function callMcpExecutionTool(
  scope: McpScope,
  name: McpExecutionToolName,
  args: Record<string, unknown>,
  internal?: McpCallInternal,
): Promise<object> {
  const conversationId = args.conversation_id;
  if (typeof conversationId !== "string" || !CONVERSATION_PATTERN.test(conversationId))
    return textResult(
      "Invalid conversation_id: expected the Orba conversation id in the form session_<13 digits>, exactly as given in the assignment.",
      true,
    );
  // Platform connections execute as the run token's user, in the
  // token's conversation — never as the connection itself.
  let verifiedToken: (RunTokenScope & { expiresAt: number }) | null = null;
  if (scope.platform) {
    const verified = verifyRunToken(args.run_token);
    if (!verified)
      return textResult(
        "A valid run_token is required on the platform connection: pass the run_token given in the assignment, exactly as provided.",
        true,
      );
    if (verified.conversationId !== conversationId)
      return textResult(
        "The run_token is bound to a different conversation than conversation_id.",
        true,
      );
    verifiedToken = verified;
    scope = { tenantId: verified.tenantId, userId: verified.userId };
  }
  // Cycle 152: caller attribution (see McpCallerClass above).
  // A verified run token is the only agent signature: the call
  // arrived through the platform connection on behalf of the
  // token's run. Every other dispatch into this function is
  // Orba's own platform machinery or a direct connection. The
  // per-run agent count is incremented here — once the token
  // has verified and bound the call to its conversation — so
  // it counts every tool the agent dispatches (any outcome:
  // executed, replayed, permission-gated), and platform calls
  // can never add to it.
  const callerClass: McpCallerClass = verifiedToken ? "agent" : "platform";
  if (verifiedToken) recordAgentBridgeCall(verifiedToken.runId);
  // Delegation (paul, 2026-12-09): platform-connection only, and
  // a delegated run's token can never authorize another delegation
  // — depth is exactly one, enforced here rather than by wording.
  if (name === "delegate_task") {
    if (!verifiedToken)
      return textResult(
        "delegate_task is available on the platform connection with a run_token.",
        true,
      );
    if (verifiedToken.delegated)
      return textResult(
        "Delegated runs cannot delegate further. Complete the task with your own tools and report back.",
        true,
      );
    const outcome = await executeDelegation({
      tenantId: scope.tenantId,
      userId: scope.userId,
      conversationId,
      parentRunId: verifiedToken.runId,
      callerProfile: verifiedToken.profile ?? "unknown",
      profile: args.profile,
      task: args.task,
      // Workstream 02: thread the parent run's live abort signal
      // (the run registry this same process owns) so stopping the
      // parent run aborts the delegated execution too.
      signal: getRegisteredRunSignal(verifiedToken.runId),
    });
    console.info(
      `[MCP] tool=delegate_task caller=${callerClass} owner=${scope.userId} conversation=${conversationId} target=${String(args.profile)} status=${outcome.status}`,
    );
    return textResult(JSON.stringify(outcome, null, 1), outcome.status === "failed");
  }
  const identity = { tenantId: scope.tenantId, userId: scope.userId };
  // R5: a retried call carrying the caller's tool-call identity
  // replays the recorded outcome of the first execution instead
  // of running the operation a second time. Cycle 147 (item
  // 19): the replay answers only when the call's FULL identity
  // matches the recorded one — the authenticated workspace scope
  // (tenant, user, and this conversation: the workspace key),
  // the caller's invocation id, the tool, and the canonical
  // argument digest from toolExecutionIdentityHash, content
  // included. A distinct call that recycles the invocation id
  // (the bridge's JSON-RPC ids are connection-scoped and repeat)
  // or merely resembles the recorded operation misses on the
  // digest and executes on its own; a call with no invocation
  // id at all is never replayed and never recorded. When the
  // identity cannot be proven identical, the call executes —
  // the honest outcome — rather than receiving a success it
  // did not earn.
  const replayRecordedOutcome = (tool: string, identityHash: string): object | null => {
    if (!internal?.toolCallId) return null;
    const recorded = getToolCallOutcome(
      identity,
      conversationId,
      tool,
      internal.toolCallId,
      identityHash,
    );
    if (!recorded) return null;
    try {
      return JSON.parse(recorded.outcomeJson) as object;
    } catch {
      return null;
    }
  };
  const recordOutcome = (tool: string, identityHash: string, outcome: object): void => {
    if (!internal?.toolCallId) return;
    recordToolCallOutcome(
      identity,
      conversationId,
      tool,
      internal.toolCallId,
      identityHash,
      JSON.stringify(outcome),
    );
  };
  try {
    if (name === "project_run_command") {
      const argv = args.argv;
      if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== "string"))
        return textResult("Invalid argv: a non-empty array of strings is required.", true);
      const summary = (argv as string[]).join(" ");
      const identityHash = toolExecutionIdentityHash(name, {
        kind: "command",
        argv: argv as string[],
      });
      const replayed = replayRecordedOutcome(name, identityHash);
      if (replayed) {
        console.info(
          `[MCP] tool=project_run_command caller=${callerClass} owner=${scope.userId} conversation=${conversationId} replayed recorded outcome for toolCallId=${internal?.toolCallId}`,
        );
        return replayed;
      }
      // Permission enforcement (paul, 2026-12-08): destructive
      // commands ask the user in the conversation before anything
      // runs; the user's stored policy decides the rest. The
      // resumption dispatcher's call skips this — the user's
      // recorded decision on the request is its authorization.
      if (!internal?.authorizedRequestId) {
        const authorization = await authorizeBridgeTool({
          tenantId: scope.tenantId,
          userId: scope.userId,
          conversationId,
          tool: name,
          summary,
          payload: { kind: "command", argv: argv as string[] },
          runId: verifiedToken?.runId,
        });
        if (authorization.decision === "deny")
          return textResult(
            `Permission denied: this command was not run. Reason: ${authorization.reason} Do not retry it or work around the refusal; tell the user what was blocked and continue with the rest of the assignment if you can.`,
            true,
          );
        if (authorization.decision === "pending")
          return textResult(
            "This command needs the user's permission first. A permission card is now showing in the user's conversation; the command has NOT run. Do not retry it in this run — tell the user the card is waiting for their decision, and continue with any work that does not need this command. The card stays valid for 24 hours, even after this run ends: if the user allows it, Orba will run the command once and post the result in the conversation. If they deny it or let it expire, it will not run.",
            true,
          );
      }
      const run = await runWorker(scope, conversationId, argv as string[], internal?.toolCallId);
      console.info(
        `[MCP] tool=project_run_command caller=${callerClass} owner=${scope.userId} conversation=${conversationId} exit=${run.exitCode} ok=${run.success}`,
      );
      const outcome = textResult(JSON.stringify(run, null, 1), !run.success);
      recordOutcome(name, identityHash, outcome);
      return outcome;
    }
    if (name === "project_patch_file") {
      const path = safeRelativePath(args.path);
      const replacements = args.replacements;
      if (!path) return textResult("Invalid path: a relative workspace path is required.", true);
      if (
        !Array.isArray(replacements) ||
        !replacements.length ||
        replacements.some(
          (r) =>
            !r ||
            typeof r !== "object" ||
            typeof (r as { find?: unknown }).find !== "string" ||
            typeof (r as { replace?: unknown }).replace !== "string",
        )
      )
        return textResult(
          "Invalid replacements: a non-empty array of {find, replace} string pairs is required.",
          true,
        );
      const summary = `Edit ${path} (${replacements.length} replacement${replacements.length === 1 ? "" : "s"})`;
      // Cycle 147 (item 19): the summary above is display text
      // for the permission card only — two different edits to
      // one file share it exactly. The replay identity is the
      // canonical digest, which covers every replacement's
      // find and replace text.
      const identityHash = toolExecutionIdentityHash(name, {
        kind: "patch",
        path,
        replacements: replacements as Array<{ find: string; replace: string }>,
      });
      const replayed = replayRecordedOutcome(name, identityHash);
      if (replayed) {
        console.info(
          `[MCP] tool=project_patch_file caller=${callerClass} owner=${scope.userId} conversation=${conversationId} replayed recorded outcome for toolCallId=${internal?.toolCallId}`,
        );
        return replayed;
      }
      // Same permission enforcement as commands; the default
      // policy allows workspace edits, a tightened policy asks.
      // The resumption dispatcher skips this for the reason given
      // in the command branch.
      if (!internal?.authorizedRequestId) {
        const authorization = await authorizeBridgeTool({
          tenantId: scope.tenantId,
          userId: scope.userId,
          conversationId,
          tool: name,
          summary,
          payload: {
            kind: "patch",
            path,
            replacements: replacements as Array<{ find: string; replace: string }>,
          },
          runId: verifiedToken?.runId,
        });
        if (authorization.decision === "deny")
          return textResult(
            `Permission denied: this edit was not applied. Reason: ${authorization.reason} Do not retry it or work around the refusal; tell the user what was blocked and continue with the rest of the assignment if you can.`,
            true,
          );
        if (authorization.decision === "pending")
          return textResult(
            "This edit needs the user's permission first. A permission card is now showing in the user's conversation; the edit has NOT been applied. Do not retry it in this run — tell the user the card is waiting for their decision, and continue with any work that does not need this edit. The card stays valid for 24 hours, even after this run ends: if the user allows it, Orba will apply the edit once and post the result in the conversation. If they deny it or let it expire, it will not be applied.",
            true,
          );
      }
      const runId = `mcp_${randomUUID()}`;
      const signal = AbortSignal.timeout(560_000);
      const workerIdentity = {
        tenantId: scope.tenantId,
        userId: scope.userId,
        authenticated: true,
      };
      const tool = projectPatchTool(workerIdentity, runId, conversationId, signal);
      if (!tool) return textResult("Execution is not available for this account.", true);
      const result = await tool.execute(
        { path, replacements, _toolCallId: internal?.toolCallId ?? randomUUID() },
        { ...workerIdentity, agentRunId: runId, workspaceDir: "/unused" },
      );
      console.info(
        `[MCP] tool=project_patch_file caller=${callerClass} owner=${scope.userId} conversation=${conversationId} path=${path} ok=${result.success}`,
      );
      const outcome = textResult(
        result.success ? result.output || "Patch applied." : (result.error ?? "Patch failed."),
        !result.success,
      );
      recordOutcome(name, identityHash, outcome);
      return outcome;
    }
    if (name === "project_write_file") {
      const path = safeRelativePath(args.path);
      const content = args.content;
      if (!path) return textResult("Invalid path: a relative workspace path is required.", true);
      if (typeof content !== "string")
        return textResult(
          "Invalid content: the complete file content as a string is required.",
          true,
        );
      if (Buffer.byteLength(content, "utf8") > WRITE_FILE_MAX_BYTES)
        return textResult(
          `Invalid content: a single write is limited to ${WRITE_FILE_MAX_BYTES} bytes; split the file or write it in parts with project_patch_file edits after creating it.`,
          true,
        );
      // The summary carries a short content hash: the permission
      // join keys on the summary, and two different writes to
      // the same path must never share one. The recorded-outcome
      // replay does NOT key on the summary (cycle 147, item 19):
      // it keys on the canonical execution identity below, whose
      // digest covers the full content rather than an 8-character
      // prefix of its hash.
      const contentHash = createHash("sha256").update(content, "utf8").digest("hex");
      const summary = `Write ${path} (${Buffer.byteLength(content, "utf8")} bytes, sha256 ${contentHash.slice(0, 8)})`;
      const identityHash = toolExecutionIdentityHash(name, { kind: "write", path, content });
      const replayed = replayRecordedOutcome(name, identityHash);
      if (replayed) {
        console.info(
          `[MCP] tool=project_write_file caller=${callerClass} owner=${scope.userId} conversation=${conversationId} replayed recorded outcome for toolCallId=${internal?.toolCallId}`,
        );
        return replayed;
      }
      // Same permission enforcement as edits; the default policy
      // allows workspace writes, a tightened policy asks. The
      // resumption dispatcher skips this for the reason given in
      // the command branch.
      if (!internal?.authorizedRequestId) {
        const authorization = await authorizeBridgeTool({
          tenantId: scope.tenantId,
          userId: scope.userId,
          conversationId,
          tool: name,
          summary,
          payload: { kind: "write", path, content },
          runId: verifiedToken?.runId,
        });
        if (authorization.decision === "deny")
          return textResult(
            `Permission denied: this file was not written. Reason: ${authorization.reason} Do not retry it or work around the refusal; tell the user what was blocked and continue with the rest of the assignment if you can.`,
            true,
          );
        if (authorization.decision === "pending")
          return textResult(
            "This file write needs the user's permission first. A permission card is now showing in the user's conversation; the file has NOT been written. Do not retry it in this run — tell the user the card is waiting for their decision, and continue with any work that does not need this file. The card stays valid for 24 hours, even after this run ends: if the user allows it, Orba will write the file once and post the result in the conversation. If they deny it or let it expire, it will not be written.",
            true,
          );
      }
      const runId = `mcp_${randomUUID()}`;
      const signal = AbortSignal.timeout(560_000);
      const workerIdentity = {
        tenantId: scope.tenantId,
        userId: scope.userId,
        authenticated: true,
      };
      const tool = projectWriteTool(workerIdentity, runId, conversationId, signal);
      if (!tool) return textResult("Execution is not available for this account.", true);
      const result = await tool.execute(
        { path, content, _toolCallId: internal?.toolCallId ?? randomUUID() },
        { ...workerIdentity, agentRunId: runId, workspaceDir: "/unused" },
      );
      console.info(
        `[MCP] tool=project_write_file caller=${callerClass} owner=${scope.userId} conversation=${conversationId} path=${path} ok=${result.success}`,
      );
      const outcome = textResult(
        result.success ? result.output || "File written." : (result.error ?? "Write failed."),
        !result.success,
      );
      recordOutcome(name, identityHash, outcome);
      return outcome;
    }
    if (name === "project_list_files") {
      const path = args.path === undefined ? "." : safeRelativePath(args.path);
      if (!path) return textResult("Invalid path: a relative workspace path is required.", true);
      const run = await runWorker(scope, conversationId, ["ls", "-la", "--", path]);
      console.info(
        `[MCP] tool=project_list_files caller=${callerClass} owner=${scope.userId} conversation=${conversationId} path=${path} ok=${run.success}`,
      );
      return textResult(run.success ? run.stdout : (run.error ?? run.stderr), !run.success);
    }
    // project_read_file
    const path = safeRelativePath(args.path);
    if (!path) return textResult("Invalid path: a relative workspace path is required.", true);
    const run = await runWorker(scope, conversationId, ["cat", "--", path]);
    console.info(
      `[MCP] tool=project_read_file caller=${callerClass} owner=${scope.userId} conversation=${conversationId} path=${path} ok=${run.success}`,
    );
    return textResult(run.success ? run.stdout : (run.error ?? run.stderr), !run.success);
  } catch {
    console.warn(
      `[MCP] tool=${name} caller=${callerClass} owner=${scope.userId} conversation=${conversationId} outcome=unavailable`,
    );
    return textResult(
      "This single tool call failed and its outcome could not be confirmed. Your workspace tools remain attached and available: one failed call does not remove them. Inspect the workspace state with the tools, then continue the assignment — retry the call or use another workspace tool.",
      true,
    );
  }
}

/**
 * Executes the stored payload of an approved permission request
 * (cycle 126, R4) — the resumption dispatcher's execution path.
 * The call goes through callMcpExecutionTool with the request id
 * as both the authorization reference and the tool-call identity,
 * so the operation runs through the normal bridge path (worker
 * gate, journaling, output shaping) exactly once: the
 * dispatcher's claim is the exactly-once arbiter, and the
 * recorded outcome under the request id makes any later replay
 * return this result instead of re-executing. Returns a concise
 * human outcome for the conversation note and the card; throws
 * only when the outcome itself is unknowable, which the
 * dispatcher records as "unknown" rather than retrying.
 */
export async function executePermissionPayload(input: {
  scope: McpScope;
  record: PermissionRequestRecord;
}): Promise<{ ok: boolean; text: string }> {
  const { record } = input;
  const payload = permissionRequestPayload(record);
  if (!payload) throw new Error("The stored operation could not be read.");
  const args: Record<string, unknown> =
    payload.kind === "command"
      ? { conversation_id: record.conversationId, argv: payload.argv }
      : payload.kind === "write"
        ? { conversation_id: record.conversationId, path: payload.path, content: payload.content }
        : {
            conversation_id: record.conversationId,
            path: payload.path,
            replacements: payload.replacements,
          };
  const result = (await callMcpExecutionTool(
    input.scope,
    record.tool as McpExecutionToolName,
    args,
    { authorizedRequestId: record.id, toolCallId: record.id },
  )) as { content?: Array<{ text?: string }>; isError?: boolean };
  const text = result.content?.[0]?.text ?? "";
  if (payload.kind === "command") {
    let parsed: { exitCode?: number | null } = {};
    try {
      parsed = JSON.parse(text) as { exitCode?: number | null };
    } catch {
      /* fall through */
    }
    return {
      ok: !result.isError,
      text: result.isError
        ? `The command you approved ran and failed (exit ${parsed.exitCode ?? "unknown"}).`
        : `The command you approved has run (exit ${parsed.exitCode ?? 0}).`,
    };
  }
  if (payload.kind === "write") {
    return {
      ok: !result.isError,
      text: result.isError
        ? "The file write you approved could not be completed."
        : "The file you approved has been written.",
    };
  }
  return {
    ok: !result.isError,
    text: result.isError
      ? "The edit you approved could not be applied."
      : "The edit you approved has been applied.",
  };
}

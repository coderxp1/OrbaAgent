import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ITool } from "@orbaagent/agent-runtime";
import type { CallerIdentity, ToolDefinition } from "@orbaagent/shared";
import {
  projectCommandEndpoint,
  projectCommandRequest,
  projectResultSignatureHeader,
  verifyProjectResult,
} from "@orbaagent/shared/project-worker-protocol";

export function projectWorkerTool(
  identity: Pick<CallerIdentity, "tenantId" | "userId" | "authenticated">,
  agentRunId: string,
  conversationId: unknown,
  signal: AbortSignal,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ITool | undefined {
  if (
    env.ORBA_PROJECT_WORKER_ENABLED !== "true" ||
    !identity.authenticated ||
    identity.userId !== env.ORBA_PROJECT_WORKER_USER ||
    identity.tenantId !== env.ORBA_PROJECT_WORKER_TENANT ||
    !env.ORBA_PROJECT_WORKER_KEY_FILE ||
    !env.ORBA_PROJECT_WORKER_ORIGIN
  )
    return;
  if (typeof conversationId !== "string" || !/^session_[0-9]{13}$/.test(conversationId))
    return;
  const { tenantId, userId } = identity;
  // Conversation IDs are client-local. Authenticated identity always namespaces project access.
  const projectId = createHash("sha256")
    .update(JSON.stringify([tenantId, userId, conversationId]))
    .digest("hex");
  const keyFile = env.ORBA_PROJECT_WORKER_KEY_FILE;
  const origin = URL.parse(env.ORBA_PROJECT_WORKER_ORIGIN);
  if (
    !origin ||
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    return;

  const name = "project_run_command";
  const definition: ToolDefinition = {
    name,
    description:
      "Run an argument vector in the private project workspace for this task. Use for development commands and tests. The sandbox has no network access.",
    parameters: {
      type: "object",
      properties: {
        argv: {
          type: "array",
          minItems: 1,
          maxItems: 64,
          items: { type: "string", maxLength: 4096 },
        },
      },
      required: ["argv"],
      additionalProperties: false,
    },
  };
  return {
    definition,
    metadata: {
      name,
      description: definition.description,
      parameters: definition.parameters,
      category: "process",
      provider: "native",
      riskTier: "TIER_2_EXEC",
      keywords: ["command", "project", "test", "build", "workspace"],
    },
    async execute(args, context) {
      const base = { name, toolCallId: String(args._toolCallId ?? ""), output: "" };
      if (
        context.userId !== userId ||
        context.tenantId !== tenantId ||
        context.agentRunId !== agentRunId
      )
        return { ...base, success: false, error: "Project task authorization mismatch." };
      if (
        !Array.isArray(args.argv) ||
        !args.argv.length ||
        args.argv.length > 64 ||
        args.argv.some((arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > 4096)
      )
        return { ...base, success: false, error: "Invalid command arguments." };
      try {
        signal.throwIfAborted();
        const key = await readFile(keyFile);
        const requestId = randomUUID();
        const command = projectCommandRequest(key, {
          tenantId,
          taskId: projectId,
          requestId,
          expiresAt: Date.now() + 20_000,
          argv: args.argv,
        });
        if (Buffer.byteLength(command.body) > 32 * 1024)
          return {
            ...base,
            success: false,
            error: "Project command arguments exceed request limit.",
          };
        const response = await fetch(new URL(projectCommandEndpoint, origin), {
          ...command,
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
        });
        if (!response.ok) {
          await response.body?.cancel();
          return { ...base, success: false, error: "Project worker rejected the command." };
        }
        const body = await response.text();
        if (!verifyProjectResult(key, body, response.headers.get(projectResultSignatureHeader)))
          return { ...base, success: false, error: "Project worker result could not be authenticated." };
        const { requestId: received, result } = JSON.parse(body);
        if (
          received !== requestId ||
          !result ||
          (result.code !== null && !Number.isInteger(result.code)) ||
          typeof result.stdout?.text !== "string" ||
          typeof result.stderr?.text !== "string"
        )
          return { ...base, success: false, error: "Invalid project worker result." };
        const success =
          result.code === 0 && result.signal === null && result.interrupted === undefined;
        return {
          ...base,
          success,
          output: JSON.stringify(result),
          ...(success ? {} : { error: "Project command did not complete successfully." }),
        };
      } catch {
        return {
          ...base,
          success: false,
          error: "Project command outcome unavailable. Check workspace state before retrying.",
        };
      }
    },
  };
}

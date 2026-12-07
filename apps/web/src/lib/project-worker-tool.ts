import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ITool } from "@orbaagent/agent-runtime";
import type { CallerIdentity, ToolDefinition } from "@orbaagent/shared";
import {
  executableAvailability,
  projectCommandEndpoint,
  projectCommandRequest,
  projectResultSignatureHeader,
  unavailableExecutableMessage,
  verifyProjectResult,
} from "@orbaagent/shared/project-worker-protocol";

import { startProjectDispatch } from "./project-worker-state";
import { dispatchProjectOverSsh } from "./project-worker-ssh";
import { getWorkerCapabilities } from "./project-worker-capabilities";

export function projectWorkerTool(
  identity: Pick<CallerIdentity, "tenantId" | "userId" | "authenticated">,
  agentRunId: string,
  conversationId: unknown,
  signal: AbortSignal,
  env: Readonly<Record<string, string | undefined>> = process.env,
  capabilitySummary?: string,
): ITool | undefined {
  if (
    env.ORBA_PROJECT_WORKER_ENABLED !== "true" ||
    !identity.authenticated ||
    identity.userId !== env.ORBA_PROJECT_WORKER_USER ||
    identity.tenantId !== env.ORBA_PROJECT_WORKER_TENANT ||
    !env.ORBA_PROJECT_WORKER_KEY_FILE ||
    !env.ORBA_PROJECT_WORKER_STATE_DB ||
    (!env.ORBA_PROJECT_WORKER_ORIGIN && !env.ORBA_PROJECT_WORKER_SSH_CONFIG_FILE)
  )
    return;
  if (typeof conversationId !== "string" || !/^session_[0-9]{13}$/.test(conversationId))
    return;
  const { tenantId, userId } = identity;
  const stateDb = env.ORBA_PROJECT_WORKER_STATE_DB;
  const keyFile = env.ORBA_PROJECT_WORKER_KEY_FILE;
  const sshConfig = env.ORBA_PROJECT_WORKER_SSH_CONFIG_FILE;
  const origin = URL.parse(env.ORBA_PROJECT_WORKER_ORIGIN ?? "");
  if (
    !sshConfig && (!origin ||
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash)
  )
    return;

  // Execution profile: the default sandbox profile is the offline
  // pilot (short leases, no network). The vm-direct profile is the
  // staging engineering environment: commands run as root inside an
  // isolated disposable VM with internet access, so dependencies and
  // system packages can be installed and builds can run to completion.
  const vmDirect = env.ORBA_PROJECT_WORKER_PROFILE === "vm-direct";
  const leaseMs = vmDirect ? 540_000 : 20_000;
  const deadlineMs = vmDirect ? 540_000 : 42_000;

  const name = "project_run_command";
  const definition: ToolDefinition = {
    name,
    description:
      (vmDirect
        ? "Run an argument vector in the private project workspace for this task, as root inside the isolated execution VM. Use for development commands, dependency and system package installation, builds and tests. The VM has internet access (git clone, npm/pnpm install and apt-get all work). For GitHub, this deployment is authorized for the repository phartmann80/orba-acceptance-test: clone and push it over SSH (git@github.com:phartmann80/orba-acceptance-test.git) — authentication is preconfigured in the execution environment, and no credential appears in the workspace. Public repositories can also be cloned over HTTPS. Commands may run for up to eight minutes. "
        : "Run an argument vector in the private project workspace for this task. Use for development commands and tests. The sandbox has no network access. ") +
      "Only executables actually installed on the worker can run: a command whose executable is not in the worker's reported inventory is rejected before it runs, with the available executables listed." +
      (capabilitySummary ? " " + capabilitySummary : ""),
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
      // Capability gate: the worker's measured inventory decides what may
      // run. If the inventory cannot be obtained the command is not run at
      // all — failing visibly beats guessing a binary and surfacing a bare
      // not-found error from inside the guest.
      let capabilities;
      try {
        capabilities = await getWorkerCapabilities(env, tenantId, signal);
      } catch {
        return {
          ...base, success: false,
          error: "Project worker capabilities could not be determined, so the command was not run. Retry when the worker is reachable.",
        };
      }
      const executable = (args.argv as string[])[0];
      if (executableAvailability(capabilities.executables, executable) === "unavailable")
        return {
          ...base, success: false,
          error: unavailableExecutableMessage(capabilities.executables, executable),
        };
      let dispatch: ReturnType<typeof startProjectDispatch> | undefined;
      try {
        signal.throwIfAborted();
        const key = await readFile(keyFile);
        const requestId = randomUUID();
        dispatch = startProjectDispatch(stateDb, {
          tenant: tenantId, owner: userId, conversation: conversationId, run: agentRunId, request: requestId,
        });
        dispatch.running();
        // vm-direct only: the deployment's GitHub token (when a token
        // file is configured) rides inside the signed request envelope
        // and is exposed to the command as ORBA_GIT_TOKEN; the worker
        // turns it into git authentication via an askpass helper and
        // never writes it to disk.
        let requestEnv: Record<string, string> | undefined;
        if (vmDirect) {
          requestEnv = { CI: "true" };
          const tokenFile = env.ORBA_PROJECT_WORKER_GIT_TOKEN_FILE;
          if (tokenFile) {
            const token = (await readFile(tokenFile, "utf8")).trim();
            if (token) requestEnv.ORBA_GIT_TOKEN = token;
          }
        }
        const command = projectCommandRequest(key, {
          tenantId,
          taskId: dispatch.project,
          requestId,
          expiresAt: Date.now() + leaseMs,
          argv: args.argv,
          ...(requestEnv ? { env: requestEnv } : {}),
        });
        if (Buffer.byteLength(command.body) > 32 * 1024) throw new Error("Worker request exceeds limit");
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
        const response = sshConfig
          ? await dispatchProjectOverSsh(sshConfig, command, deadline, "command", deadlineMs)
          : await fetch(new URL(projectCommandEndpoint, origin!), {
              ...command,
              redirect: "error",
              signal: deadline,
            });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("Project worker rejected the command");
        }
        const body = await response.text();
        if (!verifyProjectResult(key, body, response.headers.get(projectResultSignatureHeader)))
          throw new Error("Project worker result could not be authenticated");
        const { requestId: received, result } = JSON.parse(body);
        if (
          received !== requestId ||
          !result ||
          (result.code !== null && !Number.isInteger(result.code)) ||
          typeof result.stdout?.text !== "string" ||
          typeof result.stderr?.text !== "string"
        )
          throw new Error("Invalid project worker result");
        const success =
          result.code === 0 && result.signal === null && result.interrupted === undefined;
        dispatch.finish(success ? "completed" : result.interrupted === "cancelled" ? "cancelled" : "failed", result.code);
        return {
          ...base,
          success,
          output: JSON.stringify(result),
          metadata: { dispatchId: requestId },
          ...(success ? {} : { error: "Project command did not complete successfully." }),
        };
      } catch {
        try { dispatch?.finish("interrupted"); } catch { /* Leave unresolved work for reconciliation. */ }
        return {
          ...base,
          success: false,
          error: "Project command outcome unavailable. Check workspace state before retrying.",
        };
      }
    },
  };
}

import { toolDigest } from "@orbaagent/agent-runtime";
import { isMcpExecutionTool, mcpExecutionTools } from "../mcp-execution";
import { getWebHubRuntime } from "../mcp-hub/runtime";
import { defaultPolicyMode, destructiveCommandLabel } from "../permissions";
import { getToolPolicy } from "../permissions-store";
import type { MethodCandidate, MethodSource, RouteRequest } from "./method-source";

/**
 * Rung 2 — the platform execution bridge and the MCP hub
 * (design §1.3).
 *
 * Bridge half: the five execution tools (`mcp-execution.ts`) as
 * they stand for THIS identity — the tool list itself is
 * owner-gated there, and the candidate's status mirrors the
 * standing permission policy (the router selects, it does not
 * authorize: a destructive command under an ask policy
 * enumerates as `requires_approval`, and the execution-time gate
 * in `authorizeBridgeTool` still decides when the call runs).
 *
 * Hub half: the caller's live connections (`McpHub.list`) and
 * each discovered tool's approval state — digest still valid,
 * tool not disabled, connection enabled and granted to the web
 * chat agent. Reliability is the tool's recorded execution
 * history (hub executions), Laplace-smoothed so a tool with no
 * history ranks as the neutral default.
 */

function bridgeCandidates(req: RouteRequest): MethodCandidate[] {
  const tool = req.intent.tool;
  if (!tool || !isMcpExecutionTool(tool)) return [];
  const listed = mcpExecutionTools({
    tenantId: req.identity.tenantId,
    userId: req.identity.userId,
  });
  const base = {
    rung: 2 as const,
    provider: "mcp" as const,
    methodId: `bridge:${tool}`,
    label: tool,
    tool,
    reliability: 0.5,
  };
  const available = (listed as Array<{ name?: unknown }>).some((entry) => entry.name === tool);
  if (!available) {
    return [
      {
        ...base,
        status: "unavailable" as const,
        statusReason: "the execution bridge is not available for this account",
      },
    ];
  }
  const mode = getToolPolicy(req.identity, tool)?.mode ?? defaultPolicyMode(tool);
  if (mode === "deny") {
    return [
      {
        ...base,
        status: "unavailable" as const,
        statusReason: "blocked by the user's permission settings for this tool",
        denial: {
          scope: "operation" as const,
          filter: "standing_deny",
          reason: "blocked by the user's permission settings for this tool",
        },
      },
    ];
  }
  const needsAsk =
    mode === "ask" ||
    (mode === "ask_destructive" &&
      tool === "project_run_command" &&
      destructiveCommandLabel([req.intent.summary]) !== null);
  return [{ ...base, status: needsAsk ? ("requires_approval" as const) : ("available" as const) }];
}

async function hubCandidates(req: RouteRequest): Promise<MethodCandidate[]> {
  if (process.env.ORBA_MCP_HUB_ENABLED !== "true") return [];
  const wanted = req.intent.tool ?? req.intent.capability;
  if (!wanted) return [];
  let runtime: ReturnType<typeof getWebHubRuntime>;
  try {
    runtime = getWebHubRuntime();
  } catch {
    // The hub is unconfigured in this deployment: it contributes
    // no candidates (the bridge half above is unaffected).
    return [];
  }
  const principal = runtime.principal(req.identity.tenantId, req.identity.userId);
  const candidates: MethodCandidate[] = [];
  for (const connection of runtime.hub.list(principal)) {
    for (const tool of connection.tools) {
      if (tool.name !== wanted) continue;
      const digest = toolDigest(tool);
      const approval = connection.approvals[tool.name];
      let reliability = 0.5;
      try {
        const history = runtime.hub
          .history(principal, connection.id)
          .filter((entry) => entry.tool === tool.name);
        if (history.length) {
          const succeeded = history.filter((entry) => entry.status === "succeeded").length;
          reliability = (succeeded + 1) / (history.length + 2);
        }
      } catch {
        // History is manager-scoped; a member who may use the
        // connection but not manage it keeps the neutral signal.
      }
      const base = {
        rung: 2 as const,
        provider: "mcp" as const,
        methodId: `mcp:${connection.id}:${tool.name}`,
        label: tool.name,
        tool: tool.name,
        connectionId: connection.id,
        toolDigest: digest,
        reliability,
      };
      if (
        !connection.enabled ||
        connection.disconnected ||
        connection.disabledTools?.includes(tool.name)
      ) {
        const filter = connection.disconnected
          ? "connection_denied"
          : connection.enabled
            ? "tool_disabled"
            : "connection_disabled";
        candidates.push({
          ...base,
          status: "unavailable" as const,
          statusReason: filter,
          denial: {
            scope: "candidate" as const,
            filter,
            reason: connection.disconnected
              ? "the user disconnected this connection"
              : connection.enabled
                ? "this tool is disabled on its connection"
                : "this connection is disabled",
          },
        });
      } else if (!approval || approval.digest !== digest) {
        candidates.push({
          ...base,
          status: "requires_approval" as const,
          statusReason: "the tool has no current approval (missing or stale digest)",
        });
      } else if (approval.cost !== "non-billable") {
        candidates.push({
          ...base,
          status: "requires_approval" as const,
          statusReason: "paid execution requires approval",
        });
      } else {
        candidates.push({ ...base, status: "available" as const });
      }
    }
  }
  return candidates;
}

export class BridgeMcpMethodSource implements MethodSource {
  readonly rung = 2 as const;

  async enumerate(req: RouteRequest): Promise<MethodCandidate[]> {
    return [...bridgeCandidates(req), ...(await hubCandidates(req))];
  }
}

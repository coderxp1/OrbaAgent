import {
  connectorJobStatus,
  connectorJobsEnabled,
  enqueueExternalMcpJob,
} from "@/lib/connector-jobs";
import { ConnectorAuthorizationRequired } from "@/lib/managed-apps";
import { getWebHubRuntime } from "@/lib/mcp-hub/runtime";
import type { ITool } from "@orbaagent/agent-runtime";
import type { CallerIdentity } from "@orbaagent/shared";

export const backgroundMcpAgent = "orba-background-mcp";
export const externalMcpJobApp = "__orba_external_mcp";

type Owner = Pick<CallerIdentity, "tenantId" | "userId">;

export function externalMcpBackgroundEnabled() {
  return (
    process.env.ORBA_MCP_HUB_ENABLED === "true" && Boolean(process.env.ORBA_MCP_BACKGROUND_READS)
  );
}

export function backgroundMcpGrants(owner: Owner) {
  if (!externalMcpBackgroundEnabled()) return [];
  const policy = JSON.parse(process.env.ORBA_MCP_BACKGROUND_READS || "{}") as Record<
    string,
    string[]
  >;
  const { hub } = getWebHubRuntime();
  return hub.list(owner).flatMap((connection) => {
    const approved = policy[connection.endpoint];
    if (
      !Array.isArray(approved) ||
      !connection.enabled ||
      connection.disconnected ||
      !connection.agents.includes(backgroundMcpAgent) ||
      (connection.scope === "organization" && !connection.users.includes(owner.userId))
    )
      return [];
    return connection.tools.flatMap((tool) => {
      const grant = connection.approvals[tool.name];
      return grant?.cost === "non-billable" &&
        approved.includes(tool.name) &&
        !connection.disabledTools?.includes(tool.name)
        ? [
            {
              connectionId: connection.id,
              tool: tool.name,
              digest: grant.digest,
              endpoint: connection.endpoint,
            },
          ]
        : [];
    });
  });
}

export function backgroundMcpGrant(owner: Owner, connectionId: string, tool: string) {
  const grant = backgroundMcpGrants(owner).find(
    (item) => item.connectionId === connectionId && item.tool === tool,
  );
  if (!grant)
    throw new ConnectorAuthorizationRequired(
      "This external MCP tool is unavailable for background execution.",
    );
  return grant;
}

export function externalMcpJobTool(owner: CallerIdentity): ITool | undefined {
  if (!connectorJobsEnabled(owner) || !externalMcpBackgroundEnabled()) return;
  const definition = {
    name: "external_mcp_background_read",
    description:
      "List, queue, or check status for approved external MCP reads. Queue only when the user asks for background execution.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "queue", "status"] },
        connectionId: { type: "string" },
        tool: { type: "string" },
        parameters: { type: "object" },
        jobId: { type: "string" },
      },
      required: ["action"],
    },
  };
  return {
    definition,
    metadata: {
      ...definition,
      category: "mcp",
      provider: "native",
      riskTier: "TIER_0_READ",
      isCore: true,
      keywords: ["external MCP", "background tasks"],
    },
    async execute(args, context) {
      const base = {
        name: definition.name,
        toolCallId: String(args._toolCallId ?? definition.name),
      };
      try {
        if (context.userId !== owner.userId || context.tenantId !== owner.tenantId)
          throw new Error();
        if (args.action === "list")
          return { ...base, success: true, output: JSON.stringify(backgroundMcpGrants(owner)) };
        if (args.action === "status")
          return {
            ...base,
            success: true,
            output: JSON.stringify(await connectorJobStatus(owner, args.jobId)),
          };
        if (
          args.action !== "queue" ||
          typeof args.tool !== "string" ||
          typeof args.connectionId !== "string"
        )
          throw new Error();
        const result = await enqueueExternalMcpJob(
          owner,
          args.connectionId,
          args.tool,
          args.parameters ?? {},
        );
        return { ...base, success: true, output: JSON.stringify(result) };
      } catch {
        return {
          ...base,
          success: false,
          output: "",
          error:
            "The external MCP background read is unavailable. Check the connection, approval and job limits.",
        };
      }
    },
  };
}

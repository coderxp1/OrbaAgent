import { createHash } from "node:crypto";
import { chatApps } from "@/lib/connector-directory";
import { connectedAppTool, managedApps } from "@/lib/managed-apps";
import { getWebHubRuntime } from "@/lib/mcp-hub/runtime";
import type { CallerIdentity } from "@orbaagent/shared";

export interface ChatPlugin {
  id: string;
  name: string;
  app?: string;
}

type Principal = CallerIdentity;

export function parsePluginIds(input: unknown): string[] | undefined {
  if (input === undefined) return [];
  if (
    !Array.isArray(input) ||
    input.length > 12 ||
    input.some((id) => typeof id !== "string" || !/^(?:app|mcp):[a-zA-Z0-9_-]{1,120}$/.test(id))
  )
    return;
  return [...new Set(input)];
}

export async function chatPluginGrants(identity: Principal, agentRunId: string) {
  const managed = identity.authenticated ? managedApps() : undefined;
  const appTool = identity.authenticated ? connectedAppTool(identity) : undefined;
  const accounts = managed && appTool ? await managed.accounts(identity) : [];
  const apps = accounts.flatMap(({ id: connectionId, app }, index) => {
    if (accounts.findIndex((account) => account.app === app) !== index) return [];
    const name = chatApps[app as keyof typeof chatApps]?.name ?? app;
    return [
      {
        id: "app:" + createHash("sha256").update(connectionId).digest("hex"),
        name,
        app,
        connectionId,
      },
    ];
  });
  const external =
    identity.authenticated && process.env.ORBA_MCP_HUB_ENABLED === "true"
      ? getWebHubRuntime().hub
      : undefined;
  const binding = {
    tenantId: identity.tenantId,
    userId: identity.userId,
    agentId: "orba-web-chat",
    agentRunId,
  };
  const servers =
    external?.list(binding).flatMap((connection) => {
      if (
        !connection.enabled ||
        connection.disconnected ||
        !connection.agents.includes(binding.agentId) ||
        (connection.scope === "organization" && !connection.users.includes(binding.userId))
      )
        return [];
      const tools = external.toolsFor(binding, connection.id);
      return tools.length > 0
        ? [
            {
              id: "mcp:" + connection.id,
              name: new URL(connection.endpoint).hostname,
              tools,
            },
          ]
        : [];
    }) ?? [];
  return { apps, servers };
}

export function selectChatPluginGrants(
  grants: Awaited<ReturnType<typeof chatPluginGrants>>,
  selected: string[],
) {
  if (selected.some((id) => ![...grants.apps, ...grants.servers].some((grant) => grant.id === id)))
    return;
  const include = (id: string) => selected.length === 0 || selected.includes(id);
  return {
    apps: grants.apps.filter(({ id }) => include(id)),
    servers: grants.servers.filter(({ id }) => include(id)),
  };
}

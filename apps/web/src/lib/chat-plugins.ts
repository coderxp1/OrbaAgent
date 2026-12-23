import { createHash } from "node:crypto";
import type { MethodSource } from "@/lib/capability-methods/method-source";
import { chatApps } from "@/lib/connector-directory";
import { connectedAppTool, managedApps } from "@/lib/managed-apps";
import { getWebHubRuntime } from "@/lib/mcp-hub/runtime";
import { permissionSummaryHash } from "@/lib/permissions-store";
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
        id: `app:${createHash("sha256").update(connectionId).digest("hex")}`,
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
              id: `mcp:${connection.id}`,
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

export interface ChatPluginRouteContext {
  conversationId: string;
  runId?: string;
  /** One of the five profile ids; the router is shared by all. */
  profile: string;
  /** Method sources to enumerate; defaults to the router's live
   *  rung 1–3 adapters. Tests inject their own. */
  sources?: MethodSource[];
}

export type ChatPluginSelection = NonNullable<ReturnType<typeof selectChatPluginGrants>>;

function hubToolName(tool: unknown): string | undefined {
  const candidate = tool as { definition?: { name?: unknown }; name?: unknown } | null;
  if (candidate && typeof candidate.definition?.name === "string") return candidate.definition.name;
  if (candidate && typeof candidate.name === "string") return candidate.name;
  return undefined;
}

/**
 * Core engine F1 caller wiring (CORE-ENGINE-DESIGN.md §1.2): the
 * chat tool-selection path hands each selected grant's operation
 * to `routeOperation` before any tool is attached. This is the
 * selection-time enforcement of denied-means-denied (§1.4): an
 * operation the router ends as `denied` loses its grant here, so
 * it is never attached, never executed, and no card is issued
 * for it at selection time.
 *
 * Everything else falls through to the existing flow EXACTLY:
 * - `routed` — the grant stays;
 * - `needs_authorization` / `unavailable` (including "the router
 *   has no candidates for this operation") — the grant stays and
 *   the substrates' own execution-time gates (the hub's approval
 *   digest, `authorizeBridgeTool`, OAuth scopes) decide as
 *   before; the router selects, it does not authorize. An
 *   `unavailable` outcome additionally records a capability gap
 *   for the skills loop (step 1) when the skills registry is
 *   configured — a journal write on the skills store only; the
 *   selection itself is unchanged, and a `denied` outcome
 *   records nothing;
 * - a dropped grant surfaces through the callers' existing
 *   shapes only: an explicitly selected plugin that loses its
 *   grant fails selection validation with the same 403 the chat
 *   route already returns for a disconnected or unpermitted
 *   plugin. No new error shape reaches the client.
 *
 * The decision journal write is one awaited store insert per
 * grant — the same synchronous journaling the permission and
 * run journals already do on this path; nothing is queued or
 * retried. The plugin CATALOG route deliberately does not route:
 * listing what exists is not an operation, and routing there
 * could issue cards as a side effect of a GET.
 */
export async function routeChatPluginSelection(
  identity: Principal,
  selection: ChatPluginSelection,
  context: ChatPluginRouteContext,
): Promise<ChatPluginSelection> {
  if (!identity.authenticated) return selection;
  if (!selection.apps.length && !selection.servers.length) return selection;
  const { routeOperation } = await import("@/lib/capability-router");
  const routeIdentity = { tenantId: identity.tenantId, userId: identity.userId };
  const routeOutcome = async (
    intent: Parameters<typeof routeOperation>[0]["intent"],
  ): Promise<Awaited<ReturnType<typeof routeOperation>>> => {
    const outcome = await routeOperation(
      {
        identity: routeIdentity,
        conversationId: context.conversationId,
        runId: context.runId,
        profile: context.profile,
        intent,
      },
      { sources: context.sources },
    );
    if (outcome.outcome === "unavailable") {
      // Skills loop step 1 (SKILLS-ENGINE-DESIGN §5): an outcome
      // with every rung exhausted is a capability gap, and
      // recording it is what lets a later run author a skill for
      // the capability. The adapter itself records ONLY
      // "unavailable" (a denied outcome records nothing, so a
      // skill can never be created to circumvent a denial), and
      // the recording joins the run's existing open gap for the
      // same capability instead of piling up duplicates. Gated
      // on the skills registry being configured at all:
      // skillsDatabasePath() is undefined without worker state.
      // Recording never changes the selection outcome.
      const { skillsDatabasePath } = await import("@/lib/personal-skills");
      const skillsFile = skillsDatabasePath();
      if (skillsFile) {
        const { recordRouteOutcomeGap } = await import("@/lib/skill-creation");
        recordRouteOutcomeGap(
          skillsFile,
          { tenant: identity.tenantId, user: identity.userId },
          {
            conversationId: context.conversationId,
            runId: context.runId,
            taskRef: intent.capability ?? intent.tool ?? intent.operationClass,
          },
          intent,
          outcome,
        );
      }
    }
    return outcome;
  };

  const apps: ChatPluginSelection["apps"] = [];
  for (const grant of selection.apps) {
    const summary = `Read ${grant.name} through the connected account`;
    const outcome = await routeOutcome({
      tool: "read_connected_app",
      capability: `connector:${grant.app}`,
      operationClass: "read",
      summary,
      summaryHash: permissionSummaryHash("read_connected_app", summary),
      costClass: "non-billable",
      location: "any",
    });
    if (outcome.outcome !== "denied") apps.push(grant);
  }

  const servers: ChatPluginSelection["servers"] = [];
  for (const server of selection.servers) {
    const tools: typeof server.tools = [];
    for (const tool of server.tools) {
      const name = hubToolName(tool);
      if (!name) {
        // A tool the router cannot name is an operation it has
        // no candidates for: fall through exactly as before.
        tools.push(tool);
        continue;
      }
      const summary = `Use ${name} from ${server.name}`;
      const outcome = await routeOutcome({
        tool: name,
        operationClass: "execute",
        summary,
        summaryHash: permissionSummaryHash(name, summary),
        costClass: "non-billable",
        location: "any",
      });
      if (outcome.outcome !== "denied") tools.push(tool);
    }
    if (tools.length) servers.push({ ...server, tools });
  }
  return { apps, servers };
}

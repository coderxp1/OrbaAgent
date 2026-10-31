import { hubBody, noStore, strings, text, withHub } from "@/lib/mcp-hub/handlers";
import { HubError, toolDigest } from "@orbaagent/agent-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  return withHub(request, async (runtime, p) => {
    const url = new URL(request.url);
    if (url.searchParams.get("action") === "history") {
      const id = text(url.searchParams.get("connectionId"));
      return Response.json(
        { executions: runtime.hub.history(p, id), audit: runtime.hub.auditLog(p, id) },
        { headers: noStore },
      );
    }
    return Response.json(
      {
        connections: runtime.hub
          .list(p)
          .map((c) => ({ ...c, tools: c.tools.map((t) => ({ ...t, digest: toolDigest(t) })) })),
        administrator: !!p.administrator,
        oauthConfigs: runtime.oauthConfigIds,
      },
      { headers: noStore },
    );
  });
}
export async function POST(request: Request) {
  return withHub(request, async (runtime, p) => {
    const body = await hubBody(request);
    const operation = text(body.operation);
    if (operation === "create") {
      if (body.scope !== "personal" && body.scope !== "organization")
        throw new HubError("INVALID_SCOPE");
      const id = runtime.hub.create(p, {
        endpoint: text(body.endpoint),
        scope: body.scope,
        credentialRef: body.credentialRef ? text(body.credentialRef) : undefined,
        users: strings(body.users || []),
        agents: strings(body.agents || []),
      });
      return Response.json({ connectionId: id }, { status: 201, headers: noStore });
    }
    if (operation === "oauth-start")
      return Response.json(
        { authorizationUrl: runtime.oauth.begin(p, text(body.configId), text(body.credentialRef)) },
        { headers: noStore },
      );
    const id = text(body.connectionId);
    if (operation === "discover") {
      const tools = await runtime.hub.discover(p, id);
      return Response.json(
        { tools: tools.map((t) => ({ ...t, digest: toolDigest(t) })) },
        { headers: noStore },
      );
    }
    if (operation === "approve") {
      if (body.cost !== "non-billable" && body.cost !== "requires-approval")
        throw new HubError("INVALID_COST_CLASSIFICATION");
      runtime.hub.approve(p, id, text(body.tool), text(body.digest), body.cost);
    } else if (operation === "state") {
      if (!["enabled", "disabled", "disconnected"].includes(String(body.state)))
        throw new HubError("INVALID_CONNECTION_STATE");
      await runtime.hub.setState(p, id, body.state as "enabled" | "disabled" | "disconnected");
    } else if (operation === "grants")
      runtime.hub.setGrants(p, id, strings(body.users), strings(body.agents));
    else throw new HubError("INVALID_OPERATION");
    return Response.json({ ok: true }, { headers: noStore });
  });
}

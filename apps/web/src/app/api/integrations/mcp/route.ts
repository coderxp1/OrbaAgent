import { randomUUID } from "node:crypto";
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
      const auth = body.authentication;
      if (auth !== undefined && auth !== "bearer" && auth !== "api-key")
        throw new HubError("INVALID_AUTHENTICATION_METHOD");
      const secret = auth ? text(body.secret).trim() : undefined;
      if (secret && (!/^[!-~]+$/.test(secret) || secret.length < 8))
        throw new HubError("INVALID_CREDENTIAL");
      const id = runtime.hub.create(
        p,
        {
          endpoint: text(body.endpoint),
          scope: body.scope,
          credentialRef: body.credentialRef ? text(body.credentialRef) : undefined,
          users: strings(body.users || []),
          agents: strings(body.agents || []),
        },
        secret
          ? {
              header: auth === "bearer" ? "Authorization" : "X-Api-Key",
              secret: auth === "bearer" ? `Bearer ${secret}` : secret,
            }
          : undefined,
      );
      if (body.discover === true) {
        try {
          const tools = await runtime.hub.discover(p, id);
          return Response.json(
            { connectionId: id, discovered: tools.length },
            { status: 201, headers: noStore },
          );
        } catch (error) {
          const code = error instanceof HubError ? error.code : "MCP_DISCOVERY_UNAVAILABLE";
          return Response.json(
            { connectionId: id, discoveryError: code },
            { status: 201, headers: noStore },
          );
        }
      }
      return Response.json({ connectionId: id }, { status: 201, headers: noStore });
    }
    if (operation === "oauth-start") {
      const reference = body.credentialRef === undefined ? undefined : text(body.credentialRef);
      return Response.json(
        {
          authorizationUrl: runtime.oauth.begin(
            p,
            text(body.configId),
            reference ?? `oauth:${randomUUID()}`,
            !reference,
          ),
        },
        { headers: noStore },
      );
    }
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
    } else if (operation === "tool-state") {
      if (typeof body.enabled !== "boolean") throw new HubError("INVALID_TOOL_STATE");
      runtime.hub.setToolEnabled(p, id, text(body.tool), body.enabled);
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

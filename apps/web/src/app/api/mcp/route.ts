import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { issuerAccessPrefix, stagingIssuer, stagingIssuerOwner } from "@/lib/auth/mcp-issuer";
import { MCP_PLATFORM_OWNER, mcpKeyOwner, mcpKeyPrefix, mcpPlatformKeyMatches } from "@/lib/auth/mcp-keys";
import { mcpOAuthConfig, mcpProjectScope, verifyMcpOAuthToken } from "@/lib/auth/mcp-oauth";
import { mcpChatEnabled, verifyMcpToken } from "@/lib/auth/mcp-token";
import { isTrustedOrigin } from "@/lib/auth/session-cookie";
import { chatWithOrba, orbaChatTool } from "@/lib/mcp-chat";
import { callMcpExecutionTool, isMcpExecutionTool, mcpExecutionTools } from "@/lib/mcp-execution";
import { projectView, readProjectsForScope } from "@/lib/projects/http";
import { readPresentedApiKey } from "@orbaagent/shared";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
const protocols = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const tools = [
  {
    name: "list_projects",
    description: "List projects owned by the authenticated Orba account.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100 },
        offset: { type: "integer", minimum: 0, maximum: 10000 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

const credentialErrors = {
  missing: "Supply an Orba access token in the Authorization Bearer header.",
  malformed: "Supply a single Bearer credential in the Authorization header.",
  expired: "Create a new Orba MCP access token. The supplied token has expired.",
  rejected: "Use an Orba access token created on this server.",
} as const;

function authenticationError(reason: keyof typeof credentialErrors) {
  const message = credentialErrors[reason];
  const challenge =
    reason === "missing"
      ? "Bearer"
      : `Bearer error="${reason === "malformed" ? "invalid_request" : "invalid_token"}", error_description="${message}"`;
  const oauth = stagingIssuer() ?? mcpOAuthConfig();
  const discovery = oauth
    ? `resource_metadata="${oauth.metadataUrl}", scope="${mcpProjectScope}"`
    : "";
  const authenticate = discovery
    ? challenge === "Bearer"
      ? `Bearer ${discovery}`
      : `${challenge}, ${discovery}`
    : challenge;
  return Response.json(
    { error: message, reason },
    { status: 401, headers: { ...headers, "WWW-Authenticate": authenticate } },
  );
}

async function authenticate(request: Request) {
  if (request.headers.has("origin") && !isTrustedOrigin(request, process.env, true))
    return new Response(null, { status: 403, headers });
  const bearer = readPresentedApiKey(request.headers);
  if (bearer?.startsWith(issuerAccessPrefix)) {
    try {
      return stagingIssuerOwner(bearer) ?? authenticationError("rejected");
    } catch {
      return new Response(null, { status: 503, headers });
    }
  }
  if (bearer?.startsWith(mcpKeyPrefix)) {
    try {
      if (mcpPlatformKeyMatches(bearer))
        return { ...MCP_PLATFORM_OWNER, chat: false, platform: true };
      const scope = mcpKeyOwner(bearer);
      return scope ? { ...scope, chat: true } : authenticationError("rejected");
    } catch {
      return Response.json({ error: "MCP key storage is unavailable." }, { status: 503, headers });
    }
  }
  if (bearer?.startsWith("orba_mcp_")) {
    const result = verifyMcpToken(bearer);
    if (result.status === "expired") return authenticationError("expired");
    if (result.status !== "valid") return authenticationError("rejected");
    const { scope } = result;
    const stageUser = process.env.ORBA_PRIVATE_STAGE_USER_ID;
    if (stageUser === undefined || (scope.tenantId === stageUser && scope.userId === stageUser))
      return scope;
    return authenticationError("rejected");
  }

  if (
    bearer &&
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(bearer) &&
    mcpOAuthConfig()
  ) {
    return (await verifyMcpOAuthToken(bearer)) ?? authenticationError("rejected");
  }

  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied && denied.status !== 401) return denied;
  if (denied || !identity.authenticated) {
    const reason = !request.headers.has("authorization")
      ? "missing"
      : !bearer || /[\s,]/.test(bearer)
        ? "malformed"
        : "rejected";
    return authenticationError(reason);
  }
  return { tenantId: identity.tenantId, userId: identity.userId, chat: false };
}

export async function GET(request: Request) {
  const scope = await authenticate(request);
  return scope instanceof Response
    ? scope
    : new Response(null, {
        status: 405,
        headers: { ...headers, Allow: "POST" },
      });
}

export async function POST(request: Request) {
  const credential = await authenticate(request);
  if (credential instanceof Response) return credential;

  const { tenantId, userId } = credential;
  const scope = {
    tenantId,
    userId,
    platform: (credential as { platform?: boolean }).platform === true,
  };
  const chat = credential.chat && mcpChatEnabled();
  const body = await request.json().catch(() => null);
  const id = body?.id ?? null;
  const accept = (request.headers.get("accept") ?? "").toLowerCase();
  const stream =
    accept.includes("text/event-stream") &&
    (!accept.includes("application/json") ||
      new URL(request.url).searchParams.get("stream") === "1");
  const reply = (result: object) => {
    const message = { jsonrpc: "2.0", id, result };
    return stream
      ? new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, {
          headers: {
            ...headers,
            "Content-Type": "text/event-stream",
            Vary: "Accept",
            "X-Accel-Buffering": "no",
          },
        })
      : Response.json(message, { headers: { ...headers, Vary: "Accept" } });
  };
  const error = (code: number, message: string, status = 200) =>
    Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status, headers });

  if (
    body?.jsonrpc !== "2.0" ||
    typeof body.method !== "string" ||
    (id !== null && typeof id !== "number" && typeof id !== "string")
  )
    return error(-32600, "Invalid JSON-RPC request", 400);

  if (
    id === null &&
    (body.method.startsWith("notifications/") || body.method.startsWith("notifications."))
  )
    return new Response(null, { status: 202, headers });

  switch (body.method) {
    case "initialize":
      return reply({
        protocolVersion:
          protocols.find((version) => version === body.params?.protocolVersion) ?? protocols[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "Orba", version: "0.1.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: [
          ...tools,
          ...(chat ? [orbaChatTool] : []),
          ...mcpExecutionTools(scope),
        ],
      });
    case "tools/call": {
      if (chat && body.params?.name === orbaChatTool.name) {
        return reply(await chatWithOrba(scope, body.params.arguments));
      }
      if (isMcpExecutionTool(body.params?.name)) {
        const toolArgs = body.params.arguments;
        if (!toolArgs || typeof toolArgs !== "object" || Array.isArray(toolArgs))
          return error(-32602, "Invalid tool arguments");
        // Cycle 126 (R5): thread the request's own identity into
        // the call so a retried tools/call replays the recorded
        // outcome instead of executing twice. Callers whose ids
        // are not stable across retries get no dedupe. Cycle 147
        // (item 19): the id alone is never trusted as the call's
        // identity — the replay keys on the full identity
        // (workspace scope, conversation, tool, id, and the
        // canonical argument digest, content included), so a
        // recycled id on a different operation never replays.
        return reply(
          await callMcpExecutionTool(scope, body.params.name, toolArgs as Record<string, unknown>, {
            toolCallId: id === null || id === undefined ? undefined : String(id),
          }),
        );
      }
      if (body.params?.name !== "list_projects") return error(-32602, "Unknown tool");
      const args = body.params.arguments ?? {};
      if (
        !args ||
        typeof args !== "object" ||
        Array.isArray(args) ||
        Object.keys(args).some((key) => key !== "limit" && key !== "offset")
      )
        return error(-32602, "Invalid project pagination");
      const { limit = 20, offset = 0 } = args;
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > 10000
      )
        return error(-32602, "Invalid project pagination");

      // The durable project store's ScopeSchema is strict ({ tenantId,
      // userId } only) by design as a tenant-isolation control. The MCP
      // scope additionally carries `platform` for the execution tools,
      // so narrow it here: the store must receive exactly the principal.
      const response = await readProjectsForScope(
        { tenantId: scope.tenantId, userId: scope.userId },
        async (store, principal) => {
          const projects = await store.listProjects(principal, limit, offset);
          return Response.json({
            projects: projects.map((project) => projectView([project]).project),
            limit,
            offset,
          });
        },
      );
      const result = await response.json();
      return reply({
        content: [{ type: "text", text: JSON.stringify(result) }],
        ...(response.ok ? {} : { isError: true }),
      });
    }
    default:
      return error(-32601, "Method not found");
  }
}

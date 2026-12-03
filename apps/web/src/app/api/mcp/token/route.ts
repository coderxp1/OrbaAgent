import { rejectUntrustedOrigin } from "@/lib/auth/flows";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { createMcpKey, hasMcpKey, mcpKeysAllowed, revokeMcpKey } from "@/lib/auth/mcp-keys";
import { createMcpToken, mcpChatEnabled } from "@/lib/auth/mcp-token";

const headers = { "Cache-Control": "no-store" };
const unavailable = () =>
  Response.json({ error: "MCP key storage is unavailable." }, { status: 503, headers });

async function authenticatedOwner(request: Request) {
  if (request.method !== "GET") {
    const originError = rejectUntrustedOrigin(request);
    if (originError) return originError;
  }
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated || !["session", "supabase"].includes(identity.source))
    return Response.json(
      { error: "Sign in to Orba to manage MCP access." },
      { status: 401, headers },
    );
  return identity;
}

export async function POST(request: Request) {
  const identity = await authenticatedOwner(request);
  if (identity instanceof Response) return identity;
  const requestedScope = new URL(request.url).searchParams.get("scope");
  const supabase = identity.source === "supabase";
  if (requestedScope === "workspace" && supabase && mcpKeysAllowed(identity)) {
    try {
      const result = createMcpKey(identity);
      return result
        ? Response.json(result, { headers })
        : Response.json({ error: "An MCP key is already active." }, { status: 409, headers });
    } catch {
      return unavailable();
    }
  }

  const chatAllowed =
    mcpChatEnabled() &&
    supabase &&
    identity.userId === process.env.ORBA_PRIVATE_STAGE_USER_ID &&
    identity.tenantId === identity.userId;
  if (requestedScope === "chat" && !chatAllowed)
    return Response.json(
      { error: "MCP chat is unavailable for this account." },
      { status: 403, headers },
    );

  const includeChat = chatAllowed && (requestedScope === "workspace" || requestedScope === "chat");
  const result = createMcpToken(identity, includeChat);
  return result
    ? Response.json(result, { headers })
    : Response.json({ error: "MCP token signing is unavailable." }, { status: 503, headers });
}

export async function GET(request: Request) {
  if (new URL(request.url).searchParams.get("scope") !== "workspace")
    return Response.json({ chat: mcpChatEnabled() }, { headers });
  const identity = await authenticatedOwner(request);
  if (identity instanceof Response) return identity;
  const persistent = identity.source === "supabase" && mcpKeysAllowed(identity);
  try {
    return Response.json({ persistent, active: persistent && hasMcpKey(identity) }, { headers });
  } catch {
    return unavailable();
  }
}

export async function DELETE(request: Request) {
  const identity = await authenticatedOwner(request);
  if (identity instanceof Response) return identity;
  if (identity.source !== "supabase" || !mcpKeysAllowed(identity))
    return Response.json(
      { error: "MCP key management is unavailable for this account." },
      { status: 403, headers },
    );
  try {
    revokeMcpKey(identity);
    return new Response(null, { status: 204, headers });
  } catch {
    return unavailable();
  }
}

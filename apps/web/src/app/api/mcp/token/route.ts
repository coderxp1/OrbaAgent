import { rejectUntrustedOrigin } from "@/lib/auth/flows";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { createMcpToken, mcpChatEnabled } from "@/lib/auth/mcp-token";

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated || !["session", "supabase"].includes(identity.source))
    return Response.json({ error: "Sign in to Orba to create an MCP token." }, { status: 401 });
  const requestedScope = new URL(request.url).searchParams.get("scope");
  const chatAllowed =
    mcpChatEnabled() &&
    identity.source === "supabase" &&
    identity.userId === process.env.ORBA_PRIVATE_STAGE_USER_ID &&
    identity.tenantId === identity.userId;
  if (requestedScope === "chat" && !chatAllowed)
    return Response.json({ error: "MCP chat is unavailable for this account." }, { status: 403 });

  const includeChat = chatAllowed && (requestedScope === "workspace" || requestedScope === "chat");
  const result = createMcpToken(identity, includeChat);
  return result
    ? Response.json(result, { headers: { "Cache-Control": "no-store" } })
    : Response.json({ error: "MCP token signing is unavailable." }, { status: 503 });
}

export function GET() {
  return Response.json({ chat: mcpChatEnabled() }, { headers: { "Cache-Control": "no-store" } });
}

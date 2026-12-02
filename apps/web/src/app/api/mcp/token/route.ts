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
  const chat = new URL(request.url).searchParams.get("scope") === "chat";
  if (
    chat &&
    (!mcpChatEnabled() ||
      identity.source !== "supabase" ||
      identity.userId !== process.env.ORBA_PRIVATE_STAGE_USER_ID ||
      identity.tenantId !== identity.userId)
  )
    return Response.json({ error: "MCP chat is unavailable for this account." }, { status: 403 });
  const result = createMcpToken(identity, chat);
  return result
    ? Response.json(result, { headers: { "Cache-Control": "no-store" } })
    : Response.json({ error: "MCP token signing is unavailable." }, { status: 503 });
}

export function GET() {
  return Response.json({ chat: mcpChatEnabled() }, { headers: { "Cache-Control": "no-store" } });
}

import { rejectUntrustedOrigin } from "@/lib/auth/flows";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { createMcpToken } from "@/lib/auth/mcp-token";

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated || !["session", "supabase"].includes(identity.source))
    return Response.json({ error: "Sign in to Orba to create an MCP token." }, { status: 401 });
  const result = createMcpToken(identity);
  return result
    ? Response.json(result, { headers: { "Cache-Control": "no-store" } })
    : Response.json({ error: "MCP token signing is unavailable." }, { status: 503 });
}

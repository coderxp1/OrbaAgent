import { resolveRequestIdentity } from "@/lib/auth/guard";
import { issuerGrants, revokeIssuerGrant, stagingIssuer } from "@/lib/auth/mcp-issuer";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

async function manage(request: Request) {
  const config = stagingIssuer();
  if (!config) return new Response(null, { status: 404, headers });
  if (request.method === "DELETE" && request.headers.get("origin") !== config.issuer)
    return new Response(null, { status: 403, headers });
  const { identity } = await resolveRequestIdentity(request);
  if (
    !identity.authenticated ||
    identity.source !== "supabase" ||
    identity.userId !== config.owner ||
    identity.tenantId !== config.owner
  )
    return new Response(null, { status: 401, headers });
  if (request.method === "DELETE") {
    revokeIssuerGrant(config, identity.userId, new URL(request.url).searchParams.get("id") ?? "");
    return new Response(null, { status: 204, headers });
  }
  return Response.json({ grants: issuerGrants(config, identity.userId) }, { headers });
}

export const GET = manage;
export const DELETE = manage;

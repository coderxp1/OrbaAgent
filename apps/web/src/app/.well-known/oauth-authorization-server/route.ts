import { issuerScopes, stagingIssuer } from "@/lib/auth/mcp-issuer";

export const dynamic = "force-dynamic";

export function GET() {
  const config = stagingIssuer();
  if (!config) return new Response(null, { status: 404 });
  return Response.json(
    {
      issuer: config.issuer,
      authorization_endpoint: `${config.issuer}/api/mcp/oauth/authorize`,
      token_endpoint: `${config.issuer}/api/mcp/oauth/token`,
      revocation_endpoint: `${config.issuer}/api/mcp/oauth/revoke`,
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
      scopes_supported: issuerScopes,
    },
    { headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } },
  );
}

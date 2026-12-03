import { stagingIssuer } from "@/lib/auth/mcp-issuer";
import { mcpChatScope, mcpOAuthConfig, mcpProjectScope } from "@/lib/auth/mcp-oauth";

export const dynamic = "force-dynamic";

export function GET() {
  const config = stagingIssuer() ?? mcpOAuthConfig();
  if (!config) return new Response(null, { status: 404 });
  return Response.json(
    {
      resource: config.resource,
      authorization_servers: [config.issuer],
      scopes_supported: [mcpProjectScope, mcpChatScope],
      bearer_methods_supported: ["header"],
      resource_name: "Orba",
    },
    { headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } },
  );
}

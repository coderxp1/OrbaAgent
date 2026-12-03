import { revokeIssuerToken, stagingIssuer } from "@/lib/auth/mcp-issuer";
import { boundedOAuthForm, oauthEndpointHeaders } from "@/lib/auth/mcp-issuer-http";

export async function POST(request: Request) {
  const config = stagingIssuer();
  if (!config) return new Response(null, { status: 404 });
  const form = await boundedOAuthForm(request);
  if (!form || !config.clients.has(form.get("client_id") ?? "") || !form.get("token"))
    return Response.json(
      { error: "invalid_request" },
      { status: 400, headers: oauthEndpointHeaders },
    );
  revokeIssuerToken(config, form.get("client_id") ?? "", form.get("token") ?? "");
  return new Response(null, { status: 200, headers: oauthEndpointHeaders });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: oauthEndpointHeaders });
}

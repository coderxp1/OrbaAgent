import { exchangeIssuerToken, stagingIssuer } from "@/lib/auth/mcp-issuer";
import { boundedOAuthForm, oauthEndpointHeaders } from "@/lib/auth/mcp-issuer-http";

export async function POST(request: Request) {
  const config = stagingIssuer();
  if (!config) return new Response(null, { status: 404 });
  const form = await boundedOAuthForm(request);
  if (!form || request.headers.has("authorization"))
    return Response.json(
      { error: "invalid_request" },
      { status: 400, headers: oauthEndpointHeaders },
    );
  try {
    const result = exchangeIssuerToken(config, form);
    return result
      ? Response.json(result, { headers: oauthEndpointHeaders })
      : Response.json({ error: "invalid_grant" }, { status: 400, headers: oauthEndpointHeaders });
  } catch {
    return Response.json(
      { error: "temporarily_unavailable" },
      { status: 503, headers: oauthEndpointHeaders },
    );
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: oauthEndpointHeaders });
}

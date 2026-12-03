import { resolveRequestIdentity } from "@/lib/auth/guard";
import { issueAuthorization, readAuthorization, stagingIssuer } from "@/lib/auth/mcp-issuer";
import { boundedOAuthForm } from "@/lib/auth/mcp-issuer-http";
import { mcpChatScope } from "@/lib/auth/mcp-oauth";

export const dynamic = "force-dynamic";

const headers = {
  "Cache-Control": "no-store",
  "Content-Type": "text/html; charset=utf-8",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

function escapeHtml(value: string) {
  return value.replace(
    /[&<>"']/g,
    (part) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[part] ?? part,
  );
}

async function authorize(request: Request) {
  const config = stagingIssuer();
  if (!config) return new Response(null, { status: 404 });
  const query = new URL(request.url).searchParams;
  const grant = readAuthorization(query, config);
  if (!grant || query.toString().length > 2048)
    return new Response("Invalid authorization request.", { status: 400, headers });
  if (request.method === "POST" && request.headers.get("origin") !== config.issuer)
    return new Response("Request origin denied.", { status: 403, headers });
  const { identity } = await resolveRequestIdentity(request);
  const signedIn =
    identity.authenticated &&
    identity.source === "supabase" &&
    identity.tenantId === config.owner &&
    identity.userId === config.owner;
  const path = `/api/mcp/oauth/authorize?${query}`;
  if (!signedIn) {
    if (request.method === "POST") return new Response("Sign in again.", { status: 401, headers });
    const login = new URL("/login", config.issuer);
    login.searchParams.set("next", path);
    return new Response(null, { status: 303, headers: { ...headers, Location: login.href } });
  }
  if (request.method === "POST") {
    const submit = await boundedOAuthForm(request, 256);
    const decision = submit?.get("decision");
    if (decision !== "approve" && decision !== "deny")
      return new Response("Invalid authorization decision.", { status: 400, headers });
    const redirect = new URL(grant.redirectUri);
    redirect.searchParams.set("state", grant.state);
    redirect.searchParams.set("iss", config.issuer);
    if (decision === "approve") {
      const code = issueAuthorization(config, identity.userId, grant);
      if (!code) return new Response("Authorization is unavailable.", { status: 503, headers });
      redirect.searchParams.set("code", code);
    } else {
      redirect.searchParams.set("error", "access_denied");
    }
    return new Response(null, { status: 303, headers: { ...headers, Location: redirect.href } });
  }

  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize access to Orba</title><style>
body{margin:0;min-height:100vh;padding:20px;box-sizing:border-box;display:grid;place-items:center;background:#111112;color:#fafafa;font:16px system-ui}main{width:min(100%,480px);box-sizing:border-box;padding:28px;border:1px solid #323237;border-radius:18px;background:#19191b}h1{font-size:26px}p,li{color:#d4d4d8}button{padding:12px 18px;border:1px solid #444;border-radius:8px;font:inherit;cursor:pointer}.approve{background:#f4f4f5;color:#18181b}.deny{background:#252528;color:#fff}form{display:flex;flex-wrap:wrap;gap:10px;margin-top:24px}a{color:#a5bfff}</style></head><body><main><img src="/brand/orba-logo.webp" alt="Orba" width="96"><h1>Connect ${escapeHtml(grant.clientName)} to Orba</h1><p>This client is requesting access to your Orba workspace.</p><ul><li>List the projects you own</li>${grant.scope.split(" ").includes(mcpChatScope) ? "<li>Send messages to Orba chat</li>" : ""}</ul><p>You can revoke access from <a href="/app/integrations/mcp">Orba MCP settings</a>.</p><form method="post" action="${escapeHtml(path)}"><button class="approve" name="decision" value="approve">Allow access</button><button class="deny" name="decision" value="deny">Cancel</button></form></main></body></html>`,
    { headers },
  );
}

export const GET = authorize;
export const POST = authorize;

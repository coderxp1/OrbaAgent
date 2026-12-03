import { noStore, text, withHub } from "@/lib/mcp-hub/handlers";
import { HubError } from "@orbaagent/agent-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  const response = await withHub(request, async (runtime, p) => {
    const url = new URL(request.url);
    if (url.searchParams.has("error")) throw new HubError("OAUTH_CONSENT_NOT_COMPLETED");
    const grant = await runtime.oauth.complete(
      p,
      text(url.searchParams.get("state")),
      text(url.searchParams.get("code")),
      url.searchParams.get("iss") || undefined,
    );
    let result = "";
    if (grant.autoConnect) {
      const id = runtime.hub.create(
        p,
        {
          endpoint: grant.endpoint,
          credentialRef: grant.credentialRef,
          scope: "personal",
          users: [],
          agents: ["orba-web-chat"],
        },
        undefined,
        true,
      );
      try {
        await runtime.hub.discover(p, id);
        result = "?oauth=connected";
      } catch {
        result = "?oauth=discovery";
      }
    }
    return new Response(null, {
      status: 303,
      headers: {
        ...noStore,
        Location: `/app/integrations/mcp${result}`,
        "Referrer-Policy": "no-referrer",
      },
    });
  });
  if (response.status < 400) return response;
  const body: { code?: string } = await response.json().catch(() => ({}));
  const providerError = new URL(request.url).searchParams.get("error");
  const reason = response.status === 401 ? "session" :
    providerError === "access_denied" ? "denied" :
    providerError ? "provider" :
    body.code === "INVALID_OAUTH_STATE" ? "state" :
    body.code === "OAUTH_EXCHANGE_FAILED" ? "exchange" : "failed";
  console.warn("[MCP OAuth] callback failed", { reason, status: response.status });
  return new Response(null, {
    status: 303,
    headers: {
      ...noStore,
      Location: "/app/integrations/mcp?oauth=" + reason,
      "Referrer-Policy": "no-referrer",
    },
  });
}

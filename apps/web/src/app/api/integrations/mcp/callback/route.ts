import { noStore, text, withHub } from "@/lib/mcp-hub/handlers";
import { HubError } from "@orbaagent/agent-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  return withHub(request, async (runtime, p) => {
    const url = new URL(request.url);
    if (url.searchParams.has("error")) throw new HubError("OAUTH_CONSENT_NOT_COMPLETED");
    await runtime.oauth.complete(
      p,
      text(url.searchParams.get("state")),
      text(url.searchParams.get("code")),
      url.searchParams.get("iss") || undefined,
    );
    return new Response(null, {
      status: 303,
      headers: { ...noStore, Location: "/app/integrations/mcp", "Referrer-Policy": "no-referrer" },
    });
  });
}

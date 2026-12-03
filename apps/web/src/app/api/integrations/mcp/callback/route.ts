import { noStore, text, withHub } from "@/lib/mcp-hub/handlers";
import { HubError } from "@orbaagent/agent-runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  return withHub(request, async (runtime, p) => {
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
}

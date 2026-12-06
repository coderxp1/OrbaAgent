import { isTrustedOrigin } from "@/lib/auth/session-cookie";
import { hubBody, noStore, withHub } from "@/lib/mcp-hub/handlers";
import { HubError } from "@orbaagent/agent-runtime";

export function GET(request: Request) {
  return withHub(request,async (runtime,principal) => {
    const provider = runtime.langdockSpecialist;
    if (!provider) throw new HubError("LANGDOCK_SPECIALIST_DISABLED");
    return Response.json({ ...provider.catalog(principal), usage:provider.usage(principal) },{headers:noStore});
  });
}

export function POST(request: Request) {
  return withHub(request,async (runtime,principal) => {
    if (!isTrustedOrigin(request)) throw new HubError("ORIGIN_DENIED");
    const provider = runtime.langdockSpecialist;
    if (!provider) throw new HubError("LANGDOCK_SPECIALIST_DISABLED");
    return Response.json(await provider.refreshCatalog(principal),{headers:noStore});
  });
}

export function PATCH(request: Request) {
  return withHub(request,async (runtime,principal) => {
    if (!isTrustedOrigin(request)) throw new HubError("ORIGIN_DENIED");
    const provider = runtime.langdockSpecialist;
    if (!provider) throw new HubError("LANGDOCK_SPECIALIST_DISABLED");
    const {id,selected,enabled} = await hubBody(request);
    if (typeof id !== "string" || typeof selected !== "boolean" || typeof enabled !== "boolean")
      throw new HubError("INVALID_AGENT_SELECTION");
    return Response.json(provider.updateCatalog(principal,{id,selected,enabled}),{headers:noStore});
  });
}

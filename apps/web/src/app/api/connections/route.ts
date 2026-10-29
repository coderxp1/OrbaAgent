import { connectionUnavailable, disconnectedCatalog } from "@/lib/auth/connection-boundary";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";

export async function GET(req: Request) {
  const { identity, mode } = await resolveRequestIdentity(req);
  const denied = authorize(identity, mode, req);
  if (denied) return denied;
  return Response.json(
    {
      integrations: disconnectedCatalog(),
      oauthConfigured: { github: false },
      status: "CREDENTIAL_STORE_UNAVAILABLE",
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
export async function POST(req: Request) {
  const { identity, mode } = await resolveRequestIdentity(req);
  const denied = authorize(identity, mode, req);
  if (denied) return denied;
  // Intentionally do not parse/log tokens or mutate environment/cookies/global maps.
  return connectionUnavailable();
}

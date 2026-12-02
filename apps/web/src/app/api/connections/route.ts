import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { connectionUnavailable, disconnectedCatalog } from "@/lib/auth/connection-boundary";
import { isTrustedOrigin } from "@/lib/auth/session-cookie";
import { isApp, managedApps } from "@/lib/managed-apps";
const headers = { "Cache-Control": "no-store" };
export async function GET(req: Request) {
  const { identity, mode } = await resolveRequestIdentity(req);
  const denied = authorize(identity, mode, req);
  if (denied) return denied;
  try {
    const service = managedApps();
    if (!service || !identity.authenticated)
      return Response.json(
        {
          integrations: disconnectedCatalog().map((item) => ({ ...item, configured: false })),
          status: "CREDENTIAL_STORE_UNAVAILABLE",
          oauthConfigured: { github: false },
        },
        { headers },
      );
    const rows = await service.accounts(identity);
    return Response.json(
      {
        integrations: disconnectedCatalog().map((item) => ({
          ...item,
          connected: rows.some((r) => r.app === item.name),
          configured: isApp(item.name) && service.canConnect(identity, item.name),
        })),
      },
      { headers },
    );
  } catch {
    return Response.json({ error: "Connector service unavailable." }, { status: 503, headers });
  }
}
export async function POST(req: Request) {
  const { identity, mode } = await resolveRequestIdentity(req);
  const denied = authorize(identity, mode, req);
  if (denied) return denied;
  try {
    const service = managedApps();
    if (!service) return connectionUnavailable();
    if (!identity.authenticated || (identity.source !== "api-key" && !isTrustedOrigin(req)))
      return Response.json({ error: "Forbidden" }, { status: 403, headers });
    const { app, action } = await req.json();
    if (!isApp(app) || !["connect", "disconnect"].includes(action))
      return Response.json({ error: "Unknown app or operation." }, { status: 400, headers });
    if (!service.canConnect(identity, app))
      return Response.json(
        { error: "An administrator must configure this provider before connecting." },
        { status: 503, headers },
      );
    if (action === "connect")
      return Response.json({ url: await service.connect(identity, app) }, { headers });
    await service.disconnect(identity, app);
    return Response.json({ connected: false }, { headers });
  } catch {
    return Response.json(
      { error: "Could not update this account connection." },
      { status: 502, headers },
    );
  }
}

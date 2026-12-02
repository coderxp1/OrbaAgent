import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { composioCatalog, composioClient } from "@/lib/composio-platform";
import { connectorUsage } from "@/lib/connector-usage";
import { appIdForToolkit, connectorOwner, managedApps } from "@/lib/managed-apps";

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  const headers = { "Cache-Control": "private, no-store" };
  if (!identity.authenticated) return new Response(null, { status: 401, headers });

  const params = new URL(request.url).searchParams;
  const search = (params.get("q") || "").trim().toLowerCase().slice(0, 120);
  const category = params.get("category") || "";
  const page = Number(params.get("page") || 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000)
    return Response.json({ error: "Invalid catalog page." }, { status: 400, headers });

  try {
    const client = composioClient();
    const service = managedApps();
    if (!client || !service)
      return Response.json(
        { error: "Connector catalog is unavailable." },
        { status: 503, headers },
      );
    const [snapshot, accounts, usage] = await Promise.all([
      composioCatalog(client),
      service.accounts(identity),
      connectorUsage(connectorOwner(identity)).catch(() => null),
    ]);
    const categories = new Map(
      snapshot.items.flatMap((item) => item.categories.map(({ id, name }) => [id, name] as const)),
    );
    const filtered = snapshot.items.filter(
      (item) =>
        (!category || item.categories.some(({ id }) => id === category)) &&
        [item.name, item.slug, item.description].some((value) =>
          value.toLowerCase().includes(search),
        ),
    );
    const perPage = 36;
    return Response.json(
      {
        toolkits: filtered.slice((page - 1) * perPage, page * perPage).map((toolkit) => {
          const app = appIdForToolkit(toolkit.slug);
          return {
            ...toolkit,
            app,
            connectable: Boolean(app && service.canConnect(identity, app, toolkit.managedOAuth)),
            connected: Boolean(app && accounts.some((account) => account.app === app)),
          };
        }),
        categories: [...categories]
          .map(([id, name]) => ({ id, name }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        total: filtered.length,
        catalogTotal: snapshot.items.length,
        usage,
        page,
        pages: Math.ceil(filtered.length / perPage),
        syncedAt: new Date(snapshot.syncedAt).toISOString(),
      },
      { headers },
    );
  } catch (error) {
    const failure =
      error instanceof Error &&
      /^Composio catalog (pagination exceeded its bounds|is empty)$/.test(error.message)
        ? error.message
        : error instanceof Error
          ? error.name
          : "UnknownError";
    console.warn("Composio catalog refresh failed", failure);
    return Response.json(
      { error: "Connector catalog is temporarily unavailable." },
      { status: 503, headers },
    );
  }
}

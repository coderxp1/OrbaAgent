import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { composioCatalog, composioClient } from "@/lib/composio-platform";
import {
  appDescriptions,
  featuredApps,
  popularCategories,
  previewApps,
  readCapabilities,
} from "@/lib/connector-directory";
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
  const slug = params.get("slug") || "";
  const connectedOnly = params.get("view") === "connected";
  const page = Number(params.get("page") || 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000)
    return Response.json({ error: "Invalid catalog page." }, { status: 400, headers });

  try {
    const client = composioClient();
    const service = managedApps();
    const [snapshot, accounts, usage] = await Promise.all([
      client
        ? composioCatalog(client)
        : {
            items: previewApps.map(({ slug, name }) => ({
              slug,
              name,
              description: "",
              categories: [],
              managedOAuth: false,
              logo: undefined,
            })),
          },
      service?.accounts(identity) ?? [],
      service ? connectorUsage(connectorOwner(identity)).catch(() => null) : null,
    ]);
    const categories = new Map(
      snapshot.items.flatMap((item) => item.categories.map(({ id, name }) => [id, name] as const)),
    );
    const accountApps = new Set(accounts.map(({ app }) => app));
    const bySlug = new Map(snapshot.items.map((item) => [item.slug, item]));
    const present = (toolkit: (typeof snapshot.items)[number]) => {
      const app = appIdForToolkit(toolkit.slug);
      const connectable = Boolean(app && service?.canConnect(identity, app, toolkit.managedOAuth));
      const connected = Boolean(app && accountApps.has(app));
      const operation = app && service?.approvedOperation(app);
      return {
        slug: toolkit.slug,
        name: toolkit.name,
        description: Object.hasOwn(appDescriptions, toolkit.slug)
          ? appDescriptions[toolkit.slug]
          : toolkit.description,
        logo: toolkit.logo,
        categories: toolkit.categories,
        app,
        connectable,
        connected,
        capability:
          (connectable || connected) && operation
            ? (readCapabilities[operation] ?? "Run the approved read operation")
            : null,
      };
    };
    const featured = featuredApps.flatMap((slug) => {
      const item = bySlug.get(slug);
      return item ? [present(item)] : [];
    });
    const popular = category.startsWith("popular:") ? category.slice(8) : "";
    const curated: readonly string[] = Object.hasOwn(popularCategories, popular)
      ? popularCategories[popular as keyof typeof popularCategories]
      : [];
    const filtered = snapshot.items.filter(
      (item) =>
        (!connectedOnly || accountApps.has(appIdForToolkit(item.slug) ?? "")) &&
        (!category ||
          curated.includes(item.slug) ||
          item.categories.some(
            ({ id, name }) =>
              id === category || (popular && name.toLowerCase().includes(popular.toLowerCase())),
          )) &&
        (slug
          ? item.slug === slug
          : [item.name, item.slug, item.description].some((value) =>
              value.toLowerCase().includes(search),
            )),
    );
    const perPage = 36;
    return Response.json(
      {
        toolkits: filtered.slice((page - 1) * perPage, page * perPage).map(present),
        featured,
        connectedCount: accountApps.size,
        categories: [...categories]
          .map(([id, name]) => ({ id, name }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        total: filtered.length,
        catalogTotal: snapshot.items.length,
        usage,
        page,
        pages: Math.ceil(filtered.length / perPage),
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

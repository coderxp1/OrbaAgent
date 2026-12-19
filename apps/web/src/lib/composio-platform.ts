import { readFileSync } from "node:fs";
import Composio, { Auth } from "@composio/client";

export type MarketplaceToolkit = {
  slug: string;
  name: string;
  description: string;
  logo?: string;
  categories: { id: string; name: string }[];
  managedOAuth: boolean;
};

let clientCache: { key: string; client: Composio } | undefined;

export function composioClient() {
  const file = process.env.ORBA_COMPOSIO_API_KEY_FILE?.trim();
  const raw = file ? readFileSync(file, "utf8") : process.env.ORBA_COMPOSIO_API_KEY;
  const key = raw?.trim().replace(/^(?:ORBA_)?COMPOSIO_API_KEY\s*=\s*/, "");
  if (!key) return null;
  if (!clientCache || clientCache.key !== key) {
    clientCache = {
      key,
      client: new Composio({ auth: Auth.project(key), timeout: 12_000, maxRetries: 0 }),
    };
  }
  return clientCache.client;
}

const cache = new WeakMap<
  Composio,
  {
    current?: { items: MarketplaceToolkit[]; syncedAt: number };
    pending?: Promise<{ items: MarketplaceToolkit[]; syncedAt: number }> | undefined;
  }
>();
const timeToLive = 60 * 60 * 1000;

async function syncCatalog(client: Composio) {
  const items = new Map<string, MarketplaceToolkit>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.toolkits.list({
      type: "native",
      include_deprecated: false,
      limit: 500,
      cursor,
    });
    for (const toolkit of page.items) {
      if (toolkit.is_local_toolkit || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(toolkit.slug)) continue;
      items.set(toolkit.slug, {
        slug: toolkit.slug,
        name: toolkit.name,
        description: (toolkit.meta?.description ?? "").slice(0, 500),
        logo:
          toolkit.meta?.logo === `https://logos.composio.dev/api/${toolkit.slug}`
            ? toolkit.meta.logo
            : undefined,
        categories: toolkit.meta?.categories?.map(({ id, name }) => ({ id, name })) ?? [],
        managedOAuth: toolkit.composio_managed_auth_schemes?.includes("OAUTH2") === true,
      });
    }
    cursor = page.next_cursor ?? undefined;
    if (cursor && (cursors.has(cursor) || cursors.size >= 39))
      throw new Error("Composio catalog pagination exceeded its bounds");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (!items.size) throw new Error("Composio catalog is empty");
  return {
    items: [...items.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug),
    ),
    syncedAt: Date.now(),
  };
}

export async function composioCatalog(client: Composio) {
  const entry = cache.get(client) ?? {};
  cache.set(client, entry);
  if (entry.current && Date.now() - entry.current.syncedAt < timeToLive) return entry.current;
  entry.pending ??= syncCatalog(client)
    .then((snapshot) => {
      entry.current = snapshot;
      return snapshot;
    })
    .finally(() => {
      entry.pending = undefined;
    });
  try {
    return await entry.pending;
  } catch (error) {
    if (entry.current && Date.now() - entry.current.syncedAt < 24 * timeToLive)
      return entry.current;
    throw error;
  }
}

"use client";

import {
  AsanaIcon,
  BoxIcon,
  GitHubIcon,
  GmailIcon,
  GoogleCalendarIcon,
  GoogleDriveIcon,
  LinearIcon,
  NotionIcon,
  OutlookIcon,
  SalesforceIcon,
  SharePointIcon,
  SlackIcon,
  TeamsIcon,
} from "@/components/AppIcons";
import { ArrowLeft, Check, ExternalLink, Plug, Search, Settings, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Category = { id: string; name: string };
type Connector = {
  slug: string;
  name: string;
  description: string;
  logo?: string;
  categories: Category[];
  app: string | null;
  connectable: boolean;
  connected: boolean;
  capability: string | null;
};
type Catalog = {
  toolkits: Connector[];
  featured: Connector[];
  categories: Category[];
  connectedCount: number;
  total: number;
  page: number;
  pages: number;
  usage: { attempts: number; limit: number } | null;
};
type RemoteConnection = { id: string; endpoint: string; enabled: boolean; disconnected: boolean };
type Action = "connect" | "reconnect" | "disconnect";

const pill = "rounded-full px-3 py-2 text-xs font-medium transition-colors";
const primary =
  "rounded-lg bg-[#303032] px-3 py-2 text-sm font-semibold hover:bg-[#3c3c3f] disabled:opacity-50";
const quickCategories = ["Productivity", "Development", "Social media", "Business"];
const localIcons: Record<string, typeof GitHubIcon> = {
  asana: AsanaIcon,
  box: BoxIcon,
  github: GitHubIcon,
  gmail: GmailIcon,
  googlecalendar: GoogleCalendarIcon,
  googledrive: GoogleDriveIcon,
  linear: LinearIcon,
  notion: NotionIcon,
  outlook: OutlookIcon,
  salesforce: SalesforceIcon,
  share_point: SharePointIcon,
  slack: SlackIcon,
  microsoft_teams: TeamsIcon,
};

function AppLogo({ item }: { item: Connector }) {
  const [failed, setFailed] = useState(false);
  const Icon = Object.hasOwn(localIcons, item.slug) ? localIcons[item.slug] : undefined;
  if (Icon) return <Icon className="h-[26px] w-[26px] text-zinc-100" />;
  return item.logo && !failed ? (
    <img
      src={item.logo}
      alt=""
      width={26}
      height={26}
      referrerPolicy="no-referrer"
      loading="lazy"
      className="h-[26px] w-[26px] rounded-sm object-contain"
      onError={() => setFailed(true)}
    />
  ) : (
    <Plug aria-hidden="true" size={23} className="text-zinc-400" />
  );
}

function status(item: Connector) {
  if (item.connected) return "Connected";
  if (item.connectable) return "Available";
  return "Preview";
}

export default function ConnectorDirectory({
  initialApp,
  onClose,
}: {
  initialApp?: { slug: string; name: string };
  onClose?: () => void;
}) {
  const [query, setQuery] = useState(initialApp?.name ?? "");
  const [initialSlug, setInitialSlug] = useState(initialApp?.slug);
  const [category, setCategory] = useState("");
  const [page, setPage] = useState(1);
  const [connectedOnly, setConnectedOnly] = useState(false);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [remote, setRemote] = useState<RemoteConnection[]>([]);
  const [selected, setSelected] = useState<Connector | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const backToConnectors = useRef<HTMLButtonElement>(null);
  const detailsTrigger = useRef<HTMLButtonElement>(null);
  const hasSelection = selected !== null;

  useEffect(() => {
    if (hasSelection) backToConnectors.current?.focus();
    else detailsTrigger.current?.focus();
  }, [hasSelection]);

  useEffect(() => {
    const reload = () => setRefresh((current) => current + 1);
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh invalidates the current connections.
  useEffect(() => {
    if (!connectedOnly) return;
    const controller = new AbortController();
    fetch("/api/integrations/mcp", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return [];
        const data = (await response.json()) as { connections: RemoteConnection[] };
        return data.connections.filter((entry) => !entry.disconnected);
      })
      .then((items) => setRemote(items))
      .catch(() => {});
    return () => controller.abort();
  }, [connectedOnly, refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh reloads after an authorization or disconnect.
  useEffect(() => {
    const abort = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setLoadError(false);
      try {
        const search = new URLSearchParams({
          q: query,
          category,
          page: String(page),
          view: connectedOnly ? "connected" : "all",
        });
        if (initialSlug) search.set("slug", initialSlug);
        const response = await fetch(`/api/connections/catalog?${search}`, {
          signal: abort.signal,
        });
        if (!response.ok) throw new Error();
        const data = (await response.json()) as Catalog;
        if (abort.signal.aborted) return;
        setCatalog(data);
        setSelected((item) =>
          item
            ? ([...data.toolkits, ...data.featured].find(({ slug }) => slug === item.slug) ?? item)
            : null,
        );
      } catch {
        if (!abort.signal.aborted) setLoadError(true);
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [query, category, page, refresh, connectedOnly, initialSlug]);

  function open(item: Connector, trigger: HTMLButtonElement) {
    detailsTrigger.current = trigger;
    setSelected(item);
    setActionError("");
    setConfirmDisconnect(false);
  }

  async function changeConnection(action: Action) {
    if (!selected?.app || busy) return;
    setBusy(true);
    setActionError("");
    try {
      const response = await fetch("/api/connections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          app: selected.app,
          action: action === "reconnect" ? "connect" : action,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not update your connection.");
      if (result.url) {
        const target = new URL(result.url);
        if (target.origin !== "https://connect.composio.dev" || target.username || target.password)
          throw new Error("Could not verify the authorization link.");
        window.location.assign(target.href);
      } else {
        setSelected({ ...selected, connected: false });
        setConfirmDisconnect(false);
        setRefresh((current) => current + 1);
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not update your connection.");
    } finally {
      setBusy(false);
    }
  }

  function selectCategory(value: string) {
    if (initialSlug) {
      setInitialSlug(undefined);
      setQuery("");
    }
    setCategory(value);
    setPage(1);
  }

  const showFeatured = !query.trim() && !category && !connectedOnly && page === 1;
  const featured = showFeatured ? (catalog?.featured ?? []) : [];
  const cards =
    catalog?.toolkits.filter((item) => !featured.some(({ slug }) => slug === item.slug)) ?? [];
  const filteredRemote =
    connectedOnly && !category
      ? remote.filter((entry) => entry.endpoint.toLowerCase().includes(query.trim().toLowerCase()))
      : [];

  function renderCard(item: Connector) {
    return (
      <li
        key={item.slug}
        className="flex min-w-0 flex-col gap-2 rounded-xl border border-[#303033] bg-[#19191b] p-3.5"
      >
        <div className="flex items-center justify-between gap-2">
          <AppLogo item={item} />
          <span
            className={`flex items-center gap-1 text-xs ${item.connected ? "text-emerald-300" : "text-zinc-400"}`}
          >
            {item.connected && <Check aria-hidden="true" size={13} />}
            {status(item)}
          </span>
        </div>
        <h3 className="break-words text-sm font-semibold">{item.name}</h3>
        {item.description && (
          <p className="line-clamp-2 text-sm text-zinc-300">{item.description}</p>
        )}
        <button
          type="button"
          onClick={(event) => open(item, event.currentTarget)}
          aria-label={`${item.connected ? "Manage" : item.connectable ? "Connect" : "View"} ${item.name}`}
          className={`${primary} mt-auto w-full`}
        >
          {item.connected ? "Manage" : item.connectable ? "Connect" : "View details"}
        </button>
      </li>
    );
  }

  return (
    <section
      aria-label="Orba Connectors"
      className={`${onClose ? "" : "min-h-screen"} bg-[#111112] px-4 pb-12 text-zinc-100 sm:px-6`}
    >
      <div className="mx-auto max-w-[48rem]" hidden={hasSelection}>
        <header className="flex items-center justify-between gap-4 py-4">
          {onClose ? (
            <img
              src="/brand/orba-logo.webp"
              alt="Orba"
              width={72}
              height={28}
              className="h-7 w-auto object-contain"
            />
          ) : (
            <a
              href="/app"
              className="flex items-center gap-2 rounded-md text-sm text-zinc-400 hover:text-white"
              aria-label="Back to Orba workspace"
            >
              <ArrowLeft aria-hidden="true" size={16} />
              <img
                src="/brand/orba-logo.webp"
                alt="Orba"
                width={72}
                height={28}
                className="h-7 w-auto object-contain"
              />
            </a>
          )}
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Connectors"
              className="rounded-lg p-2 text-zinc-300 hover:bg-zinc-800"
            >
              <X aria-hidden="true" size={19} />
            </button>
          ) : (
            <a
              href="/app/integrations/mcp"
              className="rounded-lg p-2 text-zinc-300 hover:bg-zinc-800"
              aria-label="Manage custom connections"
            >
              <Settings aria-hidden="true" size={19} />
            </a>
          )}
        </header>

        <h1 className="mt-2 text-2xl font-semibold tracking-tight">Connectors</h1>
        <p className="mt-2 text-sm leading-relaxed text-zinc-300">
          Connect your apps so Orba can work with the information you authorize.
        </p>

        <label className="mt-5 flex items-center gap-2 rounded-xl bg-[#202022] px-4 py-3.5 focus-within:ring-1 focus-within:ring-zinc-500">
          <Search aria-hidden="true" className="h-4 w-4 text-zinc-300" />
          <input
            aria-label="Search connectors"
            placeholder="Search connectors…"
            value={query}
            onChange={(event) => {
              setInitialSlug(undefined);
              setQuery(event.target.value);
              setPage(1);
            }}
            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-zinc-400"
          />
        </label>

        <div
          className="mt-3 flex flex-wrap items-center gap-2"
          aria-label="Connector browsing options"
        >
          <button
            type="button"
            aria-pressed={!connectedOnly && !category}
            className={`${pill} ${!connectedOnly && !category ? "bg-[#3b3b3f]" : "bg-[#222224]"}`}
            onClick={() => {
              setConnectedOnly(false);
              selectCategory("");
            }}
          >
            All apps
          </button>
          {quickCategories.map((name) => (
            <button
              key={name}
              type="button"
              aria-pressed={!connectedOnly && category === `popular:${name}`}
              className={`${pill} ${!connectedOnly && category === `popular:${name}` ? "bg-[#3b3b3f]" : "bg-[#222224]"}`}
              onClick={() => {
                setConnectedOnly(false);
                selectCategory(`popular:${name}`);
              }}
            >
              {name}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={connectedOnly}
            className={`${pill} ${connectedOnly ? "bg-[#3b3b3f]" : "bg-[#222224]"}`}
            onClick={() => {
              setConnectedOnly(true);
              selectCategory("");
            }}
          >
            Connected{catalog?.connectedCount ? ` (${catalog.connectedCount})` : ""}
          </button>
          {catalog && !connectedOnly && (
            <select
              aria-label="All categories"
              value={category.startsWith("popular:") ? "" : category}
              onChange={(event) => selectCategory(event.target.value)}
              className="max-w-full rounded-full bg-[#222224] px-2 py-2 text-xs"
            >
              <option value="">All categories</option>
              {catalog.categories.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          )}
        </div>

        {loadError ? (
          <div className="mt-5 flex flex-wrap items-center gap-3 text-sm text-amber-200">
            <output>The app catalog is temporarily unavailable.</output>
            <button
              type="button"
              className={primary}
              onClick={() => setRefresh((value) => value + 1)}
            >
              Retry
            </button>
          </div>
        ) : (
          <output className="mt-4 block text-xs text-zinc-400">
            {loading
              ? "Loading connectors…"
              : catalog
                ? `${catalog.total.toLocaleString()} ${catalog.total === 1 ? "app" : "apps"}`
                : ""}
            {catalog?.usage &&
              connectedOnly &&
              ` · ${catalog.usage.attempts} of ${catalog.usage.limit} calls today (UTC)`}
          </output>
        )}

        {!loadError && featured.length > 0 && (
          <section className="mt-3" aria-label="Featured connectors">
            <ul className="grid gap-2 sm:grid-cols-2">{featured.map(renderCard)}</ul>
          </section>
        )}

        {!loadError && cards.length > 0 && (
          <section className="mt-3">
            {featured.length > 0 && <h2 className="mb-2 text-sm font-semibold">More apps</h2>}
            <ul className="grid gap-2 sm:grid-cols-2">{cards.map(renderCard)}</ul>
          </section>
        )}

        {connectedOnly && filteredRemote.length > 0 && (
          <section className="mt-6">
            <h2 className="mb-2 text-sm font-semibold">Custom connections</h2>
            <ul className="grid gap-2 sm:grid-cols-2">
              {filteredRemote.map((entry) => (
                <li
                  key={entry.id}
                  className="rounded-xl border border-[#303033] bg-[#19191b] p-3.5"
                >
                  <span className="block break-all text-sm">
                    {new URL(entry.endpoint).hostname}
                  </span>
                  <span className="mt-1 block text-xs text-zinc-400">
                    {entry.enabled ? "Enabled" : "Disabled"}
                  </span>
                  <a href="/app/integrations/mcp" className="mt-2 inline-block text-sm underline">
                    Manage connection
                  </a>
                </li>
              ))}
            </ul>
          </section>
        )}

        {!loadError && !loading && catalog?.total === 0 && !filteredRemote.length && (
          <p className="mt-5 text-sm text-zinc-400">
            {connectedOnly && !query
              ? "Your connected apps will appear here."
              : "No apps match your search."}
          </p>
        )}

        {!loadError && catalog && catalog.pages > 1 && (
          <nav
            aria-label="Catalog pages"
            className="mt-5 flex items-center justify-center gap-4 text-sm"
          >
            <button
              type="button"
              className={primary}
              disabled={loading || page <= 1}
              onClick={() => setPage((value) => value - 1)}
            >
              Previous
            </button>
            <span>
              Page {catalog.page} of {catalog.pages}
            </span>
            <button
              type="button"
              className={primary}
              disabled={loading || page >= catalog.pages}
              onClick={() => setPage((value) => value + 1)}
            >
              Next
            </button>
          </nav>
        )}

        <a
          href="/app/integrations/mcp"
          className="mt-8 inline-flex items-center gap-2 text-sm text-zinc-300 underline underline-offset-4 hover:text-white"
        >
          Manage custom connections <ExternalLink aria-hidden="true" size={14} />
        </a>
      </div>

      {selected && (
        <article aria-labelledby="connector-title" className="mx-auto max-w-[48rem] py-5">
          <div className="mb-4 flex items-center justify-between gap-3">
            <button
              ref={backToConnectors}
              type="button"
              onClick={() => setSelected(null)}
              className="inline-flex items-center gap-2 rounded-lg px-2 py-1 text-sm text-zinc-300 hover:bg-zinc-800"
            >
              <ArrowLeft aria-hidden="true" size={16} /> Back to Connectors
            </button>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="Close Connectors"
                className="rounded-lg p-2 hover:bg-zinc-800"
              >
                <X aria-hidden="true" size={18} />
              </button>
            )}
          </div>
          <div className="rounded-2xl border border-[#343437] bg-[#19191b] p-5">
            <header className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-2">
                <AppLogo key={selected.slug} item={selected} />
                <h2 id="connector-title" className="text-xl font-semibold">
                  {selected.name}
                </h2>
              </span>
            </header>
            <p className="mt-3 text-sm text-zinc-300">{selected.description}</p>
            <dl className="mt-4 space-y-3 rounded-xl border border-[#303033] p-3 text-sm">
              <div>
                <dt className="font-semibold">Availability</dt>
                <dd className="mt-1 text-zinc-300">
                  {selected.connectable || selected.connected
                    ? status(selected)
                    : `${selected.name} connections aren’t enabled in this workspace yet.`}
                </dd>
              </div>
              {selected.capability && (
                <div>
                  <dt className="font-semibold">Orba permissions</dt>
                  <dd className="mt-1 text-zinc-300">{selected.capability}. Read only.</dd>
                </div>
              )}
              {(selected.connectable || selected.connected) && (
                <div>
                  <dt className="font-semibold">Account authorization</dt>
                  <dd className="mt-1 text-zinc-300">
                    You’ll review the requested permissions on the external consent screen. Some
                    workspaces require administrator approval.
                  </dd>
                </div>
              )}
            </dl>
            {actionError && (
              <p role="alert" className="mt-3 text-sm text-amber-200">
                {actionError}
              </p>
            )}
            {confirmDisconnect && (
              <p className="mt-3 text-sm">
                Disconnect all linked {selected.name} accounts from Orba?
              </p>
            )}
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              {confirmDisconnect ? (
                <>
                  <button
                    type="button"
                    className={primary}
                    disabled={busy}
                    onClick={() => setConfirmDisconnect(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className={primary}
                    disabled={busy}
                    onClick={() => changeConnection("disconnect")}
                  >
                    Confirm disconnect
                  </button>
                </>
              ) : selected.connected ? (
                <>
                  <button
                    type="button"
                    className={primary}
                    disabled={busy}
                    onClick={() => setConfirmDisconnect(true)}
                  >
                    Disconnect
                  </button>
                  {selected.connectable && (
                    <button
                      type="button"
                      className={primary}
                      disabled={busy}
                      onClick={() => changeConnection("reconnect")}
                    >
                      Reconnect
                    </button>
                  )}
                </>
              ) : selected.connectable ? (
                <button
                  type="button"
                  className={primary}
                  disabled={busy}
                  onClick={() => changeConnection("connect")}
                >
                  {busy ? "Preparing…" : `Continue to ${selected.name}`}
                </button>
              ) : null}
            </div>
          </div>
        </article>
      )}
    </section>
  );
}

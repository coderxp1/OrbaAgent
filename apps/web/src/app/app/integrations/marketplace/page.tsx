"use client";

import { Plug, Search } from "lucide-react";
import { useEffect, useState } from "react";

type Category = { id: string; name: string };
type Toolkit = {
  slug: string;
  name: string;
  description: string;
  categories: Category[];
  managedOAuth: boolean;
  app: string | null;
  connectable: boolean;
  connected: boolean;
};
type Catalog = {
  toolkits: Toolkit[];
  categories: Category[];
  total: number;
  catalogTotal: number;
  page: number;
  pages: number;
  usage: { attempts: number; limit: number } | null;
};

export default function Marketplace() {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [page, setPage] = useState(1);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const reload = () => setRefresh((current) => current + 1);
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setLoadError("");
      try {
        const search = new URLSearchParams({ q: query, category, page: String(page) });
        const response = await fetch(`/api/connections/catalog?${search}`, {
          signal: abort.signal,
        });
        if (!response.ok) throw new Error("The connector catalog is unavailable. Try again.");
        const data = (await response.json()) as Catalog;
        if (!abort.signal.aborted) setCatalog(data);
      } catch (error) {
        if (!abort.signal.aborted)
          setLoadError(error instanceof Error ? error.message : "The catalog is unavailable.");
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [query, category, page, refresh]);

  async function changeConnection(toolkit: Toolkit) {
    setBusy(toolkit.slug);
    setActionError("");
    try {
      const response = await fetch("/api/connections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          app: toolkit.app,
          action: toolkit.connected ? "disconnect" : "connect",
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not update your connection.");
      if (result.url) {
        const target = new URL(result.url);
        if (target.origin !== "https://connect.composio.dev" || target.username || target.password)
          throw new Error("Could not verify the provider authorization link.");
        window.location.assign(target.href);
      } else {
        setRefresh((current) => current + 1);
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not update your connection.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <main className="min-h-screen bg-[#141414] px-4 py-8 text-zinc-100 md:px-8">
      <div className="mx-auto max-w-6xl">
        <a href="/app" className="text-sm text-zinc-400 hover:text-white">
          Back to workspace
        </a>
        <h1 className="mb-2 mt-5 text-3xl font-semibold tracking-tight">Connector marketplace</h1>
        <p className="text-sm text-zinc-400">
          Browse supported apps and connect those enabled for your workspace.
        </p>
        <div className="mt-6 grid gap-3 sm:grid-cols-[minmax(0,1fr)_16rem]">
          <label className="flex items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2">
            <Search aria-hidden="true" className="h-4 w-4 text-zinc-400" />
            <input
              aria-label="Search connectors"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none focus-visible:ring-1"
              placeholder="Search connectors"
            />
          </label>
          <select
            aria-label="Category"
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              setPage(1);
            }}
            className="rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm"
          >
            <option value="">All categories</option>
            {catalog?.categories.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </div>
        {catalog?.usage && (
          <p className="mt-4 text-xs text-zinc-400">
            Connector calls today (UTC) · {catalog.usage.attempts} / {catalog.usage.limit}
          </p>
        )}
        {loadError ? (
          <div className="mt-6 flex items-center gap-3 text-sm text-amber-200" role="status">
            {loadError}
            <button
              type="button"
              onClick={() => setRefresh((current) => current + 1)}
              className="rounded-lg bg-zinc-800 px-3 py-1.5"
            >
              Retry
            </button>
          </div>
        ) : loading ? (
          <p role="status" className="mt-4 text-sm text-zinc-400">
            Loading connectors…
          </p>
        ) : (
          catalog && (
            <p role="status" className="mt-4 text-sm text-zinc-400">
              {catalog.total === catalog.catalogTotal
                ? `${catalog.total} connectors`
                : `${catalog.total} matches`}
            </p>
          )
        )}
        {actionError && (
          <p role="alert" className="mt-4 text-sm text-amber-200">
            {actionError}
          </p>
        )}
        {catalog && !loadError && (
          <>
            <ul className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {catalog.toolkits.map((item) => (
                <li
                  key={item.slug}
                  className="flex min-w-0 flex-col gap-3 rounded-xl border border-zinc-800 bg-[#1a1a1a] p-4"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Plug aria-hidden="true" className="h-4 w-4 shrink-0 text-zinc-400" />
                    <h2 className="break-words font-semibold">{item.name}</h2>
                  </div>
                  {item.categories.length > 0 && (
                    <p className="text-xs text-zinc-400">
                      {item.categories.map((value) => value.name).join(" · ")}
                    </p>
                  )}
                  {item.description && (
                    <p className="line-clamp-3 text-sm text-zinc-300">{item.description}</p>
                  )}
                  <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-2">
                    <span
                      className={
                        item.connected ? "text-xs text-emerald-300" : "text-xs text-zinc-400"
                      }
                    >
                      {item.connected
                        ? "Connected"
                        : item.connectable
                          ? "Available to connect"
                          : "Catalog only"}
                    </span>
                    {(item.connectable || item.connected) && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => changeConnection(item)}
                        className="rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-semibold hover:bg-zinc-700 disabled:opacity-50"
                      >
                        {busy === item.slug
                          ? "Working…"
                          : item.connected
                            ? "Disconnect"
                            : "Connect"}
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            {catalog.pages > 1 && (
              <div className="mt-6 flex items-center justify-center gap-4 text-sm">
                <button
                  type="button"
                  disabled={loading || page <= 1}
                  onClick={() => setPage((value) => value - 1)}
                  className="rounded-lg bg-zinc-800 px-3 py-1.5 disabled:opacity-50"
                >
                  Previous
                </button>
                <span>
                  Page {catalog.page} of {catalog.pages}
                </span>
                <button
                  type="button"
                  disabled={loading || page >= catalog.pages}
                  onClick={() => setPage((value) => value + 1)}
                  className="rounded-lg bg-zinc-800 px-3 py-1.5 disabled:opacity-50"
                >
                  Next
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </main>
  );
}

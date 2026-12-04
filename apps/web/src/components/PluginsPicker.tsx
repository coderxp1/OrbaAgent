"use client";

import { Plug, X } from "lucide-react";
import { useState } from "react";
import { GitHubIcon } from "./AppIcons";
import type { ChatPlugin } from "@/lib/chat-plugins";

export function PluginChips({
  selected,
  remove,
}: {
  selected: ChatPlugin[];
  remove(id: string): void;
}) {
  if (!selected.length) return null;
  return (
    <div className="flex flex-wrap gap-1.5 px-4 pt-3">
      {selected.map((plugin) => (
        <button
          key={plugin.id}
          type="button"
          aria-label={`Remove ${plugin.name}`}
          className="inline-flex items-center gap-1.5 rounded-md bg-zinc-800 px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
          onClick={() => remove(plugin.id)}
        >
          {plugin.app === "github" ? (
            <GitHubIcon className="size-3.5" />
          ) : (
            <Plug className="size-3.5" />
          )}
          {plugin.name}
          <X className="size-3" aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}

export function PluginsPicker({
  selected,
  select,
}: {
  selected: ChatPlugin[];
  select(plugin: ChatPlugin): void;
}) {
  const [open, setOpen] = useState(false);
  const [plugins, setPlugins] = useState<ChatPlugin[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [query, setQuery] = useState("");
  const refresh = async () => {
    setStatus("loading");
    try {
      const response = await fetch("/api/chat/plugins", { cache: "no-store" });
      if (!response.ok) throw new Error();
      const data = await response.json();
      setPlugins(data.plugins);
      setStatus("ready");
    } catch {
      setStatus("error");
    }
  };
  return (
    <div
      className="relative"
      onKeyDown={(event) => {
        if (event.key === "Escape") setOpen(false);
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        className="inline-flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
        onClick={() => {
          if (!open) {
            setQuery("");
            void refresh();
          }
          setOpen(!open);
        }}
      >
        <Plug className="size-4" aria-hidden="true" />
        Plugins
      </button>
      {open && (
        <section
          aria-label="Connected plugins"
          className="absolute bottom-full left-0 z-30 mb-2 w-72 rounded-xl border border-zinc-700 bg-zinc-900 p-2 text-sm text-zinc-200 shadow-xl"
        >
          <input
            aria-label="Search connected plugins"
            placeholder="Search plugins"
            className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {status === "loading" && (
            <p className="p-2" role="status">
              Checking connections…
            </p>
          )}
          {status === "error" && (
            <button type="button" className="p-2 text-left" onClick={() => void refresh()}>
              Could not verify your plugins. Retry
            </button>
          )}
          {status === "ready" && (
            <div className="max-h-64 overflow-auto pt-1">
              {plugins
                .filter(({ name }) => name.toLowerCase().includes(query.trim().toLowerCase()))
                .map((plugin) => {
                  const attached = selected.some(({ id }) => plugin.id === id);
                  return (
                    <button
                      type="button"
                      key={plugin.id}
                      aria-pressed={attached}
                      disabled={attached || selected.length >= 12}
                      className="flex w-full items-center gap-2 rounded-md p-2 text-left hover:bg-zinc-800 disabled:opacity-60"
                      onClick={() => {
                        select(plugin);
                        setOpen(false);
                      }}
                    >
                      {plugin.app === "github" ? (
                        <GitHubIcon className="size-4" />
                      ) : (
                        <Plug className="size-4" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{plugin.name}</span>
                      <span className="text-xs text-zinc-400">
                        {attached ? "Attached" : "Connected"}
                      </span>
                    </button>
                  );
                })}
              {!plugins.some(({ name }) =>
                name.toLowerCase().includes(query.trim().toLowerCase()),
              ) && (
                <p className="p-2 text-zinc-400">
                  {query ? "No matching plugins." : "No connected plugins available for Chat."}
                </p>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

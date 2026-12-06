"use client";

import { useEffect, useState } from "react";

type Agent = {
  id: string;
  name: string;
  description: string;
  model: string | null;
  upstreamEnabled: boolean | null;
  selected: boolean;
  enabled: boolean;
};

type Catalog = { agents: Agent[]; discoveredAt: number | null };
const endpoint = "/api/mcp-hub/langdock";

async function fetchCatalog(method: "GET" | "POST" | "PATCH", signal?: AbortSignal, agent?: Pick<Agent,"id"|"selected"|"enabled">): Promise<Catalog> {
  const response = await fetch(endpoint, {
    method, signal, cache:"no-store",
    ...(agent ? { headers:{"Content-Type":"application/json"}, body:JSON.stringify(agent) } : {}),
  });
  if (!response.ok) throw new Error("Langdock returned HTTP " + response.status + ".");
  return response.json();
}

export default function AgentSettings() {
  const [catalog,setCatalog] = useState<Catalog>({agents:[],discoveredAt:null});
  const [status,setStatus] = useState("Checking Langdock access…");
  const [busy,setBusy] = useState(true);
  const [available,setAvailable] = useState(false);
  const [query,setQuery] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        setCatalog(await fetchCatalog("GET",controller.signal));
        setAvailable(true);
        setCatalog(await fetchCatalog("POST",controller.signal));
        setStatus("Discovery complete.");
      } catch {
        if (!controller.signal.aborted) setStatus("Live discovery is unavailable. Showing the last saved list when available.");
      } finally { if (!controller.signal.aborted) setBusy(false); }
    }
    void load();
    return () => controller.abort();
  }, []);

  async function refresh() {
    setBusy(true);
    setStatus("Discovering shared agents…");
    try {
      setCatalog(await fetchCatalog("POST"));
      setStatus("Discovery complete.");
    } catch { setStatus("Discovery failed. The last saved list is still shown."); }
    finally { setBusy(false); }
  }

  async function update(agent: Agent, selected: boolean, enabled: boolean) {
    setBusy(true);
    try {
      setCatalog(await fetchCatalog("PATCH",undefined,{id:agent.id,selected,enabled}));
      setStatus("Saved " + agent.name + ".");
    } catch { setStatus("Could not save that agent setting."); }
    finally { setBusy(false); }
  }

  const agents = catalog.agents.filter(agent => (
    agent.name+" "+agent.description+" "+agent.id
  ).toLowerCase().includes(query.trim().toLowerCase()));

  return <main className="min-h-screen bg-zinc-950 px-6 py-10 text-zinc-100">
    <section className="mx-auto max-w-3xl space-y-5">
      <a href="/app/settings/skills" className="text-sm text-zinc-400 hover:text-white">← Settings</a>
      <h1 className="text-3xl font-semibold">Company-managed agents</h1>
      <section className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-medium">Langdock</h2>
          <button disabled={busy || !available} onClick={() => void refresh()} type="button" className="rounded-lg bg-violet-300 px-4 py-2 text-sm font-medium text-zinc-950 disabled:opacity-50">Refresh discovery</button>
        </div>
        <p role="status" className="text-sm text-zinc-300">{status}</p>
        {available && <>
          <p className="text-sm text-zinc-400">Selections are saved for the pilot. Customer access and agent invocation are disabled.</p>
          {catalog.discoveredAt && <p className="text-xs text-zinc-400">Last discovered {new Date(catalog.discoveredAt).toLocaleString()}</p>}
          <label className="block text-sm">Search agents
            <input value={query} onChange={event => setQuery(event.target.value)} className="mt-1 block w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2" />
          </label>
          {!agents.length && !busy && <p className="text-sm text-zinc-400">No matching agents.</p>}
          <ul className="space-y-3">{agents.map(agent => <li key={agent.id} className="space-y-2 rounded-lg border border-zinc-800 p-4">
            <h3 className="font-semibold">{agent.name}</h3>
            <p className="break-words text-sm text-zinc-300">{agent.description || "No description supplied."}</p>
            <p className="break-all font-mono text-xs text-zinc-400">{agent.id}</p>
            <p className="text-xs text-zinc-400">Langdock status · {agent.upstreamEnabled === null ? "Unknown" : agent.upstreamEnabled ? "Enabled" : "Disabled"}{agent.model && " · " + agent.model}</p>
            <div className="flex flex-wrap gap-4 text-sm">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={agent.selected} disabled={busy}
                  aria-label={"Select " + agent.name}
                  onChange={event => void update(agent,event.target.checked,event.target.checked && agent.enabled)} />
                Select for Orba
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={agent.enabled} disabled={busy || !agent.selected || agent.upstreamEnabled!==true}
                  aria-label={"Enable " + agent.name + " in pilot catalog"}
                  onChange={event => void update(agent,true,event.target.checked)} />
                Enable in pilot catalog
              </label>
            </div>
          </li>)}</ul>
        </>}
      </section>
    </section>
  </main>;
}

"use client";

import { useEffect, useState } from "react";

type Usage = {
  dailyAttempts:number;
  dailyTaskLimit:number;
  monthlyReservedEuroCents:number;
  monthlyBudgetEuroCents:number;
};

export default function AgentSettings() {
  const [usage,setUsage] = useState<Usage>();
  const [status,setStatus] = useState("Checking configuration…");
  const [busy,setBusy] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    void fetch("/api/mcp-hub/langdock",{signal:abort.signal,cache:"no-store"})
      .then(async response => {
        if (!response.ok) {
          setStatus("Langdock discovery is unavailable for this account.");
          return;
        }
        const info = await response.json();
        setUsage(info.usage);
        setStatus("Connection configured. Agent availability has not been checked.");
      })
      .catch(() => { if (!abort.signal.aborted) setStatus("Could not check the connection."); });
    return () => abort.abort();
  }, []);

  async function discover() {
    setBusy(true);
    try {
      const response = await fetch("/api/mcp-hub/langdock",{method:"POST"});
      const info = await response.json();
      if (!response.ok) {
        setStatus("Discovery could not verify the configured agent (" + (info.code ?? response.status) + ").");
        return;
      }
      const state = info.enabled === false ? "disabled upstream" : info.enabled === true ? "enabled upstream" : "upstream enabled status unknown";
      setStatus(info.specialist.name + " matched the configured ID. " + state + ".");
    } catch { setStatus("Could not complete discovery."); }
    finally { setBusy(false); }
  }

  return <main className="min-h-screen bg-zinc-950 px-6 py-10 text-zinc-100">
    <section className="mx-auto max-w-2xl space-y-5">
      <a href="/app/settings/skills" className="text-sm text-zinc-400 hover:text-white">← Settings</a>
      <h1 className="text-3xl font-semibold">Company-managed agents</h1>
      <div className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900 p-5">
        <h2 className="text-lg font-medium">Langdock</h2>
        <p role="status" className="text-sm text-zinc-300">{status}</p>
        {usage && <>
          <dl className="space-y-2 text-sm text-zinc-300">
            <div><dt className="inline font-medium">Today’s attempts</dt> <dd className="inline">{usage.dailyAttempts} of {usage.dailyTaskLimit}</dd></div>
            <div><dt className="inline font-medium">Monthly reservations</dt> <dd className="inline">€{(usage.monthlyReservedEuroCents/100).toFixed(2)} of €{(usage.monthlyBudgetEuroCents/100).toFixed(2)}</dd></div>
          </dl>
          <button disabled={busy} onClick={() => void discover()} type="button" className="rounded-lg bg-violet-300 px-4 py-2 text-sm font-medium text-zinc-950 disabled:opacity-50">
            {busy ? "Checking…" : "Verify configured agent"}
          </button>
        </>}
      </div>
    </section>
  </main>;
}

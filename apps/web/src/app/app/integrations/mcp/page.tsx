"use client";
import { type FormEvent, useCallback, useEffect, useState } from "react";

type RemoteTool = { name: string; description?: string; digest: string; inputSchema: unknown };
type Connection = {
  id: string;
  endpoint: string;
  scope: string;
  enabled: boolean;
  disconnected: boolean;
  users: string[];
  agents: string[];
  tools: RemoteTool[];
  approvals: Record<string, { digest: string; cost: string }>;
};
type HubView = { connections: Connection[]; administrator: boolean; oauthConfigs: string[] };
const api = "/api/integrations/mcp";
const list = (value: FormDataEntryValue | null) =>
  String(value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
export default function McpHubPage() {
  const [view, setView] = useState<HubView>({
    connections: [],
    administrator: false,
    oauthConfigs: [],
  });
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [history, setHistory] = useState<unknown>(null);
  const load = useCallback(async () => {
    const response = await fetch(api, { cache: "no-store" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.code || "MCP_HUB_UNAVAILABLE");
    setView(data);
  }, []);
  useEffect(() => {
    load()
      .catch((e) => setError(e.message))
      .finally(() => setBusy(false));
  }, [load]);
  async function action(body: Record<string, unknown>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(api, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.code || "Request failed");
      if (result.authorizationUrl) {
        window.location.assign(result.authorizationUrl);
        return;
      }
      await load();
      setNotice("Saved. Access rules are checked again on every execution.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }
  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    void action({
      operation: "create",
      endpoint: f.get("endpoint"),
      credentialRef: f.get("credentialRef") || undefined,
      scope: f.get("scope"),
      users: list(f.get("users")),
      agents: list(f.get("agents")),
    });
  }
  async function showHistory(id: string) {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`${api}?action=history&connectionId=${encodeURIComponent(id)}`, {
        cache: "no-store",
      });
      const value = await response.json();
      if (!response.ok) throw new Error(value.code);
      setHistory(value);
    } catch (e) {
      setError(e instanceof Error ? e.message : "History unavailable");
    } finally {
      setBusy(false);
    }
  }
  const field = "block w-full rounded border border-slate-300 bg-white px-3 py-2 text-slate-950";
  const button =
    "rounded border border-slate-300 px-3 py-2 text-sm hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-40 disabled:cursor-not-allowed";
  return (
    <main className="min-h-screen bg-slate-50 px-4 py-10 text-slate-900">
      <div className="mx-auto max-w-5xl space-y-7">
        <header>
          <a href="/app" className="text-sm text-blue-700 underline">
            Back to Orba
          </a>
          <h1 className="mt-5 text-3xl font-semibold">MCP connections</h1>
          <a
            href="/app/integrations/marketplace"
            className="mt-3 inline-flex text-sm text-blue-300 hover:underline"
          >
            Browse connector marketplace
          </a>
          <p className="mt-2 max-w-3xl text-slate-600">
            Connect approved external services. Credentials remain server-side; tools become
            available only after administrator review and explicit user and agent grants.
          </p>
        </header>
        <div className="border-l-4 border-amber-500 bg-amber-50 p-4 text-sm">
          Paid and unknown-cost tool execution is blocked. This interface does not authorize video
          generation or purchase credits.
        </div>
        {error && (
          <p role="alert" className="rounded border border-red-300 bg-red-50 p-4">
            {error === "MCP_HUB_DISABLED"
              ? "The MCP Hub is not enabled on this deployment. An operator must provision its private configuration and encrypted store first."
              : error === "UNAUTHENTICATED"
                ? "Sign in to Orba to manage connections."
                : error}
          </p>
        )}
        {notice && <output className="block text-green-800">{notice}</output>}
        <section className="rounded border border-slate-200 bg-white p-5">
          <h2 className="text-xl font-medium">New connection</h2>
          <form onSubmit={connect} className="mt-4 grid gap-4 sm:grid-cols-2">
            <label className="sm:col-span-2">
              Server URL
              <input
                name="endpoint"
                type="url"
                required
                placeholder="https://provider.example/mcp"
                className={field}
              />
            </label>
            <label>
              Credential reference
              <input
                name="credentialRef"
                placeholder="Existing secure reference; not the key"
                className={field}
              />
            </label>
            <label>
              Visibility
              <select name="scope" className={field}>
                <option value="personal">Personal</option>
                {view.administrator && <option value="organization">Organization</option>}
              </select>
            </label>
            <label>
              Allowed agent IDs
              <input name="agents" required placeholder="orba-web-chat" className={field} />
              <span className="text-xs text-slate-500">Comma-separated; no wildcard grants.</span>
            </label>
            <label>
              Allowed organizational user IDs
              <input name="users" className={field} />
              <span className="text-xs text-slate-500">
                Personal connections remain owner-only.
              </span>
            </label>
            <button
              disabled={busy}
              className={`${button} bg-slate-900 text-white hover:bg-slate-800 sm:col-span-2`}
            >
              Create connection
            </button>
          </form>
        </section>
        {view.oauthConfigs.length > 0 && (
          <section className="rounded border bg-white p-5">
            <h2 className="text-xl font-medium">Authorize with OAuth</h2>
            <form
              className="mt-4 flex flex-wrap gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                const f = new FormData(event.currentTarget);
                void action({
                  operation: "oauth-start",
                  configId: f.get("configId"),
                  credentialRef: f.get("credentialRef"),
                });
              }}
            >
              <label>
                Provider
                <select name="configId" className={field}>
                  {view.oauthConfigs.map((id) => (
                    <option key={id}>{id}</option>
                  ))}
                </select>
              </label>
              <label>
                Credential reference
                <input name="credentialRef" required className={field} />
              </label>
              <button className={button} disabled={busy}>
                Continue to provider
              </button>
            </form>
            <p className="mt-2 text-sm text-slate-500">
              After consent, create a connection using this reference.
            </p>
          </section>
        )}
        <section aria-busy={busy}>
          <h2 className="text-xl font-medium">Connections</h2>
          {busy && <output className="mt-3 block">Loading…</output>}
          {!busy && !view.connections.length && (
            <p className="mt-3 text-slate-500">No connections available to your account.</p>
          )}
          <div className="mt-4 space-y-4">
            {view.connections.map((c) => (
              <article key={c.id} className="rounded border bg-white p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="break-all font-medium">{c.endpoint}</h3>
                    <p className="mt-1 text-sm text-slate-500">
                      {c.scope} ·{" "}
                      {c.disconnected ? "Disconnected" : c.enabled ? "Enabled" : "Disabled"}
                    </p>
                    <p className="mt-1 break-all text-xs text-slate-500">{c.id}</p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      className={button}
                      disabled={busy || !c.enabled || c.disconnected}
                      onClick={() => void action({ operation: "discover", connectionId: c.id })}
                    >
                      Discover tools
                    </button>
                    <button
                      className={button}
                      disabled={busy || c.disconnected}
                      onClick={() =>
                        void action({
                          operation: "state",
                          connectionId: c.id,
                          state: c.enabled ? "disabled" : "enabled",
                        })
                      }
                    >
                      {c.enabled ? "Disable" : "Enable"}
                    </button>
                    <button
                      className={button}
                      disabled={busy || c.disconnected}
                      onClick={() => {
                        if (
                          window.confirm(
                            "Disconnect this integration? Its grants and tool approvals can no longer be used; reconnecting requires a new connection.",
                          )
                        )
                          void action({
                            operation: "state",
                            connectionId: c.id,
                            state: "disconnected",
                          });
                      }}
                    >
                      Disconnect
                    </button>
                    <button
                      className={button}
                      disabled={busy}
                      onClick={() => void showHistory(c.id)}
                    >
                      History
                    </button>
                  </div>
                </div>
                <details className="mt-4">
                  <summary className="cursor-pointer text-sm">User and agent grants</summary>
                  <form
                    className="mt-3 grid gap-3 sm:grid-cols-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const f = new FormData(e.currentTarget);
                      void action({
                        operation: "grants",
                        connectionId: c.id,
                        users: list(f.get("users")),
                        agents: list(f.get("agents")),
                      });
                    }}
                  >
                    <label>
                      User IDs
                      <input name="users" defaultValue={c.users.join(", ")} className={field} />
                    </label>
                    <label>
                      Agent IDs
                      <input name="agents" defaultValue={c.agents.join(", ")} className={field} />
                    </label>
                    <button className={button} disabled={busy || c.disconnected}>
                      Save grants
                    </button>
                  </form>
                </details>
                <ul className="mt-4 divide-y">
                  {c.tools.map((t) => (
                    <li key={t.name} className="py-4">
                      <div className="flex flex-wrap justify-between gap-2">
                        <strong className="break-all font-medium">{t.name}</strong>
                        <span className="text-sm text-slate-500">
                          {c.approvals[t.name]?.digest === t.digest
                            ? `Approved · ${c.approvals[t.name].cost}`
                            : "Not approved"}
                        </span>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words text-sm text-slate-600">
                        {t.description}
                      </p>
                      <details className="mt-2 text-xs">
                        <summary className="cursor-pointer">
                          Review input schema and fingerprint
                        </summary>
                        <pre className="mt-2 overflow-auto bg-slate-50 p-3">
                          {JSON.stringify(t.inputSchema, null, 2)}
                        </pre>
                        <p className="break-all">{t.digest}</p>
                      </details>
                      {view.administrator && (
                        <button
                          className={`${button} mt-3`}
                          disabled={busy || c.disconnected}
                          onClick={() => {
                            if (
                              window.confirm(
                                "Have you independently verified this exact tool is non-billable? Do not rely on the server's description alone.",
                              )
                            )
                              void action({
                                operation: "approve",
                                connectionId: c.id,
                                tool: t.name,
                                digest: t.digest,
                                cost: "non-billable",
                              });
                          }}
                        >
                          Approve as non-billable
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </article>
            ))}
          </div>
        </section>
        {history !== null && (
          <section className="rounded border bg-white p-5">
            <div className="flex justify-between">
              <h2 className="text-xl font-medium">Execution history and audit</h2>
              <button className={button} onClick={() => setHistory(null)}>
                Close
              </button>
            </div>
            <pre className="mt-4 max-h-96 overflow-auto text-xs">
              {JSON.stringify(history, null, 2)}
            </pre>
          </section>
        )}
      </div>
    </main>
  );
}

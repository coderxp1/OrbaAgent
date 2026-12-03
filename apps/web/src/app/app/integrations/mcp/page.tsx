"use client";

import { McpSettingsView } from "@/components/SettingsViews";
import { ArrowLeft } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";

type RemoteTool = { name: string; description?: string; digest: string; inputSchema: unknown };
type Connection = {
  id: string;
  endpoint: string;
  scope: string;
  enabled: boolean;
  disconnected: boolean;
  disabledTools?: string[];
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
  const [authentication, setAuthentication] = useState("none");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [history, setHistory] = useState<unknown>(null);
  const heygenConnected = view.connections.some(({ endpoint, enabled, disconnected }) =>
    /^https:\/\/mcp\.heygen\.com\/mcp\/v1\/?$/.test(endpoint) && enabled && !disconnected,
  );
  const load = useCallback(async () => {
    const response = await fetch(api, { cache: "no-store" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.code || "MCP_HUB_UNAVAILABLE");
    setView(data);
  }, []);
  useEffect(() => {
    const oauth = new URLSearchParams(window.location.search).get("oauth");
    if (oauth === "connected") setNotice("Account connected. Review the discovered tools below.");
    if (oauth === "discovery")
      setNotice("Account connected. Select Test connection to retry tool discovery.");
    switch (oauth) {
      case "session": setError("Sign in to Orba again before connecting your account."); break;
      case "denied": setError("The provider declined or canceled authorization."); break;
      case "provider": setError("The provider returned an authorization error before connecting your account."); break;
      case "state": setError("This authorization attempt expired or belongs to a different Orba session. Start a new connection."); break;
      case "exchange": setError("The provider did not accept the authorization code. Your account was not connected."); break;
      case "failed": setError("Orba could not complete the connection."); break;
    }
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
      if (body.operation === "oauth-start") {
        throw new Error("Orba did not receive an authorization link.");
      }
      await load();
      setNotice(
        typeof result.discovered === "number"
          ? `Connection tested. Found ${result.discovered} tools.`
          : result.discoveryError
            ? "Connection saved. Discovery failed. Check the server URL and credentials, then test again."
            : body.operation === "discover" && Array.isArray(result.tools)
              ? `Connection tested. Found ${result.tools.length} tools.`
              : "Saved. Access rules are checked again on every execution.",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }
  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const f = new FormData(form);
    const hasSecret = authentication === "bearer" || authentication === "api-key";
    const secret = hasSecret ? f.get("secret") : undefined;
    const secretInput = form.elements.namedItem("secret");
    if (secretInput instanceof HTMLInputElement) secretInput.value = "";
    void action({
      operation: "create",
      endpoint: f.get("endpoint"),
      credentialRef:
        authentication === "reference" ? f.get("credentialRef") || undefined : undefined,
      authentication: hasSecret ? authentication : undefined,
      secret,
      discover: true,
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
  const field = "block w-full rounded border border-zinc-700 bg-[#19191b] px-3 py-2 text-zinc-100";
  const button =
    "rounded border border-zinc-700 px-3 py-2 text-sm hover:bg-zinc-800 focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-40 disabled:cursor-not-allowed";
  return (
    <main className="min-h-screen scheme-dark bg-[#111112] px-4 py-10 text-zinc-100">
      <div className="mx-auto max-w-5xl space-y-7">
        <header>
          <a
            href="/app"
            aria-label="Back to Orba"
            className="inline-flex items-center gap-3 text-zinc-400 hover:text-white"
          >
            <ArrowLeft size={16} aria-hidden="true" />
            <img
              src="/brand/orba-logo.webp"
              width={96}
              height={35}
              className="h-9 w-auto"
              alt="Orba"
            />
          </a>
          <h1 className="mt-5 text-3xl font-semibold tracking-tight">Orba MCP</h1>
          <a
            href="/app/integrations/marketplace"
            className="mt-3 inline-flex text-sm text-blue-300 hover:underline"
          >
            Browse Orba Connectors
          </a>
          <p className="mt-2 max-w-3xl text-zinc-300">
            Connect an MCP client to read your Orba projects, or manage approved external servers
            that your Orba agents can use.
          </p>
        </header>
        <McpSettingsView showHeading={false} />
        <h2 className="text-2xl font-semibold tracking-tight">External servers</h2>
        <div className="border-l-4 border-amber-500 bg-amber-950/40 p-4 text-amber-200 text-sm">
          Paid and unknown-cost tool execution is blocked. This interface does not authorize video
          generation or purchase credits.
        </div>
        {error && (
          <p
            role="alert"
            className="rounded border border-red-900/60 bg-red-950/40 text-red-200 p-4"
          >
            {error === "MCP_HUB_DISABLED"
              ? "The MCP Hub is not enabled on this deployment. An operator must provision its private configuration and encrypted store first."
              : error === "UNAUTHENTICATED"
                ? "Sign in to Orba to manage connections."
                : error}
          </p>
        )}
        {notice && <output className="block text-emerald-300">{notice}</output>}
        <section className="rounded-xl border border-zinc-800 bg-[#19191b] p-5">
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
              Authentication
              <select
                value={authentication}
                onChange={(event) => setAuthentication(event.target.value)}
                className={field}
              >
                <option value="none">None</option>
                <option value="api-key">API key</option>
                <option value="bearer">Bearer token</option>
                <option value="reference">Saved credential</option>
              </select>
            </label>
            {authentication === "reference" && (
              <label>
                Credential reference
                <input name="credentialRef" required className={field} />
              </label>
            )}
            {(authentication === "api-key" || authentication === "bearer") && (
              <label>
                {authentication === "api-key" ? "API key" : "Bearer token"}
                <input
                  name="secret"
                  type="password"
                  required
                  autoComplete="off"
                  className={field}
                />
              </label>
            )}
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
              <span className="text-xs text-zinc-400">Comma-separated; no wildcard grants.</span>
            </label>
            <label>
              Allowed organizational user IDs
              <input name="users" className={field} />
              <span className="text-xs text-zinc-400">Personal connections remain owner-only.</span>
            </label>
            <button
              disabled={busy}
              className={`${button} bg-zinc-800 text-white hover:bg-zinc-700 sm:col-span-2`}
            >
              Create connection
            </button>
          </form>
        </section>
        {view.oauthConfigs.includes("HeyGen") && (
          <section className="rounded-xl border border-zinc-800 bg-[#19191b] p-5">
            <h2 className="text-xl font-medium">HeyGen</h2>
            {heygenConnected ? <p role="status">HeyGen connected</p> : (
              <button type="button" className={button} disabled={busy}
                onClick={() => void action({ operation: "oauth-start", configId: "HeyGen" })}>
                Connect HeyGen
              </button>
            )}
          </section>
        )}
        {view.oauthConfigs.length > 0 && (
          <section className="rounded-xl border border-zinc-800 bg-[#19191b] p-5">
            <h2 className="text-xl font-medium">Authorize with OAuth</h2>
            <form
              className="mt-4 flex flex-wrap gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                const f = new FormData(event.currentTarget);
                void action({
                  operation: "oauth-start",
                  configId: f.get("configId"),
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
              <button className={button} disabled={busy}>
                Continue to provider
              </button>
            </form>
            <p className="mt-2 text-sm text-zinc-400">
              Orba creates a personal connection after you authorize the provider.
            </p>
          </section>
        )}
        <section aria-busy={busy}>
          <h2 className="text-xl font-medium">Connections</h2>
          {busy && <output className="mt-3 block">Loading…</output>}
          {!busy && !view.connections.length && (
            <p className="mt-3 text-zinc-400">No connections available to your account.</p>
          )}
          <div className="mt-4 space-y-4">
            {view.connections.map((c) => (
              <article key={c.id} className="rounded-xl border border-zinc-800 bg-[#19191b] p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="break-all font-medium">{c.endpoint}</h3>
                    <p className="mt-1 text-sm text-zinc-400">
                      {c.scope} ·{" "}
                      {c.disconnected ? "Disconnected" : c.enabled ? "Enabled" : "Disabled"}
                    </p>
                    <p className="mt-1 break-all text-xs text-zinc-400">{c.id}</p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      className={button}
                      disabled={busy || !c.enabled || c.disconnected}
                      onClick={() => void action({ operation: "discover", connectionId: c.id })}
                    >
                      Test connection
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
                <ul className="mt-4 divide-y divide-zinc-800">
                  {c.tools.map((t) => (
                    <li key={t.name} className="py-4">
                      <div className="flex flex-wrap justify-between gap-2">
                        <strong className="break-all font-medium">{t.name}</strong>
                        <span className="text-sm text-zinc-400">
                          {c.disabledTools?.includes(t.name)
                            ? "Disabled"
                            : c.approvals[t.name]?.digest === t.digest
                              ? `Approved · ${c.approvals[t.name].cost}`
                              : "Needs approval"}
                        </span>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words text-sm text-zinc-300">
                        {t.description}
                      </p>
                      <details className="mt-2 text-xs">
                        <summary className="cursor-pointer">
                          Review input schema and fingerprint
                        </summary>
                        <pre className="mt-2 overflow-auto bg-[#111112] p-3">
                          {JSON.stringify(t.inputSchema, null, 2)}
                        </pre>
                        <p className="break-all">{t.digest}</p>
                      </details>
                      <button
                        className={`${button} mt-3 mr-2`}
                        disabled={busy || c.disconnected}
                        onClick={() =>
                          void action({
                            operation: "tool-state",
                            connectionId: c.id,
                            tool: t.name,
                            enabled: c.disabledTools?.includes(t.name) === true,
                          })
                        }
                      >
                        {c.disabledTools?.includes(t.name) ? "Enable tool" : "Disable tool"}
                      </button>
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
          <section className="rounded-xl border border-zinc-800 bg-[#19191b] p-5">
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

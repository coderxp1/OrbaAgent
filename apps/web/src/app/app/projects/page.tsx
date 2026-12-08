"use client";
import { WebsiteProjects } from "@/components/WebsiteProjects";
import { useCallback, useEffect, useState } from "react";
interface Project {
  id: string;
  title: string;
  status: string;
  updatedAt: number;
}
interface Details {
  project: Project;
  tasks: {
    id: string;
    status: string;
    criteria: { id: string; description: string; required: boolean }[];
    evidenceCount: number;
  }[];
  executions: { id: string; status: string; operation: string; attempt: number }[];
  artifacts: {
    id: string;
    status: string;
    mediaType: string;
    bytes: number;
    sha256: string;
    url: string | null;
  }[];
  approvals: { id: string; status: string; version: number; tool: string; action: string }[];
  jobs?: { intentId: string; status: string; providerJobId: string | null; tool: string }[];
  /** Narrated projects only: outcome of the local compose step on the last sync. */
  compose?: {
    outcome: string;
    reason?: string;
    errorCode?: string;
    attempt?: number;
    detail?: string;
    durationSeconds?: number;
  };
}
const VIDEO_TOOL = "moneyprinterturbo";
const VOICE_TOOL = "orba-voice";
const stateLabel = (state: string) => state.replaceAll("_", " ");
const ACTIVE_JOB = ["pending", "claimed", "submitted"];
const NARRATED_PREFIX = "narrated-";
const composeLabel = (c: NonNullable<Details["compose"]>) => {
  switch (c.outcome) {
    case "not_ready":
      return c.reason === "DIALOGUE_NOT_VERIFIED"
        ? "Waiting for the approved dialogue to be verified."
        : "Waiting for the approved footage to be verified.";
    case "composed":
      return `Narrated video composed (${(c.durationSeconds ?? 0).toFixed(1)} s) and verified.`;
    case "already_done":
      return "Narrated video is complete.";
    case "failed":
      return `Compose attempt ${c.attempt ?? "?"} failed (${c.errorCode ?? "unknown"}); it will be retried on the next check.`;
    case "exhausted":
      return `Compose failed after the allowed attempts (${c.errorCode ?? "unknown"}). The project stays incomplete; no video was produced.`;
    default:
      return `Compose could not run: ${c.detail ?? c.outcome}.`;
  }
};
async function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
async function failureMessage(response: Response, fallback: string): Promise<string> {
  if (response.status === 401) return "Sign in to continue.";
  if (response.status === 403) return "This browser session is not allowed to change projects.";
  if (response.status === 404) return "Project not found or not owned by this account.";
  try {
    const data = (await response.json()) as { code?: string; error?: string };
    if (data.code === "VIDEO_UNAVAILABLE" || data.code === "VIDEO_MISCONFIGURED")
      return "Video generation is not enabled on this deployment.";
    if (data.code === "VOICE_UNAVAILABLE" || data.code === "VOICE_MISCONFIGURED")
      return "Orba Voice is not enabled on this deployment.";
    if (data.code === "SPEAKER_NOT_RIGHTS_CLEARED")
      return "Each line must name a rights-cleared voice (for example billionaire or maid).";
    if (data.code === "REQUEST_BINDING_MISMATCH")
      return "The stored request no longer matches what was approved; nothing was sent.";
    if (response.status === 409)
      return `Refused: ${stateLabel(String(data.code ?? "conflict"))}. Reload and try again.`;
    if (response.status === 400) return `Rejected: ${data.error ?? "invalid input"}.`;
  } catch {
    // non-JSON failure body
  }
  return fallback;
}
function NewVideoForm({ onCreated }: { onCreated: (projectId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState("");
  const [script, setScript] = useState("");
  const [aspect, setAspect] = useState<"9:16" | "16:9" | "1:1">("9:16");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      const response = await postJson("/api/projects/video", { subject, script, aspect });
      if (!response.ok) {
        setMessage(await failureMessage(response, "The video request could not be saved."));
        return;
      }
      const data = (await response.json()) as { projectId: string };
      setSubject("");
      setScript("");
      setOpen(false);
      onCreated(data.projectId);
    } catch {
      setMessage("The video request could not be saved.");
    } finally {
      setBusy(false);
    }
  };
  if (!open)
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mb-4 w-full rounded-md border border-dashed border-zinc-600 px-3 py-2 text-sm hover:bg-zinc-800 focus-visible:outline focus-visible:outline-2"
      >
        New video request
      </button>
    );
  return (
    <form
      onSubmit={submit}
      aria-label="New video request"
      className="mb-4 space-y-3 rounded-md border border-zinc-700 p-3 text-sm"
    >
      <label className="block">
        <span className="text-zinc-400">Subject</span>
        <input
          required
          maxLength={200}
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
        />
      </label>
      <label className="block">
        <span className="text-zinc-400">
          Script (shown as subtitles; no speech voice is cleared yet)
        </span>
        <textarea
          required
          minLength={20}
          maxLength={4000}
          rows={5}
          value={script}
          onChange={(e) => setScript(e.target.value)}
          className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
        />
      </label>
      <label className="block">
        <span className="text-zinc-400">Aspect</span>
        <select
          value={aspect}
          onChange={(e) => setAspect(e.target.value as typeof aspect)}
          className="mt-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
        >
          <option value="9:16">Portrait 9:16</option>
          <option value="16:9">Landscape 16:9</option>
          <option value="1:1">Square 1:1</option>
        </select>
      </label>
      <p className="text-xs text-zinc-500">
        Footage, music and fonts come only from the rights-cleared library. Nothing is sent to the
        renderer until you approve the request.
      </p>
      {message && (
        <p role="alert" className="text-amber-200">
          {message}
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={busy}
          className="rounded-md border border-zinc-500 px-3 py-1 hover:bg-zinc-800 disabled:opacity-50 focus-visible:outline focus-visible:outline-2"
        >
          {busy ? "Saving…" : "Save request"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => setOpen(false)}
          className="rounded-md border border-zinc-800 px-3 py-1 hover:bg-zinc-800 focus-visible:outline focus-visible:outline-2"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
/** Parse "speaker: text" lines; blank lines are ignored. Speakers are validated server-side
 * against the rights manifest, so this only shapes the request. */
function parseDialogueScript(script: string): { speaker: string; text: string }[] {
  return script
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const match = /^([A-Za-z][A-Za-z0-9_-]{0,63})\s*:\s*(.+)$/.exec(line);
      return match
        ? { speaker: match[1].toLowerCase(), text: match[2] }
        : { speaker: "", text: line };
    });
}

function NewDialogueForm({ onCreated }: { onCreated: (projectId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [script, setScript] = useState("");
  const [pauseMs, setPauseMs] = useState(350);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const lines = parseDialogueScript(script);
    if (lines.length === 0 || lines.some((l) => l.speaker === "")) {
      setMessage("Write one line per turn as `speaker: text`, e.g. `billionaire: You are late.`");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const response = await postJson("/api/projects/dialogue", { title, lines, pauseMs });
      if (!response.ok) {
        setMessage(await failureMessage(response, "The dialogue request could not be saved."));
        return;
      }
      const created = (await response.json()) as { projectId: string };
      setOpen(false);
      setTitle("");
      setScript("");
      onCreated(created.projectId);
    } catch {
      setMessage("The dialogue request could not be saved.");
    } finally {
      setBusy(false);
    }
  };
  if (!open)
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mb-4 w-full rounded-md border border-dashed border-zinc-600 px-3 py-2 text-sm hover:bg-zinc-800 focus-visible:outline focus-visible:outline-2"
      >
        New dialogue (Orba Voice)
      </button>
    );
  return (
    <form
      onSubmit={submit}
      aria-label="New dialogue request"
      className="mb-4 space-y-3 rounded-md border border-zinc-700 p-3 text-sm"
    >
      <label className="block">
        <span className="text-zinc-400">Title</span>
        <input
          required
          maxLength={200}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
        />
      </label>
      <label className="block">
        <span className="text-zinc-400">Lines, one per turn as `speaker: text`</span>
        <textarea
          required
          maxLength={8000}
          rows={6}
          value={script}
          onChange={(e) => setScript(e.target.value)}
          placeholder={"billionaire: You are late. Again.\nmaid: The traffic, sir."}
          className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono"
        />
      </label>
      <label className="block">
        <span className="text-zinc-400">Pause between lines (ms)</span>
        <input
          type="number"
          min={0}
          max={5000}
          step={50}
          value={pauseMs}
          onChange={(e) => setPauseMs(Number(e.target.value))}
          className="mt-1 w-32 rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
        />
      </label>
      <p className="text-xs text-zinc-500">
        Voices are synthetic presets from the rights-cleared library (no real person is cloned).
        Nothing is sent to Orba Voice until you approve the request.
      </p>
      {message && (
        <p role="alert" className="text-amber-200">
          {message}
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={busy}
          className="rounded-md border border-zinc-500 px-3 py-1 hover:bg-zinc-800 disabled:opacity-50 focus-visible:outline focus-visible:outline-2"
        >
          {busy ? "Saving…" : "Save request"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => setOpen(false)}
          className="rounded-md border border-zinc-800 px-3 py-1 hover:bg-zinc-800 focus-visible:outline focus-visible:outline-2"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
function NewNarratedForm({ onCreated }: { onCreated: (projectId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [script, setScript] = useState("");
  const [pauseMs, setPauseMs] = useState(350);
  const [aspect, setAspect] = useState<"9:16" | "16:9" | "1:1">("9:16");
  const [subtitles, setSubtitles] = useState(true);
  const [music, setMusic] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const lines = parseDialogueScript(script);
    if (lines.length === 0 || lines.some((l) => l.speaker === "")) {
      setMessage("Write one line per turn as `speaker: text`, e.g. `billionaire: You are late.`");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const response = await postJson("/api/projects/narrated", {
        title,
        lines,
        pauseMs,
        aspect,
        subtitles,
        music,
      });
      if (!response.ok) {
        setMessage(
          await failureMessage(response, "The narrated video request could not be saved."),
        );
        return;
      }
      const created = (await response.json()) as { projectId: string };
      setOpen(false);
      setTitle("");
      setScript("");
      onCreated(created.projectId);
    } catch {
      setMessage("The narrated video request could not be saved.");
    } finally {
      setBusy(false);
    }
  };
  if (!open)
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mb-4 w-full rounded-md border border-dashed border-zinc-600 px-3 py-2 text-sm hover:bg-zinc-800 focus-visible:outline focus-visible:outline-2"
      >
        New narrated video (Orba Voice + footage)
      </button>
    );
  return (
    <form
      onSubmit={submit}
      aria-label="New narrated video request"
      className="mb-4 space-y-3 rounded-md border border-zinc-700 p-3 text-sm"
    >
      <label className="block">
        <span className="text-zinc-400">Title</span>
        <input
          required
          maxLength={200}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
        />
      </label>
      <label className="block">
        <span className="text-zinc-400">Lines, one per turn as `speaker: text`</span>
        <textarea
          required
          maxLength={8000}
          rows={6}
          value={script}
          onChange={(e) => setScript(e.target.value)}
          placeholder={"billionaire: You are late. Again.\nmaid: The traffic, sir."}
          className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono"
        />
      </label>
      <div className="flex flex-wrap gap-4">
        <label className="block">
          <span className="text-zinc-400">Pause between lines (ms)</span>
          <input
            type="number"
            min={0}
            max={5000}
            step={50}
            value={pauseMs}
            onChange={(e) => setPauseMs(Number(e.target.value))}
            className="mt-1 w-32 rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
          />
        </label>
        <label className="block">
          <span className="text-zinc-400">Aspect</span>
          <select
            value={aspect}
            onChange={(e) => setAspect(e.target.value as typeof aspect)}
            className="mt-1 block rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
          >
            <option value="9:16">9:16 (portrait)</option>
            <option value="16:9">16:9 (landscape)</option>
            <option value="1:1">1:1 (square)</option>
          </select>
        </label>
      </div>
      <div className="flex flex-wrap gap-4">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={subtitles}
            onChange={(e) => setSubtitles(e.target.checked)}
          />
          <span className="text-zinc-400">Burn in subtitles from the dialogue timeline</span>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={music} onChange={(e) => setMusic(e.target.checked)} />
          <span className="text-zinc-400">Quiet rights-cleared background music</span>
        </label>
      </div>
      <p className="text-xs text-zinc-500">
        Two approvals follow: one for the dialogue (Orba Voice) and one for the footage bed
        (MoneyPrinterTurbo). The narrated video is composed locally only after both results are
        verified; a failed composition never produces a completed project.
      </p>
      {message && (
        <p role="alert" className="text-amber-200">
          {message}
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={busy}
          className="rounded-md border border-zinc-500 px-3 py-1 hover:bg-zinc-800 disabled:opacity-50 focus-visible:outline focus-visible:outline-2"
        >
          {busy ? "Saving…" : "Save request"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => setOpen(false)}
          className="rounded-md border border-zinc-800 px-3 py-1 hover:bg-zinc-800 focus-visible:outline focus-visible:outline-2"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
export default function ProjectsPage() {
  const [offset, setOffset] = useState(0);
  const [projects, setProjects] = useState<Project[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Details | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [acting, setActing] = useState(false);
  const [actionMessage, setActionMessage] = useState("");
  const reload = useCallback(() => setRefresh((v) => v + 1), []);
  const decide = useCallback(
    async (projectId: string, approvalId: string, version: number, decision: string) => {
      setActing(true);
      setActionMessage("");
      try {
        const response = await postJson(
          `/api/projects/${encodeURIComponent(projectId)}/approvals/${encodeURIComponent(approvalId)}`,
          { decision, expectedVersion: version },
        );
        if (!response.ok) {
          setActionMessage(await failureMessage(response, "The decision could not be recorded."));
          return;
        }
        const data = (await response.json()) as { dispatch?: { outcome: string } };
        setActionMessage(
          decision === "approved"
            ? data.dispatch?.outcome === "submitted"
              ? "Approved and submitted to the renderer."
              : `Approved; submission outcome: ${stateLabel(data.dispatch?.outcome ?? "unknown")}.`
            : "Request rejected. Nothing was sent.",
        );
        reload();
      } catch {
        setActionMessage("The decision could not be recorded.");
      } finally {
        setActing(false);
      }
    },
    [reload],
  );
  const checkProgress = useCallback(async (projectId: string) => {
    setActing(true);
    setActionMessage("");
    try {
      const response = await postJson(`/api/projects/${encodeURIComponent(projectId)}/sync`, {});
      if (!response.ok)
        setActionMessage(await failureMessage(response, "Progress could not be checked."));
      else setDetail((await response.json()) as Details);
    } catch {
      setActionMessage("Progress could not be checked.");
    } finally {
      setActing(false);
    }
  }, []);
  useEffect(() => {
    const query = new URL(window.location.href).searchParams.get("project");
    if (query) setSelected(query);
  }, []);
  useEffect(() => {
    let stopped = false;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    (async () => {
      try {
        const response = await fetch(`/api/projects?limit=20&offset=${offset}&refresh=${refresh}`, {
          signal: controller.signal,
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!response.ok)
          throw new Error(
            response.status === 401
              ? "Sign in to view your projects."
              : response.status === 503
                ? "Durable Projects are not enabled or the database is unavailable."
                : "Projects could not be loaded.",
          );
        const data = await response.json();
        if (!stopped) setProjects(data.projects);
      } catch (e) {
        if (!stopped && !controller.signal.aborted) {
          setProjects([]);
          setError(e instanceof Error ? e.message : "Projects could not be loaded.");
        }
      } finally {
        if (!stopped) setLoading(false);
      }
    })();
    return () => {
      stopped = true;
      controller.abort();
    };
  }, [refresh, offset]);
  useEffect(() => {
    if (!selected) {
      setDetail(null);
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    setDetail(null);
    setError("");
    let useSync = false;
    const load = async () => {
      try {
        const url = `/api/projects/${encodeURIComponent(selected)}${useSync ? "/sync" : `?refresh=${refresh}`}`;
        const response = await fetch(url, {
          method: useSync ? "POST" : "GET",
          signal: controller.signal,
          credentials: "same-origin",
          cache: "no-store",
          headers: useSync ? { "content-type": "application/json" } : undefined,
          body: useSync ? "{}" : undefined,
        });
        if (!response.ok)
          throw new Error(
            response.status === 404
              ? "Project not found or not owned by this account."
              : "Project status is unavailable.",
          );
        const data: Details = await response.json();
        if (stopped) return;
        setDetail(data);
        // Owner-driven progress: while a video job is open, the next poll reconciles via sync.
        useSync =
          (data.jobs ?? []).some(
            (j) =>
              (j.tool === VIDEO_TOOL || j.tool === VOICE_TOOL) && ACTIVE_JOB.includes(j.status),
          ) ||
          // Narrated projects also need the owner-driven compose step once both legs are verified.
          (data.project.id.startsWith(NARRATED_PREFIX) &&
            data.project.status === "active" &&
            data.approvals.every((a) => a.status !== "pending"));
        if (
          ["active", "draft"].includes(data.project.status) ||
          data.executions.some((e) =>
            ["running", "queued", "cancel_requested", "unknown"].includes(e.status),
          )
        )
          timer = setTimeout(load, 5000);
      } catch (e) {
        if (!stopped && !controller.signal.aborted) {
          setDetail(null);
          setError(e instanceof Error ? e.message : "Project status is unavailable.");
        }
      }
    };
    load();
    return () => {
      stopped = true;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [selected, refresh]);
  return (
    <main className="min-h-screen bg-[#141414] text-zinc-100 p-4 md:p-8">
      <header className="mx-auto max-w-6xl flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800 pb-5">
        <div>
          <a
            href="/app"
            className="text-sm text-zinc-400 underline focus-visible:outline focus-visible:outline-2"
          >
            Back to Orba chat
          </a>
          <h1 className="mt-3 text-2xl font-semibold">Projects</h1>
          <p className="mt-1 text-sm text-zinc-400">
            Persistent outcomes, execution status and verified artifacts.
          </p>
        </div>
        <button
          type="button"
          onClick={reload}
          disabled={loading}
          className="rounded-md border border-zinc-600 px-4 py-2 hover:bg-zinc-800 disabled:opacity-50 focus-visible:outline focus-visible:outline-2"
        >
          {loading ? "Loading…" : "Refresh"}
        </button>
      </header>
      <WebsiteProjects />
      <div className="mx-auto max-w-6xl mt-6">
        {error && (
          <p
            role="alert"
            className="mb-5 rounded-md border border-amber-900 bg-amber-950/30 p-4 text-amber-100"
          >
            {error}{" "}
            <a href="/login" className="underline">
              Account access
            </a>
          </p>
        )}
        <div className="grid gap-6 md:grid-cols-[280px_minmax(0,1fr)]">
          <nav aria-label="Owned projects" className="min-w-0">
            <h2 className="mb-3 text-sm font-medium text-zinc-400">Your projects</h2>
            <NewVideoForm
              onCreated={(id) => {
                setOffset(0);
                setSelected(id);
                reload();
              }}
            />
            <NewDialogueForm
              onCreated={(id) => {
                setOffset(0);
                setSelected(id);
                reload();
              }}
            />
            <NewNarratedForm
              onCreated={(id) => {
                setOffset(0);
                setSelected(id);
                reload();
              }}
            />
            {loading && <output>Loading project list…</output>}
            {!loading && !error && projects.length === 0 && (
              <p className="text-sm text-zinc-400">
                No persistent projects yet. Verified image captures appear here when persistence is
                enabled.
              </p>
            )}
            <ul className="space-y-2">
              {projects.map((project) => (
                <li key={project.id}>
                  <button
                    type="button"
                    aria-pressed={selected === project.id}
                    onClick={() => setSelected(project.id)}
                    className={`w-full rounded-md border p-3 text-left break-words hover:bg-zinc-800 focus-visible:outline focus-visible:outline-2 ${selected === project.id ? "border-zinc-400 bg-zinc-800" : "border-zinc-800"}`}
                  >
                    <span className="block text-sm font-medium">{project.title}</span>
                    <span className="mt-1 block text-xs text-zinc-400">
                      {stateLabel(project.status)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="mt-4 flex items-center justify-between gap-2 text-sm">
              <button
                type="button"
                disabled={offset === 0 || loading}
                onClick={() => {
                  setSelected(null);
                  setOffset((v) => Math.max(0, v - 20));
                }}
                className="rounded border border-zinc-700 px-3 py-1 disabled:opacity-40 focus-visible:outline"
              >
                Previous
              </button>
              <span className="text-zinc-500">Page {Math.floor(offset / 20) + 1}</span>
              <button
                type="button"
                disabled={projects.length < 20 || offset >= 10000 || loading}
                onClick={() => {
                  setSelected(null);
                  setOffset((v) => v + 20);
                }}
                className="rounded border border-zinc-700 px-3 py-1 disabled:opacity-40 focus-visible:outline"
              >
                Next
              </button>
            </div>
          </nav>
          <section aria-label="Project details" aria-live="polite" className="min-w-0">
            {!selected && (
              <p className="text-zinc-400">Select a project to inspect its durable record.</p>
            )}
            {selected && !detail && !error && <output>Loading project…</output>}
            {detail && (
              <>
                <h2 className="text-xl font-semibold break-words">{detail.project.title}</h2>
                <p className="mt-1 text-sm text-zinc-400">
                  Status: {stateLabel(detail.project.status)}
                </p>
                {actionMessage && (
                  <output className="mt-3 block rounded-md border border-zinc-700 p-3 text-sm">
                    {actionMessage}
                  </output>
                )}
                {detail.compose && (
                  <output className="mt-3 block rounded-md border border-zinc-800 p-3 text-sm text-zinc-300">
                    <span className="font-medium">Narrated video: </span>
                    <span
                      className={
                        ["failed", "exhausted", "error"].includes(detail.compose.outcome)
                          ? "text-amber-200"
                          : undefined
                      }
                    >
                      {composeLabel(detail.compose)}
                    </span>
                  </output>
                )}
                {(detail.jobs ?? []).length > 0 && (
                  <div className="mt-4 rounded-md border border-zinc-800 p-3 text-sm">
                    <h3 className="font-medium">Render jobs</h3>
                    <ul className="mt-2 space-y-1 text-zinc-400">
                      {(detail.jobs ?? []).map((j) => (
                        <li key={j.intentId} className="flex flex-wrap gap-x-3">
                          <span>{j.tool}</span>
                          <strong
                            className={j.status === "unknown" ? "text-amber-300" : "text-zinc-300"}
                          >
                            {stateLabel(j.status)}
                          </strong>
                          {j.providerJobId && (
                            <span className="font-mono text-xs">{j.providerJobId}</span>
                          )}
                          {j.status === "unknown" && (
                            <span className="text-amber-200">
                              Provider outcome uncertain; recovery is by exact identity only, never
                              a resubmit.
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                    <button
                      type="button"
                      disabled={acting}
                      onClick={() => checkProgress(detail.project.id)}
                      className="mt-3 rounded-md border border-zinc-600 px-3 py-1 hover:bg-zinc-800 disabled:opacity-50 focus-visible:outline focus-visible:outline-2"
                    >
                      {acting ? "Working…" : "Check progress now"}
                    </button>
                  </div>
                )}
                <h3 className="mt-7 mb-3 font-medium">Tasks and acceptance</h3>
                <ul className="space-y-3">
                  {detail.tasks.map((task) => (
                    <li key={task.id} className="border-l-2 border-zinc-700 pl-3 text-sm">
                      <p>
                        {stateLabel(task.status)} · {task.evidenceCount} recorded checks
                      </p>
                      <ul className="mt-2 space-y-1 text-zinc-400">
                        {task.criteria.map((c) => (
                          <li key={c.id}>
                            {c.description}
                            {c.required ? " (required)" : " (optional)"}
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
                <h3 className="mt-7 mb-3 font-medium">Executions</h3>
                <ul className="space-y-2 text-sm">
                  {detail.executions.map((e) => (
                    <li key={e.id} className="flex flex-wrap gap-x-3 border-b border-zinc-800 py-2">
                      <span>
                        {e.operation} · attempt {e.attempt}
                      </span>
                      <strong
                        className={e.status === "unknown" ? "text-amber-300" : "text-zinc-300"}
                      >
                        {stateLabel(e.status)}
                      </strong>
                      {e.status === "unknown" && (
                        <span className="text-amber-200">
                          Reconciliation required; not automatically retried.
                        </span>
                      )}
                      {e.status === "cancel_requested" && (
                        <span className="text-amber-200">Termination is not yet confirmed.</span>
                      )}
                    </li>
                  ))}
                </ul>
                <h3 className="mt-7 mb-3 font-medium">Artifacts</h3>
                {detail.artifacts.length === 0 && (
                  <p className="text-sm text-zinc-400">
                    No artifact has been recorded. Execution success alone is not verified delivery.
                  </p>
                )}
                <ul className="space-y-3">
                  {detail.artifacts.map((a) => (
                    <li key={a.id} className="rounded-md border border-zinc-800 p-3 text-sm">
                      <p>
                        {a.mediaType} · {a.bytes.toLocaleString()} bytes · {a.status}
                      </p>
                      <p className="mt-1 break-all font-mono text-xs text-zinc-500">
                        SHA-256 {a.sha256}
                      </p>
                      {a.url && a.mediaType.startsWith("video/") && a.status === "verified" && (
                        // biome-ignore lint/a11y/useMediaCaption: generated clips carry burned-in subtitles; no separate track exists
                        <video
                          controls
                          preload="metadata"
                          src={a.url}
                          className="mt-3 max-h-96 w-full rounded bg-black"
                        />
                      )}
                      {a.url && a.mediaType.startsWith("audio/") && a.status === "verified" && (
                        // biome-ignore lint/a11y/useMediaCaption: the spoken text is recorded in the dialogue timeline sidecar; no separate caption track exists
                        <audio controls preload="metadata" src={a.url} className="mt-3 w-full" />
                      )}
                      {a.url ? (
                        <a
                          className="mt-2 inline-block underline focus-visible:outline focus-visible:outline-2"
                          href={a.url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Open verified artifact
                        </a>
                      ) : (
                        <p className="mt-2 text-zinc-400">
                          Download unavailable: no verified, owned locator.
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
                <h3 className="mt-7 mb-3 font-medium">Approvals</h3>
                <ul className="space-y-2 text-sm text-zinc-400">
                  {detail.approvals.length === 0 ? (
                    <li>No approval records.</li>
                  ) : (
                    detail.approvals.map((a) => (
                      <li key={a.id} className="flex flex-wrap items-center gap-3">
                        <span>
                          {a.tool} / {a.action}: {stateLabel(a.status)}
                        </span>
                        {a.status === "pending" &&
                          (a.tool === VIDEO_TOOL || a.tool === VOICE_TOOL) && (
                            <span className="flex gap-2">
                              <button
                                type="button"
                                disabled={acting}
                                onClick={() =>
                                  decide(detail.project.id, a.id, a.version, "approved")
                                }
                                className="rounded-md border border-emerald-700 px-3 py-1 text-emerald-100 hover:bg-emerald-950 disabled:opacity-50 focus-visible:outline focus-visible:outline-2"
                              >
                                {a.tool === VOICE_TOOL
                                  ? "Approve and synthesise"
                                  : "Approve and render"}
                              </button>
                              <button
                                type="button"
                                disabled={acting}
                                onClick={() =>
                                  decide(detail.project.id, a.id, a.version, "rejected")
                                }
                                className="rounded-md border border-zinc-600 px-3 py-1 hover:bg-zinc-800 disabled:opacity-50 focus-visible:outline focus-visible:outline-2"
                              >
                                Reject
                              </button>
                            </span>
                          )}
                      </li>
                    ))
                  )}
                </ul>
              </>
            )}
            <p className="mt-8 border-t border-zinc-800 pt-4 text-xs text-zinc-500">
              Refresh only reads. Work starts only when you approve a video, dialogue or narrated
              request; progress checks reconcile with the provider and never resubmit. Active
              records refresh every five seconds.
            </p>
          </section>
        </div>
      </div>
    </main>
  );
}

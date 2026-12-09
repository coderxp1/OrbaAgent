"use client";

import { executionActivity, normalizeToolName, type ToolCall, type ToolExecutionResult } from "@orbaagent/shared";
import { BookOpen, Check, ChevronRight, Circle, CircleAlert, ClipboardList, Code2, Download, FilePlus2,
  FileText, FolderOpen, Image, LoaderCircle, Monitor, Package, Palette, Plug, Search, Table2, Terminal,
  TestTube2, Video, Wrench } from "lucide-react";
import { useEffect, useState } from "react";

type Activity = NonNullable<ToolCall["activity"]>;
type Status = "Succeeded" | "Failed" | "Running" | "Interrupted" | "Planned";

const categories = {
  planning: [ClipboardList, "text-violet-400", "Plan the task"],
  read: [FileText, "text-sky-400", "Read project files"],
  inspect: [FolderOpen, "text-emerald-400", "Inspect workspace"],
  create: [FilePlus2, "text-sky-400", "Create project files"],
  edit: [Code2, "text-blue-400", "Edit source files"],
  design: [Palette, "text-violet-400", "Update interface styles"],
  image: [Image, "text-pink-400", "Generate imagery"],
  video: [Video, "text-pink-400", "Generate video"],
  install: [Download, "text-amber-400", "Install dependencies"],
  build: [Terminal, "text-amber-400", "Build the application"],
  test: [TestTube2, "text-amber-400", "Validate the project"],
  repair: [Wrench, "text-orange-400", "Correct errors"],
  artifact: [Package, "text-cyan-400", "Publish project archive"],
  preview: [Monitor, "text-cyan-400", "Review website design"],
  research: [Search, "text-teal-400", "Research information"],
  document: [BookOpen, "text-sky-400", "Work on documents"],
  data: [Table2, "text-teal-400", "Analyze data"],
  connected: [Plug, "text-indigo-400", "Work with connected apps"],
  operations: [Terminal, "text-amber-400", "Execution operations"],
} satisfies Record<Activity["category"], [typeof Terminal, string, string]>;

const statusStyles = {
  Succeeded: [Check,"text-emerald-400"], Failed: [CircleAlert,"text-red-400"],
  Interrupted: [CircleAlert,"text-orange-400"], Running: [LoaderCircle,"text-sky-400 motion-safe:animate-spin"],
  Planned: [Circle,"text-zinc-400"],
} satisfies Record<Status,[typeof Check,string]>;

function operationStatus(result: ToolExecutionResult | undefined, pending: boolean): Status {
  if (!result) return pending ? "Running" : "Interrupted";
  const interrupted = result.metadata?.executionStatus === "interrupted" ||
    /outcome unavailable|connection closed before receiving|stopped before a result/i.test(result.error ?? "");
  return result.success ? "Succeeded" : interrupted ? "Interrupted" : "Failed";
}

function StatusMark({status}:{status:Status}) {
  const [Icon,color] = statusStyles[status];
  return <span className={`inline-flex shrink-0 items-center gap-1 text-xs ${color}`}>
    <Icon aria-hidden className="size-3.5"/>{status}
  </span>;
}

function formatElapsed(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function basename(path: unknown): string | undefined {
  if (typeof path !== "string" || !path) return undefined;
  const name = path.split("/").filter(Boolean).at(-1);
  return name ? name.slice(0, 60) : undefined;
}

/** A specific, factual label for one tool call: what the call
 *  actually did, derived from its real name and inputs (the file it
 *  touched, the command it ran, the query it searched). Nothing is
 *  invented: when no specific detail is known, the category label
 *  stands on its own. */
export function stepLabel(call: ToolCall): string {
  const { category, subject } = call.activity ?? executionActivity(call);
  const args = call.arguments ?? {};
  const file = basename(args.path) ?? basename(args.file) ?? basename(args.filename);
  const argv = Array.isArray(args.argv) ? args.argv : undefined;
  const exe = argv && typeof argv[0] === "string" ? basename(argv[0]) : undefined;
  if (call.name.includes("tool_search")) return "Look up available tools";
  switch (normalizeToolName(call.name)) {
    case "project_read_file": return file ? `Read ${file}` : "Read project files";
    case "project_list_files": return "List workspace files";
    case "project_patch_file": return file ? `Edit ${file}` : "Edit source files";
    case "project_run_command": {
      if (exe && ["npm", "pnpm", "yarn", "bun"].includes(exe)) {
        const action = argv?.[1] === "run" ? argv?.[2] : argv?.[1];
        if (typeof action === "string" && action) return `Run ${exe} ${action}`;
      }
      return exe ? `Run command · ${exe}` : "Run command";
    }
  }
  if (category === "research") {
    const query = typeof args.query === "string" ? args.query
      : typeof args.q === "string" ? args.q : undefined;
    return query ? `Search the web · ${query.slice(0, 60)}` : "Research information";
  }
  if (file && (category === "read" || category === "create" || category === "edit" || category === "design"))
    return `${categories[category][2].split(" ")[0]} ${file}`;
  if (subject === "website")
    return category === "create" ? "Create website files" : "Update website source";
  return categories[category][2];
}

export function ToolActivity({ calls, results = [], pending, timestamp, bare = false }: {
  calls: ToolCall[];
  results?: ToolExecutionResult[];
  pending: boolean;
  timestamp?: number | string;
  /** Render only the chronological step list, without the section
   *  chrome, header or technical details — used inside the folded
   *  "Worked for Ns" record. */
  bare?: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pending]);

  if (!pending && calls.length === 0) return null;
  const byId = new Map(results.map(result => [result.toolCallId, result]));
  const started = timestamp ? new Date(timestamp).getTime() : NaN;

  if (bare) {
    return (
      <ol className="space-y-0.5">
        {calls.map((call) => {
          const { category } = call.activity ?? executionActivity(call);
          const [Icon, color] = categories[category];
          const status = operationStatus(byId.get(call.id), pending);
          return <li key={call.id}>
            <div className="flex min-w-0 items-center gap-2 px-1 py-1 text-sm text-zinc-300">
              <Icon aria-hidden className={`size-4 shrink-0 ${color}`}/>
              <span className="min-w-0 flex-1 truncate">{stepLabel(call)}</span>
              <StatusMark status={status}/>
            </div>
          </li>;
        })}
      </ol>
    );
  }

  const failures = calls.filter(call => {
    const status = operationStatus(byId.get(call.id), pending);
    return status === "Failed" || status === "Interrupted";
  }).length;
  return (
    <section aria-label="Execution activity" className="my-3 min-w-0 max-w-full rounded-xl border border-zinc-800 bg-zinc-900/40 px-3 py-2.5">
      {(pending || calls.length > 0) && <p className="mb-1.5 text-sm font-medium text-zinc-300">
        {pending ? Number.isFinite(started) ? `Working · ${formatElapsed((now - started) / 1000)}` : "Working" : "Execution activity"}
      </p>}
      <ol className="space-y-0.5">
        {calls.map((call) => {
          const { category } = call.activity ?? executionActivity(call);
          const [Icon, color] = categories[category];
          const result = byId.get(call.id);
          const status = operationStatus(result, pending);
          const argv = call.arguments.argv;
          return <li key={call.id}>
            <details className="group min-w-0">
              <summary className="flex min-w-0 cursor-pointer list-none flex-wrap items-center gap-2 rounded-md px-1 py-1.5 text-sm text-zinc-200 hover:bg-zinc-800/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-zinc-400 [&::-webkit-details-marker]:hidden">
                <Icon aria-hidden className={`size-4 shrink-0 ${color}`}/>
                <span className="min-w-0 flex-1">{stepLabel(call)}</span>
                <StatusMark status={status}/>
                <ChevronRight aria-hidden className="size-3.5 shrink-0 text-zinc-500 group-open:rotate-90"/>
              </summary>
              <div className="ml-3 border-l border-zinc-700 pb-2 pl-3 text-xs text-zinc-400">
                <p className="mb-1 font-medium text-zinc-300">Technical details</p>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-all">{call.name}{typeof result?.executionTimeMs === "number" ? ` · ${result.executionTimeMs} ms` : ""}</span>
                  <StatusMark status={status}/>
                </div>
                {Array.isArray(argv) && <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(argv)}</pre>}
                {result && <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-zinc-950/60 p-2 text-zinc-300">{[result.error, typeof result.output === "string" ? result.output : JSON.stringify(result.output)].filter(Boolean).join("\n") || "No output"}</pre>}
              </div>
            </details>
          </li>;
        })}
      </ol>
      {failures > 0 && <p className="ml-7 mt-1 text-xs text-zinc-400">{failures === 1 ? "One operation needs attention." : `${failures} operations need attention.`}</p>}
    </section>
  );
}

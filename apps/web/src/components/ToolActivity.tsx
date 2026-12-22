"use client";

import { executionActivity, normalizeToolName, type ToolCall, type ToolExecutionResult } from "@orbaagent/shared";
import { BookOpen, Check, ChevronRight, CircleAlert, Code2, Download, FilePlus2,
  FileText, FolderOpen, Globe, Hourglass, Image, LoaderCircle, Monitor, Package, Palette, Plug,
  Table2, Terminal, TestTube2, Video, Wrench } from "lucide-react";
import { useEffect, useState } from "react";

type Activity = NonNullable<ToolCall["activity"]>;
type Status = "Succeeded" | "Failed" | "Running" | "Interrupted" | "Planned";

/** Small, muted icons per activity kind — the timeline should read
 *  like the agent showing its work, not like a tool-call log (paul,
 *  2026-12-08, Notion AI reference). */
const categoryIcons = {
  planning: Hourglass,
  read: FileText,
  inspect: FolderOpen,
  create: FilePlus2,
  edit: Code2,
  design: Palette,
  image: Image,
  video: Video,
  install: Download,
  build: Terminal,
  test: TestTube2,
  repair: Wrench,
  artifact: Package,
  preview: Monitor,
  research: Globe,
  document: BookOpen,
  data: Table2,
  connected: Plug,
  operations: Terminal,
} satisfies Record<Activity["category"], typeof Terminal>;

function operationStatus(result: ToolExecutionResult | undefined, pending: boolean): Status {
  if (!result) return pending ? "Running" : "Interrupted";
  const interrupted = result.metadata?.executionStatus === "interrupted" ||
    /outcome could not be confirmed|connection closed before receiving|stopped before a result/i.test(result.error ?? "");
  return result.success ? "Succeeded" : interrupted ? "Interrupted" : "Failed";
}

/** Subtle status cue: a faint check for done, a small spinner while
 *  running, a quiet alert for failed. No status words — the timeline
 *  stays calm and the step label carries the meaning. */
function StatusCue({ status }: { status: Status }) {
  if (status === "Running")
    return <LoaderCircle aria-label="Running" className="size-3.5 shrink-0 animate-spin text-sky-400/80" />;
  if (status === "Failed" || status === "Interrupted")
    return <CircleAlert aria-label={status} className="size-3.5 shrink-0 text-red-400/80" />;
  if (status === "Planned")
    return <span aria-label="Planned" className="size-1.5 shrink-0 rounded-full bg-zinc-600" />;
  return <Check aria-label="Done" className="size-3.5 shrink-0 text-emerald-500/50" />;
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

/** Recognizable intent inside a shell invocation, read from the
 *  actual command text: a test run, a build, a file creation or
 *  read performed through the shell. Conservative patterns only;
 *  anything unrecognized stays a plain command. Accepts either an
 *  argv array (Orba bridge) or a raw command string (the agent's
 *  own shell tool). */
function shellIntent(argv: unknown, command?: unknown): string | undefined {
  const raw = typeof command === "string" ? command : undefined;
  if (!Array.isArray(argv) && !raw) return undefined;
  const parts = Array.isArray(argv)
    ? argv.filter((entry): entry is string => typeof entry === "string")
    : [];
  const exe = !raw && parts[0] ? basename(parts[0]) : undefined;
  const script = raw ?? parts.join(" ");
  if (exe && ["npm", "pnpm", "yarn", "bun"].includes(exe)) {
    const action = parts[1] === "run" ? parts[2] : parts[1];
    if (action === "test") return "Running tests";
    if (action === "build") return "Building the project";
    if (action === "install" || action === "ci") return "Installing dependencies";
    if (action === "lint" || action === "typecheck") return "Checking the code";
    if (action) return `Running ${exe} ${action}`;
  }
  if (/\b(pytest|vitest|jest|mocha|unittest)\b/.test(script)) return "Running tests";
  if (/\bnpm (run )?test\b/.test(script)) return "Running tests";
  const heredoc = /(?:cat\s*>|tee)\s+([^\s<]+)/.exec(script);
  if (heredoc?.[1] && !heredoc[1].startsWith("-")) return `Creating ${basename(heredoc[1]) ?? heredoc[1]}`;
  const redirect = />\s+([^\s;|&]+)/.exec(script);
  if (redirect?.[1] && /\.(html?|css|js|ts|tsx|py|md|txt|json|svg)$/i.test(redirect[1]))
    return `Creating ${basename(redirect[1]) ?? redirect[1]}`;
  const cat = /(?:^|\s)cat\s+([^\s;|&]+)/.exec(script);
  if (cat?.[1] && !cat[1].startsWith("-")) return `Reading ${basename(cat[1]) ?? cat[1]}`;
  if (/(?:^|\s)(ls|find|stat)\b/.test(script)) return "Inspecting files";
  const python = /python3?\s+([^\s;|&]+\.py)/.exec(script);
  if (python?.[1]) return `Running ${basename(python[1]) ?? python[1]}`;
  const node = /node\s+([^\s;|&]+\.m?js)/.exec(script);
  if (node?.[1]) return `Running ${basename(node[1]) ?? node[1]}`;
  const fetch = /\b(?:curl|wget)\b[^|;&]*?(https?:\/\/[^\s"']+)/.exec(script);
  if (fetch?.[1]) {
    try { return `Reading ${new URL(fetch[1]).hostname}`; } catch { /* fall through */ }
  }
  if (/\bgit\s+(status|log|diff)\b/.test(script)) return "Checking the repository";
  if (/\bgit\s+(commit|push|add)\b/.test(script)) return "Updating the repository";
  return undefined;
}

/** One natural-language step label per call, in the voice of the
 *  reference timeline: "Considering options", "Reading index.html",
 *  "Running tests". Derived only from the call's real name and
 *  inputs — never invented. */
export function stepLabel(call: ToolCall): string {
  const name = normalizeToolName(call.name);
  const args = call.arguments ?? {};
  const file = basename(args.path) ?? basename(args.file) ?? basename(args.filename);
  if (call.name === "reasoning") return "Considering options";
  if (call.name.includes("tool_search")) return "Looking up tools";
  if (name === "delegate_task") {
    // Agent-to-agent orchestration (paul, 2026-12-09): the label
    // names the real delegation target from the call's arguments.
    switch (args.profile) {
      case "image": return "Delegating photography to Orba Image";
      case "video": return "Delegating video to Orba Video";
      case "light": return "Delegating to Orba Light";
      case "pro": return "Delegating to Orba Pro";
      case "max": return "Delegating to Orba Max";
      default: return "Delegating to another Orba agent";
    }
  }
  switch (name) {
    case "project_read_file": return file ? `Reading ${file}` : "Reading files";
    case "project_list_files": return "Inspecting files";
    case "project_patch_file": return file ? `Editing ${file}` : "Editing files";
    case "project_write_file": return file ? `Creating ${file}` : "Creating files";
    case "project_run_command": return shellIntent(args.argv, args.command) ?? "Running a command";
    case "project_visual_review": return "Checking the preview";
    case "project_publish": return "Publishing the project";
    case "project_validate": return "Validating the project";
  }
  if (name === "bash" || name === "shell" || name === "run_command")
    return shellIntent(args.argv, args.command) ?? "Running a command";
  const { category } = call.activity ?? executionActivity(call);
  switch (category) {
    case "planning": return "Considering options";
    case "research": {
      const url = typeof args.url === "string" ? args.url : undefined;
      if (url) {
        try { return `Reading ${new URL(url).hostname}`; } catch { /* fall through */ }
      }
      return "Searching the web";
    }
    case "image": return "Generating an image";
    case "video": return "Generating a video";
    case "read": return file ? `Reading ${file}` : "Reading files";
    case "inspect": return "Inspecting files";
    case "create": return file ? `Creating ${file}` : "Creating files";
    case "edit": return file ? `Editing ${file}` : "Editing files";
    case "design": return file ? `Styling ${file}` : "Updating the design";
    case "install": return "Installing dependencies";
    case "build": return "Building the project";
    case "test": return "Running tests";
    case "repair": return "Fixing an error";
    case "artifact": return "Preparing the deliverable";
    case "preview": return "Checking the preview";
    case "document": return "Working on a document";
    case "data": return "Analyzing data";
    case "connected": return "Using a connected service";
    default: {
      // Unknown tool: its own name in plain words is the truthful
      // label (the technical details carry the exact name anyway).
      const words = name.replace(/_/g, " ").trim();
      return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Working on the task";
    }
  }
}

function StepRow({ call, result, pending, expandable }: {
  call: ToolCall;
  result?: ToolExecutionResult;
  pending: boolean;
  expandable: boolean;
}) {
  const { category } = call.activity ?? executionActivity(call);
  const Icon = categoryIcons[category];
  const status = operationStatus(result, pending);
  const label = stepLabel(call);
  const argv = call.arguments?.argv;
  const hasDetails = expandable && (Array.isArray(argv) || result);
  const row = (
    <>
      <span className="relative z-10 flex size-5 shrink-0 items-center justify-center rounded-full bg-zinc-950">
        <Icon aria-hidden className="size-3.5 text-zinc-400" />
      </span>
      <span className={`min-w-0 flex-1 truncate text-[13px] ${status === "Failed" || status === "Interrupted" ? "text-red-300/90" : "text-zinc-400"}`}>
        {label}
      </span>
      <StatusCue status={status} />
      {hasDetails && (
        <ChevronRight aria-hidden className="size-3.5 shrink-0 text-zinc-600 transition-transform group-open:rotate-90" />
      )}
    </>
  );
  if (!hasDetails) {
    return (
      <li className="flex items-center gap-2 py-1">
        {row}
      </li>
    );
  }
  return (
    <li>
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md py-1 hover:bg-zinc-800/40 [&::-webkit-details-marker]:hidden">
          {row}
        </summary>
        <div className="mb-1 ml-7 space-y-1 text-xs text-zinc-500">
          <p className="break-all">
            {call.name}
            {typeof result?.executionTimeMs === "number" ? ` · ${result.executionTimeMs} ms` : ""}
          </p>
          {Array.isArray(argv) && (
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(argv)}</pre>
          )}
          {result && (
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-zinc-950/60 p-2 text-zinc-400">
              {[result.error, typeof result.output === "string" ? result.output : JSON.stringify(result.output)]
                .filter(Boolean).join("\n") || "No output"}
            </pre>
          )}
        </div>
      </details>
    </li>
  );
}

export function ToolActivity({ calls, results = [], pending, timestamp, bare = false }: {
  calls: ToolCall[];
  results?: ToolExecutionResult[];
  pending: boolean;
  timestamp?: number | string;
  /** Only the timeline itself — used inside the folded "Worked for"
   *  record, which provides its own header. */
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

  const timeline = (
    <ol className="relative space-y-0.5">
      {calls.length > 1 && (
        <span aria-hidden className="absolute bottom-2 left-[9.5px] top-2 w-px bg-zinc-800" />
      )}
      {calls.map((call) => (
        <StepRow key={call.id} call={call} result={byId.get(call.id)} pending={pending} expandable />
      ))}
    </ol>
  );

  if (bare) return timeline;
  return (
    <div aria-label="Execution activity" className="my-2 min-w-0 max-w-full px-1 py-1">
      {pending && (
        <p className="mb-1 text-sm text-zinc-300">
          {Number.isFinite(started) ? `Working for ${formatElapsed((now - started) / 1000)}` : "Working"}
        </p>
      )}
      {timeline}
    </div>
  );
}

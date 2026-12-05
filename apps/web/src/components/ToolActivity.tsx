"use client";

import type { ToolCall, ToolExecutionResult } from "@orbaagent/shared";
import { Check, ChevronRight, Circle, CircleAlert, ClipboardList, FileCode, FolderOpen, Image, LoaderCircle, Terminal } from "lucide-react";
import { useEffect, useState } from "react";

const styles = {
  folder: { icon: FolderOpen, color: "text-emerald-400" },
  file: { icon: FileCode, color: "text-sky-400" },
  command: { icon: Terminal, color: "text-amber-400" },
  image: { icon: Image, color: "text-violet-400" },
  plan: { icon: ClipboardList, color: "text-violet-400" },
};

type Kind = keyof typeof styles;
type Activity = [kind: Kind, label: string];

const activities: Record<string, Activity> = {
  project_read_file: ["file", "Read project source file"],
  project_write_file: ["file", "Write project source file"],
  project_validate: ["command", "Validate the project"],
  project_publish: ["file", "Publish verified project archive"],
  artifact_list: ["folder", "Inspect workspace artifacts"],
  artifact_read: ["file", "Read a project artifact"],
  private_workspace_read_text: ["file", "Read a workspace file"],
  private_workspace_create_text: ["file", "Create a workspace file"],
  read_file: ["file", "Read a workspace file"],
  write_file: ["file", "Write a workspace file"],
  edit_file: ["file", "Edit a workspace file"],
  list_directory: ["folder", "Inspect project directory"],
  list_files: ["folder", "Inspect project files"],
  task_plan: ["plan", "Record a task plan"],
  media_image_generate: ["image", "Generate an image"],
  media_video_generate: ["image", "Generate a video"],
  capabilities_inspect: ["folder", "Inspect available capabilities"],
  github_acceptance_read: ["folder", "Inspect GitHub repository"],
  github_acceptance_write: ["file", "Update GitHub repository"],
  read_connected_app: ["folder", "Read from a connected app"],
  test_runner: ["command", "Run project tests"],
  lint_typecheck: ["command", "Validate project source"],
};

function describe(call: ToolCall): Activity {
  if (call.name !== "project_run_command")
    return Object.hasOwn(activities, call.name) ? activities[call.name] : ["command", "Run a tool"];

  const argv = call.arguments.argv;
  if (!Array.isArray(argv) || typeof argv[0] !== "string") return ["command", "Run a project command"];
  const program = argv[0].split("/").pop();
  const operation = argv[1] === "run" ? argv[2] : argv[1];
  switch (program) {
    case "ls": case "pwd": case "find": return ["folder", "Inspect project workspace"];
    case "mkdir": return ["folder", "Create a project directory"];
    case "cat": case "head": case "tail": return ["file", "Read project files"];
    case "sha256sum": case "grep": case "test": return ["command", "Check project files"];
    case "tar":
      if (typeof argv[1] === "string" && /^-?[czvf]*c[czvf]*$/.test(argv[1]))
        return ["file", "Package project files"];
      return ["command", "Run an archive command"];
    case "npm": case "pnpm": case "yarn":
      if (operation === "test") return ["command", "Run project tests"];
      if (operation === "build") return ["command", "Build the project"];
      if (operation === "install" || operation === "ci") return ["command", "Install project dependencies"];
      break;
    case "orba-node": case "node": return ["command", "Run a Node.js script"];
  }
  return ["command", "Run a project command"];
}

export function ToolActivity({ calls, results = [], pending, timestamp }: {
  calls: ToolCall[];
  results?: ToolExecutionResult[];
  pending: boolean;
  timestamp?: number | string;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pending]);

  if (!pending && calls.length === 0) return null;

  const byId = new Map(results.map((result) => [result.toolCallId, result]));
  const started = timestamp ? new Date(timestamp).getTime() : NaN;
  return (
    <section aria-label="Execution activity" className="my-3 min-w-0 max-w-full space-y-1">
      {pending && <p className="mb-2 text-sm text-zinc-400">
        {Number.isFinite(started) ? `Working for ${Math.max(0, Math.floor((now - started) / 1000))}s` : "Working"}
      </p>}
      <ol className="space-y-1">
        {calls.map((call) => {
          const result = byId.get(call.id);
          const status = result ? (result.success ? "Succeeded" : "Failed") : pending ? "Running" : "No result recorded";
          const [kind, label] = describe(call);
          const { icon: ActivityIcon, color } = styles[kind];
          const StatusIcon = result ? (result.success ? Check : CircleAlert) : pending ? LoaderCircle : Circle;
          const statusColor = result ? (result.success ? "text-emerald-400" : "text-red-400") : "text-zinc-400";
          return (
            <li key={call.id}>
              <details className="group min-w-0">
                <summary className="flex min-w-0 cursor-pointer list-none items-center gap-2 rounded-md px-1 py-1.5 text-sm text-zinc-200 hover:bg-zinc-800/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-zinc-400 [&::-webkit-details-marker]:hidden">
                  <ActivityIcon aria-hidden className={`size-4 shrink-0 ${color}`} />
                  <span className="min-w-0 flex-1 break-words">{label}</span>
                  <span className={`flex shrink-0 items-center gap-1 text-xs ${statusColor}`}>
                    <StatusIcon aria-hidden className={`size-3.5 ${!result && pending ? "motion-safe:animate-spin" : ""}`} />
                    <span>{status}</span>
                  </span>
                  <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-zinc-500 group-open:rotate-90" />
                </summary>
                <div className="ml-2 mt-1 min-w-0 border-l border-zinc-700 pl-3 text-xs text-zinc-400">
                  <p className="font-medium text-zinc-300">Technical details</p>
                  <p className="break-all">{call.name}{typeof result?.executionTimeMs === "number" ? ` · ${result.executionTimeMs} ms` : ""}</p>
                  {result && <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded bg-zinc-900/60 p-2 text-zinc-300">{[result.error, typeof result.output === "string" ? result.output : JSON.stringify(result.output)].filter(Boolean).join("\n") || "No output"}</pre>}
                </div>
              </details>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

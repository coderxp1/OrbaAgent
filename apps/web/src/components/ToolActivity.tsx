"use client";

import type { ToolCall, ToolExecutionResult } from "@orbaagent/shared";
import { Check, ChevronRight, Circle, Clock3, X } from "lucide-react";
import { useEffect, useState } from "react";

function describe(call: ToolCall, result?: ToolExecutionResult) {
  const args = call.arguments;
  const action = args.action;
  if (call.name === "project_run_command") {
    const argv = Array.isArray(args.argv) ? args.argv : [];
    const command = argv[0];
    const operation = argv[1] === "run" ? argv[2] : argv[1];
    if (command === "npm" || command === "pnpm" || command === "yarn") {
      if (operation === "test") return "Test the project";
      if (operation === "build") return "Build the project";
      if (operation === "install" || operation === "ci") return "Install project dependencies";
    }
    return "Run an isolated project command";
  }
  if (call.name === "github_acceptance_write") {
    if (action === "branch") {
      const branch = typeof args.branch === "string" && /^acceptance-[a-z0-9-]{1,48}$/.test(args.branch) ? args.branch : "";
      return result?.success ? `Created GitHub branch ${branch}`.trim() : `Create GitHub branch ${branch}`.trim();
    }
    if (action === "initialize") return result?.success ? "Initialized the GitHub repository" : "Initialize the GitHub repository";
    return result?.success ? "Committed a file to GitHub" : "Commit a file to GitHub";
  }
  const labels: Record<string, [string, string]> = {
    artifact_read: ["Read a project artifact", "Read a project artifact"],
    media_image_generate: ["Generate an image", "Generated an image"],
    artifact_list: ["Check workspace artifacts", "Checked workspace artifacts"],
    capabilities_inspect: ["Inspect available capabilities", "Inspected available capabilities"],
    github_acceptance_read: ["Inspect GitHub repository", "Inspected GitHub repository"],
    read_connected_app: ["Read from a connected app", "Read from a connected app"],
    execute_shell: ["Run a command", "Ran a command"],
    test_runner: ["Run tests", "Ran tests"],
    private_workspace_create_text: ["Create a workspace file", "Created a workspace file"],
    private_workspace_read_text: ["Read a workspace file", "Read a workspace file"],
    write_file: ["Write a workspace file", "Wrote a workspace file"],
    edit_file: ["Edit a workspace file", "Edited a workspace file"],
    task_plan: ["Plan the work", "Recorded a plan"],
  };
  return (Object.hasOwn(labels, call.name) ? labels[call.name] : ["Run a tool", "Ran a tool"])[result?.success ? 1 : 0];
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
          const Icon = result ? (result.success ? Check : X) : pending ? Clock3 : Circle;
          return (
            <li key={call.id}>
              <details className="group min-w-0">
                <summary className="flex min-w-0 cursor-pointer list-none items-center gap-2 rounded-md px-1 py-1.5 text-sm text-zinc-200 hover:bg-zinc-800/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-zinc-400 [&::-webkit-details-marker]:hidden">
                  <Icon aria-hidden className={`h-3.5 w-3.5 shrink-0 ${result?.success === false ? "text-red-400" : "text-zinc-400"}`} />
                  <span className="min-w-0 flex-1 break-words">{describe(call, result)}</span>
                  <span className="shrink-0 text-xs text-zinc-400">{status}</span>
                  <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-zinc-500 group-open:rotate-90" />
                </summary>
                <div className="ml-2 mt-1 min-w-0 border-l border-zinc-700 pl-3 text-xs text-zinc-400">
                  <p className="break-all">{call.name}{typeof result?.executionTimeMs === "number" ? ` · ${result.executionTimeMs} ms` : ""}</p>
                  {result && <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded bg-zinc-900/60 p-2 text-zinc-300">{result.error || (typeof result.output === "string" ? result.output : JSON.stringify(result.output)) || "No output"}</pre>}
                </div>
              </details>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

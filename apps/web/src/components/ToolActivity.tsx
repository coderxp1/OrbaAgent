"use client";

import { executionActivity, type ToolCall, type ToolExecutionResult } from "@orbaagent/shared";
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

export function ToolActivity({ calls, results = [], pending, timestamp, bare = false }: {
  calls: ToolCall[];
  results?: ToolExecutionResult[];
  pending: boolean;
  timestamp?: number | string;
  /** Render only the grouped step list, without the section chrome
   *  or header — used inside the folded "Worked for Ns" record. */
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
  const groups = new Map<string,{ label: string; category: Activity["category"]; calls: ToolCall[] }>();
  for (const call of calls) {
    const {category,subject} = call.activity ?? executionActivity(call);
    const key = category + "/" + (subject ?? "");
    const current = groups.get(key);
    if (current) current.calls.push(call);
    else groups.set(key,{ category, label: subject === "website"
      ? category === "create" ? "Create website files" : "Update website source"
      : categories[category][2], calls:[call] });
  }
  const started = timestamp ? new Date(timestamp).getTime() : NaN;
  if (bare) {
    return (
      <ol className="space-y-0.5">
        {[...groups].map(([key,group]) => {
          const [Icon,color] = categories[group.category];
          const statuses = group.calls.map(call=>operationStatus(byId.get(call.id),pending));
          const status = (["Failed","Interrupted","Running","Planned","Succeeded"] as const).find(item=>statuses.includes(item))!;
          return <li key={key}>
            <div className="flex min-w-0 items-center gap-2 px-1 py-1 text-sm text-zinc-300">
              <Icon aria-hidden className={`size-4 shrink-0 ${color}`}/>
              <span className="min-w-0 flex-1">{group.label}
                {group.calls.length>1&&<span className="ml-2 whitespace-nowrap text-xs text-zinc-400">{group.calls.length} operations</span>}
              </span>
              <StatusMark status={status}/>
            </div>
          </li>;
        })}
      </ol>
    );
  }
  return (
    <section aria-label="Execution activity" className="my-3 min-w-0 max-w-full rounded-xl border border-zinc-800 bg-zinc-900/40 px-3 py-2.5">
      {(pending || groups.size > 0) && <p className="mb-1.5 text-sm font-medium text-zinc-300">
        {pending ? Number.isFinite(started) ? `Working · ${Math.max(0, Math.floor((now-started)/1000))}s` : "Working" : "Execution activity"}
      </p>}
      <ol className="space-y-0.5">
        {[...groups].map(([key,group]) => {
          const [Icon,color] = categories[group.category];
          const statuses = group.calls.map(call=>operationStatus(byId.get(call.id),pending));
          const status = (["Failed","Interrupted","Running","Planned","Succeeded"] as const).find(item=>statuses.includes(item))!;
          const failures = statuses.filter(item=>item==="Failed"||item==="Interrupted").length;
          return <li key={key}>
            <details className="group min-w-0">
              <summary className="flex min-w-0 cursor-pointer list-none flex-wrap items-center gap-2 rounded-md px-1 py-1.5 text-sm text-zinc-200 hover:bg-zinc-800/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-zinc-400 [&::-webkit-details-marker]:hidden">
                <Icon aria-hidden className={`size-4 shrink-0 ${color}`}/>
                <span className="min-w-0 flex-1">{group.label}
                  {group.calls.length>1&&<span className="ml-2 whitespace-nowrap text-xs text-zinc-400">{group.calls.length} operations</span>}
                </span>
                <StatusMark status={status}/>
                <ChevronRight aria-hidden className="size-3.5 shrink-0 text-zinc-500 group-open:rotate-90"/>
              </summary>
              <div className="ml-3 border-l border-zinc-700 pb-2 pl-3 text-xs text-zinc-400">
                <p className="mb-1 font-medium text-zinc-300">Technical details</p>
                <ol className="space-y-2">
                  {group.calls.map((call,index)=>{
                    const result=byId.get(call.id), argv=call.arguments.argv;
                    return <li key={call.id}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="break-all">{call.name}{typeof result?.executionTimeMs==="number"?` · ${result.executionTimeMs} ms`:""}</span>
                        <StatusMark status={statuses[index]!}/>
                      </div>
                      {Array.isArray(argv)&&<pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(argv)}</pre>}
                      {result&&<pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-zinc-950/60 p-2 text-zinc-300">{[result.error, typeof result.output==="string"?result.output:JSON.stringify(result.output)].filter(Boolean).join("\n")||"No output"}</pre>}
                    </li>;
                  })}
                </ol>
              </div>
            </details>
            {failures>0&&<p className="ml-7 text-xs text-zinc-400">{failures===1?"One operation needs attention.":`${failures} operations need attention.`}</p>}
          </li>;
        })}
      </ol>
    </section>
  );
}

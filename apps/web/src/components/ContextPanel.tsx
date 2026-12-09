"use client";
import { useEffect, useMemo, useState } from "react";
import { Bot, ChevronDown, Layers, Package, PanelRightOpen, Plug, X } from "lucide-react";
import type { ChatMessage } from "@orbaagent/shared";
import { contextHasContent, deriveConversationContext } from "@/lib/conversation-context";

type Version = { id: string; created: number; reviewStatus?: "pending" | "incomplete" | "reviewed" | null; reviewSource?: "technical" | "visual"; current?: boolean };
type Delivery = { project: string; versions: Version[]; currentPreview?: string | null };

/**
 * Contextual conversation panel (paul, 2026-12-08): Artifacts,
 * Agents, Skills and Integrations for THIS conversation, derived
 * only from what its runs actually produced or used (see
 * conversation-context.ts). A section with no evidence is not
 * rendered, and the panel's tab appears only when there is
 * something real to show.
 */
export function ContextPanel({ conversation, messages, busy }: { conversation: string; messages: ChatMessage[]; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const [delivery, setDelivery] = useState<Delivery>();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const context = useMemo(() => deriveConversationContext(messages), [messages]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch("/api/worker-projects/delivery?conversation=" + encodeURIComponent(conversation), { signal: controller.signal, cache: "no-store" });
        if (!res.ok) { setDelivery(undefined); return; }
        setDelivery(await res.json());
      } catch { /* panel stays without the artifacts section */ }
    })();
    return () => controller.abort();
  }, [conversation, busy]);

  const versions = delivery?.versions ?? [];
  if (!contextHasContent(context, versions.length)) return null;

  const toggleSection = (name: string) =>
    setCollapsed((prev) => { const next = new Set(prev); if (next.has(name)) next.delete(name); else next.add(name); return next; });
  const openProject = (file?: string) =>
    window.dispatchEvent(new CustomEvent("orba:open-project", { detail: file ? { file } : {} }));

  const section = (name: string, icon: React.ReactNode, count: number, body: React.ReactNode) => (
    <section key={name} className="border-b border-white/5 px-4 py-3">
      <button type="button" className="flex w-full items-center gap-2 text-left" aria-expanded={!collapsed.has(name)} onClick={() => toggleSection(name)}>
        <span className="text-zinc-400">{icon}</span>
        <span className="text-[13px] font-medium text-zinc-100">{name}</span>
        <span className="text-xs text-zinc-500">{count}</span>
        <ChevronDown className={`ml-auto size-4 text-zinc-500 transition-transform ${collapsed.has(name) ? "-rotate-90" : ""}`} aria-hidden />
      </button>
      {!collapsed.has(name) && <div className="mt-2 flex flex-col gap-1">{body}</div>}
    </section>
  );
  const row = "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-zinc-300 hover:bg-white/5";

  const badge = (v: Version) =>
    v.reviewStatus === "reviewed"
      ? v.reviewSource === "technical" ? "Technical review passed" : "Automated visual review passed"
      : v.reviewStatus === "incomplete" ? "Review incomplete" : v.current ? "Current preview" : "";

  return (
    <>
      {!open && (
        <button type="button" onClick={() => setOpen(true)} aria-label="Open conversation context"
          className="fixed right-0 top-1/2 z-40 flex -translate-y-1/2 items-center gap-1.5 rounded-l-xl border border-r-0 border-white/10 bg-zinc-900/95 py-3 pl-2 pr-1.5 text-xs text-zinc-300 shadow-lg hover:text-white">
          <PanelRightOpen className="size-4" aria-hidden />
          <span className="[writing-mode:vertical-rl]">Context</span>
        </button>
      )}
      {open && (
        <aside aria-label="Conversation context" className="fixed inset-y-0 right-0 z-40 flex w-80 max-w-[90vw] flex-col border-l border-white/10 bg-zinc-950 text-zinc-100 shadow-2xl">
          <header className="flex items-center justify-between border-b border-white/5 px-4 py-3">
            <strong className="text-sm font-medium">Conversation context</strong>
            <button type="button" aria-label="Close conversation context" onClick={() => setOpen(false)}
              className="flex size-8 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-zinc-300 hover:bg-white/10 hover:text-white">
              <X className="size-4" aria-hidden />
            </button>
          </header>
          <div className="flex-1 overflow-y-auto">
            {(versions.length > 0 || context.images.length > 0 || context.files.length > 0) && section(
              "Artifacts", <Package className="size-4" aria-hidden />, versions.length + context.images.length + context.files.length,
              <>
                {versions.slice(0, 5).map((v) => (
                  <button key={v.id} type="button" className={row} onClick={() => openProject()}>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">Website version{v.current ? " · current preview" : ""}</span>
                      <span className="block text-xs text-zinc-500">{new Date(v.created).toLocaleString()}{badge(v) ? ` · ${badge(v)}` : ""}</span>
                    </span>
                  </button>
                ))}
                {context.images.map((image) => (
                  <button key={image.url} type="button" className={row} onClick={() => window.open(image.url, "_blank", "noopener")}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={image.url} alt="" className="size-8 shrink-0 rounded object-cover" />
                    <span className="min-w-0 flex-1 truncate">{image.name}</span>
                  </button>
                ))}
                {context.files.slice(0, 8).map((file) => (
                  <button key={file.path} type="button" className={row} onClick={() => openProject(file.path)}>
                    <span className="min-w-0 flex-1 truncate">{file.path}</span>
                    <span className="text-xs text-zinc-500">{file.status}</span>
                  </button>
                ))}
              </>,
            )}
            {context.agents.length > 0 && section(
              "Agents", <Bot className="size-4" aria-hidden />, context.agents.length,
              context.agents.map((agent) => (
                <p key={agent.label} className={`${row} cursor-default`}>
                  <span className="min-w-0 flex-1 truncate">{agent.label}</span>
                  <span className="text-xs text-zinc-500">{agent.turns} {agent.turns === 1 ? "turn" : "turns"}</span>
                </p>
              )),
            )}
            {context.skills.length > 0 && section(
              "Skills", <Layers className="size-4" aria-hidden />, context.skills.length,
              context.skills.map((skill) => (
                <p key={skill} className={`${row} cursor-default`}><span className="min-w-0 flex-1">{skill}</span></p>
              )),
            )}
            {context.integrations.length > 0 && section(
              "Integrations", <Plug className="size-4" aria-hidden />, context.integrations.length,
              context.integrations.map((integration) => (
                <p key={integration.name} className={`${row} cursor-default`}>
                  <span className="min-w-0 flex-1 truncate">{integration.name}</span>
                  <span className="text-xs text-zinc-500">{integration.calls} {integration.calls === 1 ? "call" : "calls"}</span>
                </p>
              )),
            )}
          </div>
        </aside>
      )}
    </>
  );
}

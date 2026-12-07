"use client";

import { Check, ChevronDown, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  CONTEXT_MODES,
  type IntelligenceSelection,
  PROFILE_DEFINITIONS,
  PROFILE_ORDER,
  REASONING_LEVELS,
  loadSelection,
  saveSelection,
  selectionLabel,
} from "../lib/intelligence/profiles";

/**
 * Composer-integrated Orba Intelligence selector: Model (Light/Pro/Max),
 * Reasoning and Context in one menu, per the Intelligence Family brief.
 * The selection persists per conversation and is sent with every chat
 * request, where the server resolves it into an actual route.
 */
export function IntelligencePicker({
  conversationId,
  onChange,
}: {
  conversationId: string;
  onChange?: (selection: IntelligenceSelection) => void;
}) {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<IntelligenceSelection>(() => loadSelection(conversationId));
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSelection(loadSelection(conversationId));
  }, [conversationId]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open ]);

  const apply = (next: IntelligenceSelection) => {
    setSelection(next);
    saveSelection(conversationId, next);
    onChange?.(next);
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1.5 rounded-full border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs font-medium text-zinc-100 transition-colors hover:bg-zinc-700"
        title="Choose Orba intelligence profile, reasoning and context"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Sparkles className="h-3.5 w-3.5 text-cyan-300" />
        <span>{selectionLabel(selection)}</span>
        <ChevronDown className="h-3.5 w-3.5 text-zinc-400" />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute bottom-full right-0 z-50 mb-2 w-72 overflow-hidden rounded-xl border border-zinc-700 bg-[#1e1e1e] shadow-2xl"
        >
          <div className="border-b border-zinc-800 px-3 py-2">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">Model</p>
            {PROFILE_ORDER.map((id) => {
              const def = PROFILE_DEFINITIONS[id];
              const active = selection.profile === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => apply({ ...selection, profile: id, reasoning: def.defaultReasoning })}
                  className={`mt-1 flex w-full items-start justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                    active ? "bg-zinc-800" : "hover:bg-zinc-800/60"
                  }`}
                >
                  <span>
                    <span className="block text-sm font-medium text-zinc-100">{def.label}</span>
                    <span className="block text-xs text-zinc-400">{def.description}</span>
                  </span>
                  {active && <Check className="mt-0.5 h-4 w-4 shrink-0 text-cyan-300" />}
                </button>
              );
            })}
          </div>

          <div className="border-b border-zinc-800 px-3 py-2">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">Reasoning</p>
            <div className="mt-1 flex flex-wrap gap-1">
              {REASONING_LEVELS.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => apply({ ...selection, reasoning: r.id })}
                  className={`rounded-full px-2.5 py-1 text-xs transition-colors ${
                    selection.reasoning === r.id
                      ? "bg-cyan-600 text-white"
                      : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>
          </div>

          <div className="px-3 py-2">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">Context</p>
            <div className="mt-1 flex flex-wrap gap-1">
              {CONTEXT_MODES.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => apply({ ...selection, context: c.id })}
                  className={`rounded-full px-2.5 py-1 text-xs transition-colors ${
                    selection.context === c.id
                      ? "bg-cyan-600 text-white"
                      : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
                  }`}
                >
                  {c.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

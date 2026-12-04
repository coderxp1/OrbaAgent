"use client";

import { Check, ChevronDown, Eye, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Mode = "standard" | "read-only";
const choices = [
  { id: "standard", title: "Standard approvals", description: "Use authorized tools and follow Orba’s approval rules.", icon: ShieldCheck },
  { id: "read-only", title: "Read only", description: "Inspect information without changes or command execution.", icon: Eye },
] as const;

export function ApprovalPicker({ value, onChange }: { value: Mode; onChange: (mode: Mode) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const current = choices.find((choice) => choice.id === value) ?? choices[0];

  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  return (
    <div ref={root} className="relative shrink-0" onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }} onKeyDown={(event) => {
      if (event.key === "Escape" && open) {
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }
    }}>
      <button ref={trigger} type="button" aria-expanded={open}
        className="inline-flex items-center gap-1.5 rounded-full bg-white/[0.07] px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-white/10 focus-visible:outline focus-visible:outline-blue-400"
        onClick={() => setOpen(!open)}>
        <current.icon aria-hidden className="size-3.5 text-sky-300" />
        {current.title}
        <ChevronDown aria-hidden className="size-3 text-zinc-400" />
      </button>
      {open && (
        <div role="group" aria-label="Tool permissions"
          className="absolute bottom-full left-0 z-30 mb-2 w-72 max-w-[calc(100vw-4rem)] rounded-2xl border border-white/10 bg-[#25272c] p-1.5 shadow-xl shadow-black/40">
          <p className="px-2.5 pb-1.5 pt-1.5 text-xs text-zinc-400">How should Orba handle tool actions?</p>
          {choices.map(({ id, title, description, icon: Icon }) => (
            <button type="button" key={id} aria-pressed={value === id}
              className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-white/10 focus-visible:outline focus-visible:outline-blue-400"
              onClick={() => { onChange(id); setOpen(false); trigger.current?.focus(); }}>
              <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-sky-300" />
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium text-zinc-100">{title}</span>
                <span className="mt-0.5 block text-[11px] leading-4 text-zinc-400">{description}</span>
              </span>
              {value === id && <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-sky-300" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

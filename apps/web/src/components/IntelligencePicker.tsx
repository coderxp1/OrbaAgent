"use client";

import { Check, ChevronDown, ChevronRight } from "lucide-react";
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
 * Composer-integrated Orba Intelligence selector, matching the approved
 * reference design: a compact three-row menu (Model / Reasoning /
 * Context), each row opening its own submenu beside the main menu. The
 * reasoning submenu is a five-position slider. No iconography — clean
 * Orba typography only.
 *
 * The selection persists per conversation and is sent with every chat
 * request, where the server resolves it into an actual route.
 */

type Submenu = "model" | "reasoning" | "context" | null;

const ROW_TOP: Record<Exclude<Submenu, null>, number> = { model: 4, reasoning: 44, context: 84 };

function formatTokens(n: number): string {
  return n.toLocaleString("en-US");
}

export function IntelligencePicker({
  conversationId,
  onChange,
}: {
  conversationId: string;
  onChange?: (selection: IntelligenceSelection) => void;
}) {
  const [open, setOpen] = useState(false);
  const [submenu, setSubmenu] = useState<Submenu>(null);
  const [selection, setSelection] = useState<IntelligenceSelection>(() => loadSelection(conversationId));
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSelection(loadSelection(conversationId));
  }, [conversationId]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        setOpen(false);
        setSubmenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Two-stage dismissal, like native menus: the first Escape closes
      // an open submenu, the second closes the menu itself.
      if (submenu) {
        setSubmenu(null);
      } else {
        setOpen(false);
      }
      e.stopPropagation();
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, submenu]);

  const apply = (next: IntelligenceSelection) => {
    setSelection(next);
    saveSelection(conversationId, next);
    onChange?.(next);
  };

  const profile = PROFILE_DEFINITIONS[selection.profile];
  const reasoningIdx = Math.max(
    0,
    REASONING_LEVELS.findIndex((r) => r.id === selection.reasoning),
  );
  const reasoningLabel = REASONING_LEVELS[reasoningIdx]?.label ?? "Medium";
  const contextLabel = CONTEXT_MODES.find((c) => c.id === selection.context)?.label ?? "Automatic";

  const rowClass = (active: boolean) =>
    `flex w-full items-center justify-between gap-6 px-3 py-2 text-[13px] transition-colors ${
      active ? "bg-white/[0.06]" : "hover:bg-white/[0.04]"
    }`;

  return (
    <div ref={rootRef} className="relative">
      <style>{`@keyframes orba-menu-in { from { opacity: 0; transform: translateY(4px) scale(.98); } to { opacity: 1; transform: translateY(0) scale(1); } }`}</style>
      <button
        type="button"
        onClick={() => {
          setOpen((v) => !v);
          setSubmenu(null);
        }}
        className="flex items-center gap-1.5 rounded-full bg-white/[0.06] px-3 py-1.5 text-[13px] font-medium text-zinc-200 transition-colors hover:bg-white/[0.1]"
        title="Choose Orba intelligence profile, reasoning and context"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span>{selectionLabel(selection)}</span>
        <ChevronDown className="h-3.5 w-3.5 text-zinc-400" />
      </button>

      {open && (
        <div className="absolute bottom-full right-0 z-50 mb-2" style={{ animation: "orba-menu-in 140ms ease-out" }}>
          <div
            role="menu"
            className="relative w-60 rounded-2xl border border-white/[0.08] bg-[#242424] py-1 shadow-2xl shadow-black/60"
          >
            <button type="button" className={rowClass(submenu === "model")} onClick={() => setSubmenu(submenu === "model" ? null : "model")}>
              <span className="text-zinc-100">Model</span>
              <span className="flex items-center gap-1 text-zinc-400">
                {profile.label}
                <ChevronRight className="h-3.5 w-3.5" />
              </span>
            </button>
            <button type="button" className={rowClass(submenu === "reasoning")} onClick={() => setSubmenu(submenu === "reasoning" ? null : "reasoning")}>
              <span className="text-zinc-100">Reasoning</span>
              <span className="flex items-center gap-1 text-zinc-400">
                {reasoningLabel}
                <ChevronRight className="h-3.5 w-3.5" />
              </span>
            </button>
            <button type="button" className={rowClass(submenu === "context")} onClick={() => setSubmenu(submenu === "context" ? null : "context")}>
              <span className="text-zinc-100">Context</span>
              <span className="flex items-center gap-1 text-zinc-400">
                {contextLabel}
                <ChevronRight className="h-3.5 w-3.5" />
              </span>
            </button>

            {submenu === "model" && (
              <div
                role="menu"
                className="absolute right-full top-0 mr-2 w-72 rounded-2xl border border-white/[0.08] bg-[#242424] p-1.5 shadow-2xl shadow-black/60"
                style={{ animation: "orba-menu-in 140ms ease-out" }}
              >
                {PROFILE_ORDER.map((id) => {
                  const def = PROFILE_DEFINITIONS[id];
                  const active = selection.profile === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => apply({ ...selection, profile: id, reasoning: def.defaultReasoning })}
                      className={`flex w-full items-start justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors ${
                        active ? "bg-white/[0.06]" : "hover:bg-white/[0.04]"
                      }`}
                    >
                      <span>
                        <span className="block text-[13px] font-medium text-zinc-100">{def.label}</span>
                        <span className="block text-xs leading-snug text-zinc-400">{def.description}</span>
                      </span>
                      {active && <Check className="mt-0.5 h-4 w-4 shrink-0 text-zinc-100" />}
                    </button>
                  );
                })}
              </div>
            )}

            {submenu === "reasoning" && (
              <div
                role="menu"
                className="absolute right-full mr-2 w-72 rounded-2xl border border-white/[0.08] bg-[#242424] px-4 pb-3 pt-3 shadow-2xl shadow-black/60"
                style={{ top: ROW_TOP.reasoning, animation: "orba-menu-in 140ms ease-out" }}
              >
                <p className="text-center text-[13px] font-medium text-zinc-100">{reasoningLabel}</p>
                <ReasoningSlider
                  index={reasoningIdx}
                  onChange={(idx) => apply({ ...selection, reasoning: REASONING_LEVELS[idx].id })}
                />
                <div className="mt-1 flex justify-between text-[10px] text-zinc-500">
                  <span>Minimal</span>
                  <span>Maximum</span>
                </div>
                <p className="mt-2.5 text-xs leading-snug text-zinc-400">
                  Higher reasoning consumes more usage and may take longer.
                </p>
              </div>
            )}

            {submenu === "context" && (
              <div
                role="menu"
                className="absolute right-full mr-2 w-72 rounded-2xl border border-white/[0.08] bg-[#242424] p-1.5 shadow-2xl shadow-black/60"
                style={{ top: ROW_TOP.context, animation: "orba-menu-in 140ms ease-out" }}
              >
                {CONTEXT_MODES.map((mode) => {
                  const active = selection.context === mode.id;
                  const budget =
                    mode.windowFraction == null
                      ? "Chosen per task"
                      : `${formatTokens(Math.floor(profile.modelContextWindow * mode.windowFraction))} tokens`;
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      onClick={() => apply({ ...selection, context: mode.id })}
                      className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors ${
                        active ? "bg-white/[0.06]" : "hover:bg-white/[0.04]"
                      }`}
                    >
                      <span>
                        <span className="block text-[13px] font-medium text-zinc-100">{mode.label}</span>
                        <span className="block text-xs text-zinc-500">{budget}</span>
                      </span>
                      {active && <Check className="h-4 w-4 shrink-0 text-zinc-100" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ReasoningSlider({ index, onChange }: { index: number; onChange: (idx: number) => void }) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const setFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    onChange(Math.round(ratio * (REASONING_LEVELS.length - 1)));
  };

  return (
    <div
      ref={trackRef}
      className="relative mt-3 h-6 cursor-pointer touch-none select-none"
      onPointerDown={(e) => {
        dragging.current = true;
        (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
        setFromClientX(e.clientX);
      }}
      onPointerMove={(e) => {
        if (dragging.current) setFromClientX(e.clientX);
      }}
      onPointerUp={() => {
        dragging.current = false;
      }}
      role="slider"
      aria-label="Reasoning level"
      aria-valuemin={0}
      aria-valuemax={REASONING_LEVELS.length - 1}
      aria-valuenow={index}
      aria-valuetext={REASONING_LEVELS[index]?.label}
    >
      <div className="absolute left-0 right-0 top-1/2 h-[3px] -translate-y-1/2 rounded-full bg-white/[0.14]" />
      {REASONING_LEVELS.map((level, i) => (
        <span
          key={level.id}
          className="absolute top-1/2 h-1 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-zinc-500"
          style={{ left: `${(i / (REASONING_LEVELS.length - 1)) * 100}%` }}
        />
      ))}
      <span
        className="absolute top-1/2 h-[18px] w-[18px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-md shadow-black/50 transition-[left] duration-150"
        style={{ left: `${(index / (REASONING_LEVELS.length - 1)) * 100}%` }}
      />
    </div>
  );
}

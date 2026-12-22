"use client";

import { Wrench } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Skill registration cards (SKILLS-ENGINE-DESIGN §5 step 3): when
 * an agent, working from a capability gap it could not serve,
 * drafts a new skill, the draft appears here for the user's
 * decision — name, declared permissions, dependencies, test plan,
 * provenance, and the full content for inspection. Nothing is
 * registered until the user approves; approval installs the skill
 * as agent-authored, and an executable skill still has to pass
 * sandbox validation before it can be enabled.
 */

interface SkillDraftView {
  id: string;
  status: "pending" | "approved";
  name: string;
  description: string;
  markdown: string;
  files: { path: string; size: number }[];
  manifest: {
    executables: { name: string; entry: string }[];
    requires: { tool: string; scope?: string }[];
    dependencies: { executables: string[] };
    tests: { name: string; entry: string; expectExit: number }[];
  };
  provenance: {
    authoringRun: string;
    gap: { capability: string; description: string } | null;
    parentClaim: string | null;
  };
  registeredSkillId: string | null;
}

export function SkillRegistrationCard({ conversationId }: { conversationId: string }) {
  const [drafts, setDrafts] = useState<SkillDraftView[]>([]);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [justDecided, setJustDecided] = useState<Record<string, string>>({});
  const [decisionErrors, setDecisionErrors] = useState<Record<string, string>>({});
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch(
        `/api/skills/drafts?c=${encodeURIComponent(conversationId)}`,
        { cache: "no-store" },
      );
      if (!response.ok) return;
      const data = (await response.json()) as { drafts: SkillDraftView[] };
      setDrafts(data.drafts ?? []);
    } catch {
      // The card is best-effort UI; registration control lives server-side.
    }
  }, [conversationId]);

  useEffect(() => {
    void load();
    timer.current = setInterval(() => void load(), 3_000);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [load]);

  const decide = useCallback(
    async (draftId: string, decision: "approve" | "reject") => {
      setDeciding(draftId);
      try {
        const response = await fetch("/api/skills/drafts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ draftId, decision }),
        });
        if (response.ok) {
          setJustDecided((prev) => ({
            ...prev,
            [draftId]: decision === "approve" ? "Skill registered" : "Draft discarded",
          }));
          setDecisionErrors((prev) => {
            const next = { ...prev };
            delete next[draftId];
            return next;
          });
          await load();
        } else {
          let message = "That draft is no longer actionable.";
          try {
            const body = (await response.json()) as { error?: unknown };
            if (typeof body.error === "string" && body.error) message = body.error;
          } catch {
            // Keep the generic message.
          }
          setDecisionErrors((prev) => ({ ...prev, [draftId]: message }));
          await load();
        }
      } finally {
        setDeciding(null);
      }
    },
    [load],
  );

  const pending = drafts.filter((draft) => draft.status === "pending");
  const registered = drafts.filter(
    (draft) => draft.status === "approved" && justDecided[draft.id],
  );
  if (!pending.length && !registered.length) return null;

  return (
    <div className="px-4 pb-2">
      <div className="mx-auto flex max-w-3xl flex-col gap-2">
        {pending.map((draft) => (
          <div
            key={draft.id}
            className="rounded-2xl border border-sky-500/30 bg-[#17202a] p-4 shadow-xl"
            role="alertdialog"
            aria-label="Skill registration request"
          >
            <div className="flex items-start gap-3">
              <Wrench className="mt-0.5 h-5 w-5 shrink-0 text-sky-400" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-white">
                  Register a new skill: {draft.name}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-zinc-300">{draft.description}</p>
                {draft.provenance.gap ? (
                  <p className="mt-1 text-[11px] text-zinc-500">
                    Drafted because this conversation needed a capability Orba does not have yet:{" "}
                    {draft.provenance.gap.description}
                  </p>
                ) : null}
                <p className="mt-1 text-[11px] text-zinc-500">
                  Authored by an agent run. Approving registers the skill under your account;
                  it does not grant any permission.
                  {draft.manifest.executables.length
                    ? " This skill carries executable components and stays disabled until it passes sandbox validation."
                    : ""}
                  {draft.provenance.parentClaim
                    ? ` Derived from ${draft.provenance.parentClaim}.`
                    : ""}
                </p>
                {draft.manifest.requires.length ? (
                  <p className="mt-1 text-[11px] text-zinc-400">
                    Declared operations it will ask about:{" "}
                    {draft.manifest.requires.map((entry) => entry.tool).join(", ")}
                  </p>
                ) : null}
                {draft.manifest.dependencies.executables.length ? (
                  <p className="mt-1 text-[11px] text-zinc-400">
                    Needs on the worker: {draft.manifest.dependencies.executables.join(", ")}
                  </p>
                ) : null}
                {draft.manifest.tests.length ? (
                  <p className="mt-1 text-[11px] text-zinc-400">
                    Validation tests: {draft.manifest.tests.map((test) => test.name).join(", ")}
                  </p>
                ) : null}
                <details className="mt-2">
                  <summary className="cursor-pointer text-[11px] font-medium text-sky-300">
                    Inspect the full skill content
                    {draft.files.length
                      ? ` and ${draft.files.length} component file${draft.files.length === 1 ? "" : "s"}`
                      : ""}
                  </summary>
                  <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-black/30 p-3 font-mono text-[11px] leading-relaxed text-zinc-300">
                    {draft.markdown}
                  </pre>
                </details>
                {decisionErrors[draft.id] ? (
                  <p className="mt-1 text-[11px] font-medium text-red-300">
                    {decisionErrors[draft.id]}
                  </p>
                ) : null}
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={deciding === draft.id}
                    onClick={() => void decide(draft.id, "reject")}
                    className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/5 disabled:opacity-50"
                  >
                    Discard draft
                  </button>
                  <button
                    type="button"
                    disabled={deciding === draft.id}
                    onClick={() => void decide(draft.id, "approve")}
                    className="rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 disabled:opacity-50"
                  >
                    Register skill
                  </button>
                </div>
              </div>
            </div>
          </div>
        ))}
        {registered.map((draft) => (
          <div
            key={draft.id}
            className="rounded-xl border border-zinc-800 bg-[#18181b] px-4 py-2 text-xs text-zinc-400"
          >
            {justDecided[draft.id]}: <span className="font-mono text-zinc-500">{draft.name}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

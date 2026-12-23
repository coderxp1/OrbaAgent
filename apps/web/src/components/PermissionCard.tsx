"use client";

import { ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * In-conversation permission cards (paul, 2026-12-08 UX
 * standard): when an agent's bridge call needs the user's
 * permission, the request appears here — what the agent wants to
 * do, in plain language — with Deny / Allow once / Always allow.
 * The decision is posted to the same store the MCP endpoint
 * enforces, so the card is wired to real authorization: nothing
 * runs until the user decides, and "Always allow" is a standing,
 * revocable policy (Settings → Permissions).
 */

interface PermissionRequestView {
  id: string;
  tool: string;
  summary: string;
  status: "pending" | "allowed" | "denied" | "expired";
  decision: string | null;
  createdAt: number;
  decidedAt: number | null;
  // Cycle 126: whether the creating run is still active, and the
  // resumption dispatch outcome once an approval has been acted
  // on. The card renders both truthfully instead of assuming the
  // agent is always paused on a pending card.
  runState?: "active" | "ended" | "unknown";
  dispatchStatus?: "claimed" | "executed" | "failed" | "unknown" | null;
  dispatchOutcome?: string | null;
}

const TOOL_LABELS: Record<string, string> = {
  project_run_command: "Run a command in your workspace",
  project_patch_file: "Edit a file in your workspace",
};

type Decision = "allow_once" | "always_allow" | "deny_once" | "always_deny";

export function PermissionCard({ conversationId }: { conversationId: string }) {
  const [requests, setRequests] = useState<PermissionRequestView[]>([]);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [justDecided, setJustDecided] = useState<Record<string, string>>({});
  const [decisionErrors, setDecisionErrors] = useState<Record<string, string>>({});
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch(
        `/api/chat/permissions?c=${encodeURIComponent(conversationId)}`,
        { cache: "no-store" },
      );
      if (!response.ok) return;
      const data = (await response.json()) as { requests: PermissionRequestView[] };
      setRequests(data.requests ?? []);
    } catch {
      // The card is best-effort UI; enforcement lives server-side.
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
    async (requestId: string, decision: Decision) => {
      setDeciding(requestId);
      try {
        const response = await fetch("/api/chat/permissions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestId, decision }),
        });
        if (response.ok) {
          setJustDecided((prev) => ({
            ...prev,
            [requestId]:
              decision === "allow_once"
                ? "Allowed once"
                : decision === "always_allow"
                  ? "Always allowed — change this in Settings → Permissions"
                  : decision === "always_deny"
                    ? "Blocked — this tool is now off until you change Settings → Permissions"
                    : "Denied",
          }));
          setDecisionErrors((prev) => {
            const next = { ...prev };
            delete next[requestId];
            return next;
          });
          await load();
        } else {
          // The request is no longer actionable (cycle 115: its
          // run ended and the request expired, or it was already
          // decided). Say so on the card, then reload — the stored
          // state replaces this card with its true final state.
          let message = "That request is no longer actionable.";
          try {
            const body = (await response.json()) as { error?: unknown };
            if (typeof body.error === "string" && body.error) message = body.error;
          } catch {
            // Keep the generic message.
          }
          setDecisionErrors((prev) => ({ ...prev, [requestId]: message }));
          await load();
        }
      } finally {
        setDeciding(null);
      }
    },
    [load],
  );

  const pending = requests.filter((request) => request.status === "pending");
  const decidedNotes = requests.filter(
    (request) => request.status !== "pending" && request.status !== "expired" && justDecided[request.id],
  );
  // Approvals the resumption dispatcher has acted on (cycle 126)
  // render their stored outcome persistently — after a reload
  // too, not only in the session that clicked.
  const dispatchNotes = requests.filter(
    (request) => request.status === "allowed" && request.dispatchOutcome && !justDecided[request.id],
  );
  // Expired requests render from the stored record (cycle 115), so
  // a card whose request lapsed shows its true state after a
  // reload too — never as a still-actionable prompt.
  const expired = requests.filter((request) => request.status === "expired");
  if (!pending.length && !decidedNotes.length && !dispatchNotes.length && !expired.length) return null;

  return (
    <div className="px-4 pb-2">
      <div className="mx-auto flex max-w-3xl flex-col gap-2">
        {pending.map((request) => (
          <div
            key={request.id}
            className="rounded-2xl border border-amber-500/30 bg-[#1c1917] p-4 shadow-xl"
            role="alertdialog"
            aria-label="Permission request"
          >
            <div className="flex items-start gap-3">
              <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-white">
                  {TOOL_LABELS[request.tool] ?? "Run an operation in your workspace"}
                </div>
                <p className="mt-1 break-words font-mono text-xs leading-relaxed text-zinc-300">
                  {request.summary}
                </p>
                <p className="mt-1 text-[11px] text-zinc-500">
                  {request.runState === "active"
                    ? "The agent is paused on this step. Nothing runs until you decide."
                    : request.runState === "ended"
                      ? "This run has ended. If you allow it, Orba will run this once and report the result here."
                      : "Nothing runs until you decide. If the run that asked has ended, allowing will run this once and Orba will report the result here."}
                </p>
                {decisionErrors[request.id] ? (
                  <p className="mt-1 text-[11px] font-medium text-red-300">
                    {decisionErrors[request.id]}
                  </p>
                ) : null}
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={deciding === request.id}
                    onClick={() => void decide(request.id, "deny_once")}
                    className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/5 disabled:opacity-50"
                  >
                    Deny
                  </button>
                  <button
                    type="button"
                    disabled={deciding === request.id}
                    onClick={() => void decide(request.id, "allow_once")}
                    className="rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 disabled:opacity-50"
                  >
                    Allow once
                  </button>
                  <button
                    type="button"
                    disabled={deciding === request.id}
                    onClick={() => void decide(request.id, "always_allow")}
                    className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/5 disabled:opacity-50"
                  >
                    Always allow
                  </button>
                  <button
                    type="button"
                    disabled={deciding === request.id}
                    onClick={() => void decide(request.id, "always_deny")}
                    className="rounded-lg px-3 py-1.5 text-xs font-medium text-red-300 hover:bg-red-500/10 disabled:opacity-50"
                  >
                    Always block
                  </button>
                </div>
              </div>
            </div>
          </div>
        ))}
        {decidedNotes.map((request) => (
          <div
            key={request.id}
            className="rounded-xl border border-zinc-800 bg-[#18181b] px-4 py-2 text-xs text-zinc-400"
          >
            {justDecided[request.id]}: <span className="font-mono text-zinc-500">{request.summary.slice(0, 120)}</span>
          </div>
        ))}
        {dispatchNotes.map((request) => (
          <div
            key={request.id}
            className="rounded-xl border border-zinc-800 bg-[#18181b] px-4 py-2 text-xs text-zinc-400"
          >
            {request.dispatchOutcome}{" "}
            <span className="font-mono text-zinc-500">{request.summary.slice(0, 120)}</span>
          </div>
        ))}
        {expired.map((request) => (
          <div
            key={request.id}
            className="rounded-xl border border-zinc-800 bg-[#18181b] px-4 py-2 text-xs text-zinc-400"
          >
            Expired — this was not decided in time, so it did not run:{" "}
            <span className="font-mono text-zinc-500">{request.summary.slice(0, 120)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

"use client";

import { Gift, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

/**
 * Plan summary for the sidebar, fed by GET /api/billing/status.
 *
 * The card renders exactly the contract that route serves today
 * (`@/lib/billing/status`): the account's plan, how it was granted,
 * and when the entitlement expires. The route carries no usage
 * counters, so the card shows none — an earlier version of this card
 * was written against a contract with per-run usage and trial states
 * that this route never returns, which left it permanently blank.
 */
type Billing = {
  allowed: boolean;
  state: "paid" | "manual" | "free";
  plan: "free" | "pro" | "enterprise";
  expiresAt: string | null;
};

const PLAN_LABELS: Record<Billing["plan"], string> = {
  free: "Free",
  pro: "Pro",
  enterprise: "Enterprise",
};

const STATE_LINES: Record<Billing["state"], string> = {
  paid: "Paid plan",
  manual: "Granted by the Orba team",
  free: "Free plan",
};

export function AccountUsageCard({
  isGenerating,
  accountPlan,
}: { isGenerating: boolean; accountPlan: string | null }) {
  const [account, setAccount] = useState<Billing | null>(null);
  const [loadState, setLoadState] = useState("Loading plan");
  const credits = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (isGenerating) return;
    const controller = new AbortController();
    fetch("/api/billing/status", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (response.status === 401) {
          setLoadState("Sign in to see your plan");
          return;
        }
        if (!response.ok) {
          setLoadState("Plan unavailable");
          return;
        }
        setAccount((await response.json()) as Billing);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadState("Plan unavailable");
      });
    return () => controller.abort();
  }, [isGenerating]);

  const planLabel = account
    ? PLAN_LABELS[account.plan]
    : accountPlan === "pro"
      ? "Pro"
      : accountPlan === "enterprise"
        ? "Enterprise"
        : accountPlan === "free"
          ? "Free"
          : null;

  return (
    <section className="rounded-xl border border-[#2b2b2b] bg-[#1a1a1a] p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold text-zinc-200">Plan</h2>
        {planLabel && (
          <span className="rounded-full bg-zinc-700 px-2 py-0.5 text-zinc-100">{planLabel}</span>
        )}
      </div>
      {account ? (
        <div className="mt-1 space-y-0.5 text-zinc-400">
          <p>{STATE_LINES[account.state]}</p>
          {account.expiresAt && (
            <p>
              Access until{" "}
              <time dateTime={account.expiresAt}>
                {new Date(account.expiresAt).toLocaleDateString()}
              </time>
            </p>
          )}
        </div>
      ) : (
        <p className="mt-1 text-zinc-400">{loadState}</p>
      )}
      <div className="mt-2 flex items-center justify-between gap-2">
        <a href="/pricing#billing" className="text-zinc-300 underline underline-offset-2">
          View plans
        </a>
        <button
          type="button"
          aria-label="Extra credits"
          onClick={() => credits.current?.showModal()}
          className="rounded-md p-1.5 text-blue-400 hover:bg-zinc-800"
        >
          <Gift className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <dialog
        ref={credits}
        aria-labelledby="credits-title"
        className="m-auto w-[90vw] max-w-[360px] rounded-2xl border border-zinc-700 bg-zinc-900 p-5 text-zinc-100 backdrop:bg-black/65"
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id="credits-title" className="text-base font-semibold">
            Extra credits
          </h2>
          <form method="dialog">
            <button
              type="submit"
              aria-label="Close extra credits"
              className="rounded-md p-1 hover:bg-zinc-800"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </form>
        </div>
        <p className="mt-3 text-sm text-zinc-300">
          Extra credit purchases are coming with billing.
        </p>
      </dialog>
    </section>
  );
}

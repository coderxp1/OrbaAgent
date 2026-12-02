"use client";

import { Gift, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Usage = {
  runs: number;
  images: number;
  runLimit: number;
  imageLimit: number;
};

type Billing = {
  plan: "basic" | "pro" | null;
  state: "paid" | "trial" | "expired";
  usage: Usage | null;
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
          setLoadState("Sign in to see usage");
          return;
        }
        if (!response.ok) {
          setLoadState(response.status === 404 ? "Billing coming soon" : "Usage unavailable");
          return;
        }
        setAccount(await response.json());
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadState("Usage unavailable");
      });
    return () => controller.abort();
  }, [isGenerating]);

  const usage = account?.usage;
  const effectivePlan = account ? account.plan : accountPlan;
  const plan = effectivePlan === "pro" ? "Pro" : effectivePlan === "basic" ? "Basic" : null;
  return (
    <section className="rounded-xl border border-[#2b2b2b] bg-[#1a1a1a] p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold text-zinc-200">Plan &amp; usage</h2>
        {plan && <span className="rounded-full bg-zinc-700 px-2 py-0.5 text-zinc-100">{plan}</span>}
      </div>
      {account?.state === "trial" && <p className="mt-1 text-zinc-400">7-day trial</p>}
      {account?.state === "expired" && <p className="mt-1 text-zinc-400">Access ended</p>}
      {usage ? (
        <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-2 gap-y-1 text-zinc-400">
          <dt>AI runs</dt>
          <dd className="text-zinc-200">
            {usage.runs} / {usage.runLimit}
          </dd>
          <dt>Images</dt>
          <dd className="text-zinc-200">
            {usage.images} / {usage.imageLimit}
          </dd>
        </dl>
      ) : (
        !account && <p className="mt-2 text-zinc-400">{loadState}</p>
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

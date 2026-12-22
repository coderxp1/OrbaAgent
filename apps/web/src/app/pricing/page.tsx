"use client";

import { ArrowRight, Check, Cpu, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import {
  PUBLIC_PLANS,
  type BillingCycle,
  formatPrice,
  periodLabel,
  priceForCycle,
} from "@/lib/billing/plans";

export default function PricingPage() {
  const [billingCycle, setBillingCycle] = useState<BillingCycle>("monthly");

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 font-sans antialiased selection:bg-cyan-500/20 selection:text-cyan-300">
      {/* Top Navbar */}
      <header className="sticky top-0 z-50 border-b border-zinc-800/80 bg-zinc-950/80 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-4">
          <Link href="/" className="flex items-center gap-2.5 group">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-zinc-900 border border-zinc-700 text-cyan-400 group-hover:border-cyan-500 transition-colors">
              <Cpu className="h-4 w-4" />
            </div>
            <span className="text-base font-bold tracking-tight text-white">
              Orba<span className="text-zinc-500 text-xs ml-1 font-mono">dev</span>
            </span>
          </Link>

          <nav className="hidden md:flex items-center gap-8 text-sm font-medium text-zinc-400">
            <Link href="/#features" className="hover:text-zinc-100 transition-colors">
              Features
            </Link>
            <Link href="/#workflow" className="hover:text-zinc-100 transition-colors">
              Workflow
            </Link>
            <Link href="/pricing" className="text-white font-semibold">
              Pricing
            </Link>
          </nav>

          <div className="flex items-center gap-4">
            <Link
              href="/app"
              className="inline-flex items-center gap-2 rounded-lg bg-cyan-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-cyan-400 transition-colors"
            >
              Open Orba
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>
        </div>
      </header>

      {/* Hero Header */}
      <section className="pt-16 pb-12 px-6 text-center">
        <div className="mx-auto max-w-3xl">
          <h1 className="text-4xl font-extrabold tracking-tight text-white mb-4">
            Simple, honest pricing
          </h1>
          <p className="text-base text-zinc-400 leading-relaxed mb-8">
            Two plans, priced exactly as shown. Every plan starts with a 7-day free trial.
          </p>

          {/* Billing Cycle Toggle — switches the price shown on every card */}
          <div className="inline-flex items-center gap-3 rounded-full border border-zinc-800 bg-zinc-900 p-1">
            <button
              type="button"
              onClick={() => setBillingCycle("monthly")}
              className={`rounded-full px-4 py-1.5 text-xs font-semibold transition-colors ${
                billingCycle === "monthly"
                  ? "bg-zinc-800 text-white shadow-sm"
                  : "text-zinc-400 hover:text-white"
              }`}
            >
              Monthly
            </button>
            <button
              type="button"
              onClick={() => setBillingCycle("annual")}
              className={`rounded-full px-4 py-1.5 text-xs font-semibold transition-colors ${
                billingCycle === "annual"
                  ? "bg-cyan-500 text-zinc-950 font-bold"
                  : "text-zinc-400 hover:text-white"
              }`}
            >
              Annual
            </button>
          </div>
        </div>
      </section>

      {/* Pricing Cards Grid */}
      <section id="billing" className="py-12 px-6 max-w-5xl mx-auto">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 items-stretch">
          {PUBLIC_PLANS.map((plan) => (
            <div
              key={plan.id}
              className={`rounded-2xl border flex flex-col justify-between p-8 relative transition-all ${
                plan.isPopular
                  ? "border-cyan-500 bg-zinc-900 shadow-xl shadow-cyan-950/20"
                  : "border-zinc-800 bg-zinc-900/60 hover:border-zinc-700"
              }`}
            >
              {plan.isPopular && (
                <div className="absolute -top-3.5 left-1/2 -translate-x-1/2 rounded-full bg-cyan-500 px-3 py-0.5 text-[11px] font-bold text-zinc-950 uppercase tracking-wider">
                  Most popular
                </div>
              )}

              <div>
                <h3 className="text-xl font-bold text-white mb-2">{plan.name}</h3>
                <p className="text-xs text-zinc-400 min-h-[40px] leading-relaxed mb-6">
                  {plan.description}
                </p>

                <div className="mb-6 border-b border-zinc-800/80 pb-6">
                  <div className="flex items-baseline gap-1">
                    <span className="text-3xl font-extrabold text-white">
                      {formatPrice(priceForCycle(plan, billingCycle))}
                    </span>
                    <span className="text-xs text-zinc-400">{periodLabel(billingCycle)}</span>
                  </div>
                  <div className="mt-2 inline-block rounded-md bg-zinc-800/60 px-2.5 py-1 font-mono text-[11px] text-cyan-400 font-medium">
                    {plan.trialDays}-day free trial included
                  </div>
                </div>

                <div className="space-y-3 mb-8">
                  <div className="text-xs font-semibold text-zinc-300 uppercase tracking-wider">
                    Included
                  </div>
                  {plan.features.map((feature) => (
                    <div key={feature} className="flex items-start gap-2.5 text-xs text-zinc-300">
                      <Check className="h-4 w-4 text-cyan-400 shrink-0 mt-0.5" />
                      <span>{feature}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <Link
                  href="/app"
                  className={`w-full inline-flex items-center justify-center gap-2 rounded-lg py-3 text-xs font-semibold transition-colors shadow-sm ${
                    plan.isPopular
                      ? "bg-cyan-500 text-zinc-950 hover:bg-cyan-400"
                      : "bg-zinc-800 text-white hover:bg-zinc-750"
                  }`}
                >
                  Open Orba
                  <ArrowRight className="h-3.5 w-3.5" />
                </Link>
              </div>
            </div>
          ))}
        </div>

        <p className="mt-8 text-center text-xs text-zinc-500 leading-relaxed">
          Checkout is not available in the app yet. The prices above are the live Basic and
          Pro rates; trials and subscriptions are currently set up by the Orba team, and
          this page will link straight to checkout as soon as it is live.
        </p>
      </section>

      {/* Data Protection Banner */}
      <section className="py-12 px-6 max-w-5xl mx-auto border-t border-zinc-800/80 mt-8">
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/80 p-6 flex flex-col sm:flex-row items-center gap-5">
          <div className="h-10 w-10 rounded-lg bg-cyan-950 border border-cyan-800 text-cyan-400 flex items-center justify-center shrink-0">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <h4 className="text-base font-semibold text-white mb-1">Your workspace stays yours</h4>
            <p className="text-xs text-zinc-400 leading-relaxed">
              Conversations, projects and generated files are stored against your own Orba
              workspace and are only visible to your account, on every plan.
            </p>
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-zinc-800 bg-zinc-950 py-12 px-6 mt-16">
        <div className="mx-auto max-w-7xl flex flex-col sm:flex-row items-center justify-between gap-6">
          <div className="flex items-center gap-2">
            <Cpu className="h-4 w-4 text-cyan-400" />
            <span className="text-sm font-bold text-white">Orba</span>
            <span className="text-xs text-zinc-500 font-mono">orbaagent.dev</span>
          </div>

          <div className="flex items-center gap-6 text-xs text-zinc-400 font-medium">
            <Link href="/" className="hover:text-white transition-colors">
              Home
            </Link>
            <Link href="/pricing" className="text-white font-semibold">
              Pricing
            </Link>
            <Link href="/app" className="hover:text-white transition-colors">
              Agent Studio
            </Link>
          </div>

          <div className="text-xs text-zinc-500 font-mono">
            © {new Date().getFullYear()} Orba Platform. All rights reserved.
          </div>
        </div>
      </footer>
    </div>
  );
}

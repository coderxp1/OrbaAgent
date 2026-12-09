"use client";

import { PlatformConnectionView, VisualDuplicationView } from "@/components/SettingsViews";
import { ArrowLeft } from "lucide-react";

/**
 * Direct route for the owner Platform connection page (the same
 * view as Connections → Features → Platform connection), so the
 * platform setup has a stable URL:
 * /app/integrations/platform-connection
 */
export default function PlatformConnectionPage() {
  return (
    <main className="min-h-screen scheme-dark bg-[#111112] px-4 py-10 text-zinc-100">
      <div className="mx-auto max-w-5xl space-y-7">
        <header>
          <a
            href="/app"
            aria-label="Back to Orba"
            className="inline-flex items-center gap-3 text-zinc-400 hover:text-white"
          >
            <ArrowLeft size={16} aria-hidden="true" />
            <img
              src="/brand/orba-logo.webp"
              width={96}
              height={35}
              className="h-9 w-auto"
              alt="Orba"
            />
          </a>
          <h1 className="mt-5 text-3xl font-semibold tracking-tight">Platform connection</h1>
          <p className="mt-2 max-w-3xl text-zinc-300">
            The platform-level connection between the Langdock workspace and Orba. It is
            restricted to the workspace owner, separate from your personal MCP key and
            from the external servers your agents use.
          </p>
        </header>
        <PlatformConnectionView />
        <VisualDuplicationView />
      </div>
    </main>
  );
}

"use client";

import { PermissionsView } from "@/components/SettingsViews";

export default function PermissionsSettings() {
  return (
    <main className="min-h-screen bg-zinc-950 px-6 py-10 text-zinc-100">
      <section className="mx-auto max-w-3xl space-y-5">
        <a href="/app" className="text-sm text-zinc-400 hover:text-white">← Back to Orba</a>
        <h1 className="text-3xl font-semibold">Permissions</h1>
        <PermissionsView />
      </section>
    </main>
  );
}

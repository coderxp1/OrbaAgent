"use client";

import { Bot, Cpu, LogOut, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

interface HeaderProps {
  activeTraceId: string | null;
  onClearChat: () => void;
}

export function Header({ activeTraceId, onClearChat }: HeaderProps) {
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      // The server clears the session cookie; the browser then holds no
      // credential at all.
      // Revokes the account session (Supabase) and clears every session cookie.
      await fetch("/api/auth/logout", { method: "POST" });
      await fetch("/api/auth/session", { method: "DELETE" }).catch(() => undefined);
    } finally {
      setSigningOut(false);
      router.replace("/login");
      router.refresh();
    }
  }

  return (
    <header className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800 bg-zinc-950 px-6 py-4 text-zinc-100">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-tr from-cyan-600 to-indigo-600 shadow-md shadow-cyan-950/50">
          <Bot className="h-6 w-6 text-white" />
        </div>
        <div>
          <div className="flex items-center gap-2">
            <a
              href="/"
              className="font-bold text-lg tracking-tight hover:text-cyan-400 transition-colors"
            >
              OrbaAgent
            </a>
            <span className="rounded-md border border-cyan-500/30 bg-cyan-950/50 px-2 py-0.5 font-medium text-cyan-400 text-xs">
              Autonomous Agent Engine
            </span>
          </div>
          <div className="flex items-center gap-3 text-xs text-zinc-400">
            <a href="/" className="hover:text-white transition-colors">
              Home
            </a>
            <span>•</span>
            <a href="/pricing" className="hover:text-white transition-colors">
              Pricing
            </a>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2 rounded-lg border border-cyan-800/40 bg-cyan-950/30 px-3 py-1.5 text-xs font-medium text-cyan-300">
          <Cpu className="h-4 w-4 text-cyan-400" />
          <span>Auto-Intelligence Router</span>
        </div>

        {activeTraceId && (
          <span className="hidden sm:inline-block rounded-md bg-zinc-900 px-2.5 py-1 font-mono text-xs text-zinc-400 border border-zinc-800">
            Trace: {activeTraceId.slice(0, 14)}...
          </span>
        )}

        <button
          onClick={onClearChat}
          type="button"
          className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 transition-colors"
          title="Clear Conversation"
        >
          <Trash2 className="h-3.5 w-3.5" />
          Clear
        </button>

        <button
          onClick={signOut}
          type="button"
          disabled={signingOut}
          className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 transition-colors disabled:opacity-50"
          title="Sign out and clear the session cookie"
        >
          <LogOut className="h-3.5 w-3.5" />
          Sign out
        </button>
      </div>
    </header>
  );
}

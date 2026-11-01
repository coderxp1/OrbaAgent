"use client";

import {
  AuthShell,
  Field,
  Notice,
  inputClass,
  primaryButtonClass,
} from "@/components/auth/AuthShell";
import { Loader2, MailCheck } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/forgot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      if (res.ok) setSent(true);
      else setError((await res.json().catch(() => ({})))?.error || "Request failed.");
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell
      title="Reset your password"
      subtitle="Enter your e-mail and we will send you a secure reset link."
      footer={
        <Link href="/login" className="text-zinc-300 underline hover:text-white">
          Back to sign in
        </Link>
      }
    >
      {sent ? (
        <div className="text-center">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/10 border border-emerald-500/30">
            <MailCheck className="h-6 w-6 text-emerald-400" />
          </div>
          <h2 className="text-lg font-semibold text-white">Check your inbox</h2>
          <p className="mt-2 text-sm text-zinc-400">
            If an account exists for <span className="font-medium text-zinc-200">{email}</span>, a
            reset link is on its way. The link is valid for a limited time.
          </p>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4" noValidate>
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Field id="email" label="E-mail">
            <input
              id="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={inputClass}
              placeholder="you@company.com"
            />
          </Field>
          <button type="submit" disabled={busy || !email} className={primaryButtonClass}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Send reset link
          </button>
        </form>
      )}
    </AuthShell>
  );
}

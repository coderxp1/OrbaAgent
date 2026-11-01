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
import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

function VerifyForm() {
  const params = useSearchParams();
  const [email, setEmail] = useState(params.get("email") ?? "");
  const reason = params.get("reason");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function resend(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/resend", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      if (res.ok) setSent(true);
      else setError((await res.json().catch(() => ({})))?.error || "Could not send the e-mail.");
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      {reason === "provider_unverified" ? (
        <Notice tone="info">
          The sign-in provider did not confirm ownership of this e-mail address, so we cannot trust
          it yet. Verify the address below to continue.
        </Notice>
      ) : (
        <Notice tone="info">
          Open the verification link we e-mailed you. It activates your account and signs you in.
        </Notice>
      )}
      {sent ? (
        <div className="text-center py-2">
          <MailCheck className="mx-auto mb-3 h-8 w-8 text-emerald-400" />
          <p className="text-sm text-zinc-300">
            A new verification e-mail is on its way to{" "}
            <span className="font-medium text-zinc-100">{email}</span>.
          </p>
        </div>
      ) : (
        <form onSubmit={resend} className="space-y-4" noValidate>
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
            Resend verification e-mail
          </button>
        </form>
      )}
    </div>
  );
}

export default function VerifyEmailPage() {
  return (
    <AuthShell
      title="Verify your e-mail"
      subtitle="One more step before your workspace opens."
      footer={
        <Link href="/login" className="text-zinc-300 underline hover:text-white">
          Back to sign in
        </Link>
      }
    >
      <Suspense fallback={null}>
        <VerifyForm />
      </Suspense>
    </AuthShell>
  );
}

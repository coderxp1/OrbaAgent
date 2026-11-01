"use client";

import {
  AuthShell,
  Field,
  Notice,
  inputClass,
  primaryButtonClass,
} from "@/components/auth/AuthShell";
import { Loader2, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

function ResetForm() {
  const router = useRouter();
  const params = useSearchParams();
  const invite = params.get("mode") === "invite";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessionOk, setSessionOk] = useState<boolean | null>(null);

  // The reset link established a short-lived recovery session via /auth/confirm.
  useEffect(() => {
    fetch("/api/auth/me", { cache: "no-store" })
      .then((r) => r.json())
      .then((b) => setSessionOk(Boolean(b?.account)))
      .catch(() => setSessionOk(false));
  }, []);

  const strong = password.length >= 10 && /[a-z]/i.test(password) && /\d/.test(password);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (password !== confirm) {
      setError("The passwords do not match.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        setDone(true);
        setPassword("");
        setConfirm("");
        setTimeout(() => router.replace("/app"), 1200);
        return;
      }
      setError(body?.error || "Could not update the password.");
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  if (sessionOk === null)
    return (
      <div className="flex items-center justify-center gap-2 py-6 text-sm text-zinc-400">
        <Loader2 className="h-4 w-4 animate-spin" /> Verifying link…
      </div>
    );
  if (sessionOk === false)
    return (
      <div className="space-y-4">
        <Notice tone="error">This link is no longer valid. Request a new one.</Notice>
        <Link href="/forgot-password" className={primaryButtonClass}>
          Request a new link
        </Link>
      </div>
    );
  if (done)
    return (
      <div className="text-center">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/10 border border-emerald-500/30">
          <ShieldCheck className="h-6 w-6 text-emerald-400" />
        </div>
        <h2 className="text-lg font-semibold text-white">Password updated</h2>
        <p className="mt-2 text-sm text-zinc-400">Taking you to your workspace…</p>
      </div>
    );

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      {invite ? (
        <Notice tone="success">
          Your invitation is confirmed. Choose a password to finish setting up your account.
        </Notice>
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Field id="password" label="New password" hint="10+ characters, letters and a number">
        <input
          id="password"
          type="password"
          autoComplete="new-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className={inputClass}
        />
      </Field>
      <Field id="confirm" label="Confirm password">
        <input
          id="confirm"
          type="password"
          autoComplete="new-password"
          required
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          className={inputClass}
        />
      </Field>
      <button type="submit" disabled={busy || !strong || !confirm} className={primaryButtonClass}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
        {invite ? "Set password and continue" : "Update password"}
      </button>
    </form>
  );
}

export default function ResetPasswordPage() {
  return (
    <AuthShell
      title="Choose a new password"
      subtitle="Other sessions of your account will be signed out."
    >
      <Suspense fallback={null}>
        <ResetForm />
      </Suspense>
    </AuthShell>
  );
}

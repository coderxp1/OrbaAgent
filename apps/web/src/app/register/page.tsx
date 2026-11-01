"use client";

import {
  AuthShell,
  Field,
  Notice,
  inputClass,
  primaryButtonClass,
} from "@/components/auth/AuthShell";
import { Divider, OAuthButtons } from "@/components/auth/OAuthButtons";
import { CheckCircle2, Loader2, MailCheck } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

export default function RegisterPage() {
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [open, setOpen] = useState<boolean | null>(null);

  useEffect(() => {
    fetch("/api/auth/me", { cache: "no-store" })
      .then((r) => r.json())
      .then((b) => setOpen(Boolean(b?.flags?.registrationOpen)))
      .catch(() => setOpen(false));
  }, []);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, displayName }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        setPassword("");
        setSentTo(body.email ?? email);
        return;
      }
      setError(body?.error || "Registration failed.");
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  const strong = password.length >= 10 && /[a-z]/i.test(password) && /\d/.test(password);

  return (
    <AuthShell
      title="Create your account"
      subtitle="Start with the autonomous workspace. Media generation unlocks with the Pro plan."
      footer={
        <>
          Already have an account?{" "}
          <Link href="/login" className="text-zinc-300 underline hover:text-white">
            Sign in
          </Link>
        </>
      }
    >
      {sentTo ? (
        <div className="text-center">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/10 border border-emerald-500/30">
            <MailCheck className="h-6 w-6 text-emerald-400" />
          </div>
          <h2 className="text-lg font-semibold text-white">Check your inbox</h2>
          <p className="mt-2 text-sm text-zinc-400">
            We sent a verification link to{" "}
            <span className="font-medium text-zinc-200">{sentTo}</span>. Open it to activate your
            account.
          </p>
          <Link
            href={`/verify-email?email=${encodeURIComponent(sentTo)}`}
            className="mt-5 inline-block text-sm text-zinc-300 underline hover:text-white"
          >
            Didn&apos;t get it? Resend
          </Link>
        </div>
      ) : open === false ? (
        <div className="space-y-4">
          <Notice tone="info">
            Registration is currently <span className="font-semibold">invite-only</span>. If you
            received an invitation, open the link in that e-mail. Existing accounts can sign in
            below.
          </Notice>
          <OAuthButtons verb="Sign in" />
          <Link href="/login" className={primaryButtonClass}>
            Go to sign in
          </Link>
        </div>
      ) : open === null ? (
        <div className="flex items-center justify-center gap-2 py-6 text-sm text-zinc-400">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : (
        <>
          <OAuthButtons verb="Sign up" />
          <Divider label="or register with e-mail" />
          {error ? (
            <div className="mb-4">
              <Notice tone="error">{error}</Notice>
            </div>
          ) : null}
          <form onSubmit={submit} className="space-y-4" noValidate>
            <Field id="name" label="Name">
              <input
                id="name"
                autoComplete="name"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className={inputClass}
                placeholder="Ada Lovelace"
              />
            </Field>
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
            <Field id="password" label="Password" hint="10+ characters, letters and a number">
              <input
                id="password"
                type="password"
                autoComplete="new-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className={inputClass}
                placeholder="••••••••••"
              />
              <ul className="mt-2 grid grid-cols-3 gap-2 text-[11px] text-zinc-500">
                <li className={password.length >= 10 ? "text-emerald-400" : ""}>
                  <CheckCircle2 className="mr-1 inline h-3 w-3" />
                  10+ chars
                </li>
                <li className={/[a-z]/i.test(password) ? "text-emerald-400" : ""}>
                  <CheckCircle2 className="mr-1 inline h-3 w-3" />
                  letters
                </li>
                <li className={/\d/.test(password) ? "text-emerald-400" : ""}>
                  <CheckCircle2 className="mr-1 inline h-3 w-3" />a number
                </li>
              </ul>
            </Field>
            <button
              type="submit"
              disabled={busy || !email || !strong}
              className={primaryButtonClass}
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Create account
            </button>
            <p className="text-center text-[11px] text-zinc-600">
              By continuing you agree to the OrbaAgent terms and privacy policy.
            </p>
          </form>
        </>
      )}
    </AuthShell>
  );
}

"use client";

import {
  AuthShell,
  Field,
  Notice,
  inputClass,
  primaryButtonClass,
} from "@/components/auth/AuthShell";
import { Divider, OAuthButtons } from "@/components/auth/OAuthButtons";
import { KeyRound, Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

const ERROR_TEXT: Record<string, string> = {
  oauth_denied: "The sign-in was cancelled at the provider.",
  oauth_code: "The provider did not return a sign-in code. Please try again.",
  oauth_exchange: "The sign-in could not be completed. Please try again.",
  oauth_start: "The provider sign-in could not be started.",
  link_expired: "That link has expired. Request a new one below.",
  link_invalid: "That link is not valid.",
  auth_unavailable: "Sign-in is temporarily unavailable.",
  session_expired: "Your session ended. Please sign in again.",
};

function safeNext(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/app";
  return value;
}

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNext(params.get("next"));
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(
    params.get("error") ? (ERROR_TEXT[params.get("error") ?? ""] ?? "Sign-in failed.") : null,
  );
  const [unverified, setUnverified] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);
  const [flags, setFlags] = useState<{ supabase: boolean; registrationOpen: boolean } | null>(null);
  const [showCredential, setShowCredential] = useState(false);
  const [credential, setCredential] = useState("");

  // A valid session survives a refresh: land straight in the workspace.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/auth/me", { cache: "no-store" });
        const body = await res.json().catch(() => null);
        if (cancelled) return;
        if (body?.flags) setFlags(body.flags);
        if (res.ok && body?.authenticated) {
          router.replace(next);
          return;
        }
      } catch {
        // fall through to the form
      }
      if (!cancelled) setChecking(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [router, next]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setUnverified(null);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        setPassword("");
        router.replace(next);
        router.refresh();
        return;
      }
      if (body?.code === "EMAIL_NOT_VERIFIED") {
        setUnverified(body.email ?? email);
        return;
      }
      setError(body?.error || "Sign-in failed.");
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function submitCredential(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !credential.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential }),
      });
      setCredential("");
      if (res.ok) {
        router.replace(next);
        router.refresh();
        return;
      }
      setError(res.status === 401 ? "That credential was not accepted." : "Sign-in failed.");
    } finally {
      setBusy(false);
    }
  }

  if (checking) {
    return (
      <div className="flex items-center justify-center gap-2 py-6 text-sm text-zinc-400">
        <Loader2 className="h-4 w-4 animate-spin" />
        Checking your session…
      </div>
    );
  }

  const supabase = flags?.supabase ?? true;

  return (
    <>
      {error ? (
        <div className="mb-5">
          <Notice tone="error">{error}</Notice>
        </div>
      ) : null}
      {unverified ? (
        <div className="mb-5">
          <Notice tone="info">
            Please verify <span className="font-semibold text-zinc-100">{unverified}</span> first.{" "}
            <Link
              href={`/verify-email?email=${encodeURIComponent(unverified)}`}
              className="underline hover:text-white"
            >
              Resend the verification e-mail
            </Link>
            .
          </Notice>
        </div>
      ) : null}

      {supabase ? (
        <>
          <OAuthButtons next={next} />
          <Divider label="or sign in with e-mail" />
          <form onSubmit={submit} className="space-y-4" noValidate>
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
            <Field
              id="password"
              label="Password"
              hint={
                <Link href="/forgot-password" className="hover:text-zinc-300">
                  Forgot password?
                </Link>
              }
            >
              <input
                id="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className={inputClass}
                placeholder="••••••••••"
              />
            </Field>
            <button
              type="submit"
              disabled={busy || !email || !password}
              className={primaryButtonClass}
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Sign in
            </button>
          </form>
        </>
      ) : (
        <Notice tone="info">Account sign-in is not enabled on this deployment yet.</Notice>
      )}

      <div className="mt-6 border-t border-zinc-800 pt-4 text-center">
        <button
          type="button"
          onClick={() => setShowCredential((v) => !v)}
          className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
        >
          {showCredential ? "Hide operator credential" : "Sign in with an operator credential"}
        </button>
        {showCredential ? (
          <form onSubmit={submitCredential} className="mt-4 space-y-3 text-left">
            <Field id="orba-credential" label="Operator credential">
              <div className="relative">
                <KeyRound className="pointer-events-none absolute top-3 left-3 h-4 w-4 text-zinc-500" />
                <input
                  id="orba-credential"
                  type="password"
                  autoComplete="off"
                  value={credential}
                  onChange={(e) => setCredential(e.target.value)}
                  className={`${inputClass} pl-9`}
                />
              </div>
            </Field>
            <button
              type="submit"
              disabled={busy || !credential.trim()}
              className={primaryButtonClass}
            >
              Continue
            </button>
          </form>
        ) : null}
      </div>
    </>
  );
}

export default function LoginPage() {
  return (
    <AuthShell
      title="Sign in to OrbaAgent"
      subtitle="Your workspace, projects and generated media are waiting."
      eyebrow={
        <>
          <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
          <span>Autonomous AI Workforce Platform</span>
        </>
      }
      footer={
        <>
          New here?{" "}
          <Link href="/register" className="text-zinc-300 underline hover:text-white">
            Create an account
          </Link>
        </>
      }
    >
      <Suspense fallback={null}>
        <LoginForm />
      </Suspense>
    </AuthShell>
  );
}

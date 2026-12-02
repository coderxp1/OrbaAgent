import { ArrowLeft } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";

/**
 * Frame shared by every authentication page. Mirrors the landing page's
 * header (mascot in a white disc, ORBAAGENT wordmark with the PROD tag, zinc
 * palette on #09090b) so the sign-in flow reads as part of the website rather
 * than a bolted-on template.
 */
export function AuthShell({
  title,
  subtitle,
  eyebrow,
  children,
  footer,
}: {
  title: string;
  subtitle?: ReactNode;
  eyebrow?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="min-h-screen bg-[#09090b] text-[#f4f4f5] font-sans antialiased selection:bg-white/20 selection:text-white flex flex-col">
      <header className="sticky top-0 z-50 border-b border-zinc-800/80 bg-[#09090b]/90 backdrop-blur-xl">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-4">
          <Link href="/" className="flex items-center gap-3 group">
            <div className="relative h-9 w-9 overflow-hidden rounded-full bg-white p-0.5 shadow-md shadow-white/10 group-hover:scale-105 transition-transform">
              <Image
                src="/brand/orba-mark-512.png"
                alt="OrbaAgent Mascot"
                width={36}
                height={36}
                className="h-full w-full object-contain"
                priority
              />
            </div>
            <span className="text-lg font-bold tracking-tight text-white flex items-center gap-1.5">
              ORBAAGENT
              <span className="rounded bg-zinc-800/90 px-1.5 py-0.5 text-[10px] font-mono text-zinc-400 border border-zinc-700/60">
                PROD
              </span>
            </span>
          </Link>
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 text-sm font-medium text-zinc-400 hover:text-white transition-colors"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to site
          </Link>
        </div>
      </header>

      <main className="relative flex flex-1 items-center justify-center px-6 py-16 overflow-hidden">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-zinc-600/60 to-transparent"
        />
        <div
          aria-hidden
          className="pointer-events-none absolute left-1/2 top-1/2 h-[520px] w-[520px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-white/[0.025] blur-3xl"
        />
        <div className="relative w-full max-w-md">
          <div className="mb-8 text-center">
            {eyebrow ? (
              <div className="inline-flex items-center gap-2 rounded-full bg-zinc-900 px-4 py-1.5 border border-zinc-800 text-xs text-zinc-300 mb-6 shadow-inner">
                {eyebrow}
              </div>
            ) : null}
            <h1 className="text-3xl sm:text-4xl font-extrabold tracking-tight leading-[1.1]">
              <span className="bg-gradient-to-r from-white via-zinc-200 to-zinc-400 bg-clip-text text-transparent">
                {title}
              </span>
            </h1>
            {subtitle ? <p className="mt-3 text-sm text-zinc-400">{subtitle}</p> : null}
          </div>
          <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6 sm:p-8 shadow-2xl shadow-black/40 backdrop-blur">
            {children}
          </div>
          {footer ? <div className="mt-6 text-center text-sm text-zinc-500">{footer}</div> : null}
        </div>
      </main>

      <footer className="border-t border-zinc-800/60 px-6 py-6 text-center text-xs text-zinc-600">
        © {new Date().getFullYear()} OrbaAgent · Autonomous AI Workforce Platform
      </footer>
    </div>
  );
}

/** Form field in the website's input style. */
export function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <label htmlFor={id} className="block text-sm font-medium text-zinc-300">
          {label}
        </label>
        {hint ? <span className="text-xs text-zinc-500">{hint}</span> : null}
      </div>
      {children}
    </div>
  );
}

export const inputClass =
  "w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2.5 text-sm text-zinc-100 placeholder-zinc-600 outline-none transition focus:border-zinc-500 focus:ring-2 focus:ring-white/10 disabled:opacity-60";

export const primaryButtonClass =
  "inline-flex w-full items-center justify-center gap-2 rounded-full bg-white px-5 py-2.5 text-sm font-bold text-zinc-950 transition-all hover:bg-zinc-200 shadow-lg shadow-white/10 hover:shadow-white/20 active:scale-[0.98] disabled:opacity-60 disabled:active:scale-100";

export const secondaryButtonClass =
  "inline-flex w-full items-center justify-center gap-2.5 rounded-full border border-zinc-700 bg-zinc-900 px-5 py-2.5 text-sm font-semibold text-zinc-100 transition-all hover:border-zinc-500 hover:bg-zinc-800 active:scale-[0.98] disabled:opacity-60";

export function Notice({
  tone,
  children,
}: { tone: "error" | "success" | "info"; children: ReactNode }) {
  const styles =
    tone === "error"
      ? "border-red-900/60 bg-red-950/40 text-red-200"
      : tone === "success"
        ? "border-emerald-900/60 bg-emerald-950/40 text-emerald-200"
        : "border-zinc-700 bg-zinc-900 text-zinc-300";
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={`rounded-lg border px-3 py-2.5 text-sm ${styles}`}
    >
      {children}
    </div>
  );
}

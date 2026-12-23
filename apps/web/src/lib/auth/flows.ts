import { isIP } from "node:net";
import { publicOrigin } from "@/lib/supabase/env";
import { type CookieJar, supabaseServerClient } from "@/lib/supabase/server";
import { isTrustedOrigin } from "./session-cookie";

/** Helpers shared by the authentication route handlers. */

export const OAUTH_PROVIDERS = ["google", "github"] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

export function isOAuthProvider(value: string): value is OAuthProvider {
  return (OAUTH_PROVIDERS as readonly string[]).includes(value);
}

/** Only same-origin absolute paths are accepted as post-login destinations. */
export function safeNextPath(value: string | null | undefined, fallback = "/app"): string {
  if (!value) return fallback;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return fallback;
  if (/^\/(?:login|register|forgot-password|reset-password|verify-email|auth\/)/.test(value))
    return fallback;
  return value;
}

export function jsonError(status: number, code: string, message: string, extra?: object) {
  return Response.json({ error: message, code, ...extra }, { status });
}

/** CSRF: state-changing auth requests must come from the site itself. */
export function rejectUntrustedOrigin(request: Request): Response | null {
  if (isTrustedOrigin(request)) return null;
  return jsonError(403, "UNTRUSTED_ORIGIN", "Request origin not allowed");
}

export function notConfigured(): Response {
  return jsonError(
    503,
    "AUTH_NOT_CONFIGURED",
    "Account sign-in is not enabled on this deployment yet.",
  );
}

export class NotConfiguredError extends Error {}

export function requireClient(jar: CookieJar) {
  const client = supabaseServerClient(jar);
  if (!client) throw new NotConfiguredError();
  return client;
}

export async function readJson<T extends object>(request: Request): Promise<T | null> {
  try {
    const body = (await request.json()) as unknown;
    return body && typeof body === "object" && !Array.isArray(body) ? (body as T) : null;
  } catch {
    return null;
  }
}

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : null;
}

/** Password policy, enforced server-side in addition to the Supabase project policy. */
export function passwordProblem(value: unknown): string | null {
  if (typeof value !== "string") return "Password is required.";
  if (value.length < 10) return "Use at least 10 characters.";
  if (value.length > 128) return "Use at most 128 characters.";
  if (!/[a-z]/i.test(value) || !/\d/.test(value)) return "Use letters and at least one number.";
  return null;
}

/** Absolute URL on the public origin for provider/e-mail redirects. */
export function absoluteUrl(path: string): string {
  return `${publicOrigin()}${path}`;
}

/**
 * Tiny fixed-window limiter per key (IP or e-mail). Supabase applies its own
 * limits as well; this one keeps obvious brute force away from the upstream.
 *
 * Buckets are bounded (Register #16): expired entries are swept whenever a
 * new key would grow the map past the cap, and the oldest entries are
 * dropped if a sweep is not enough, so attacker-controlled keys (arbitrary
 * IPs / e-mails) cannot grow process memory without bound.
 */
export const MAX_RATE_LIMIT_BUCKETS = 10_000;
const buckets = new Map<string, { count: number; resetAt: number }>();

/** Current bucket count, exposed for tests and operational introspection. */
export function rateLimitBucketCount(): number {
  return buckets.size;
}

function evictRateLimitBuckets(now: number): void {
  if (buckets.size < MAX_RATE_LIMIT_BUCKETS) return;
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
  // Map iteration is insertion-ordered: drop the oldest live buckets next.
  while (buckets.size >= MAX_RATE_LIMIT_BUCKETS) {
    const oldest = buckets.keys().next();
    if (oldest.done) break;
    buckets.delete(oldest.value);
  }
}

export function rateLimited(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    if (!b) evictRateLimitBuckets(now);
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  b.count += 1;
  return b.count > max;
}

/**
 * Number of trusted reverse-proxy hops in front of this app that APPEND to
 * `X-Forwarded-For`, configured explicitly per deployment via
 * `ORBA_TRUSTED_PROXY_HOPS`. Unset, invalid or 0 means the forwarding
 * headers are not trusted at all.
 *
 * Deployment reality (Register #16): every proxy in the serving chain
 * appends — Traefik at the edge appends the client address it observed,
 * and the staging guest's nginx marker proxy appends its own peer with
 * `$proxy_add_x_forwarded_for`. The client address is therefore the entry
 * `hops` positions from the END of the header; every entry before it is
 * client-supplied and worthless. Staging (Traefik + nginx marker) is 2,
 * production (Traefik direct to the web container) is 1. The first entry —
 * what this function used before — is fully attacker-controlled whenever a
 * caller sends the header, so it is never used.
 */
export function trustedProxyHops(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number.parseInt((env.ORBA_TRUSTED_PROXY_HOPS || "").trim(), 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 0;
}

/**
 * Rate-limit identity for a request: the client address as appended by the
 * trusted proxy chain (see {@link trustedProxyHops}), or the shared
 * "unknown" bucket when no trusted chain is configured or the header does
 * not carry a plausible address at the trusted position. Sharing one bucket
 * for un-attributed traffic fails closed: it can over-throttle, never
 * under-throttle, and a caller rotating forwarding headers gains nothing.
 */
export function clientKey(
  request: Request,
  env: Record<string, string | undefined> = process.env,
): string {
  const hops = trustedProxyHops(env);
  if (hops >= 1) {
    const entries = (request.headers.get("x-forwarded-for") || "")
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (entries.length >= hops) {
      const candidate = entries[entries.length - hops];
      if (candidate && isIP(candidate)) return candidate;
    }
  }
  return "unknown";
}

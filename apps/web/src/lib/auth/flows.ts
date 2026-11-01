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
 */
const buckets = new Map<string, { count: number; resetAt: number }>();
export function rateLimited(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  b.count += 1;
  return b.count > max;
}

export function clientKey(request: Request): string {
  const fwd = request.headers.get("x-forwarded-for") || "";
  return fwd.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown";
}

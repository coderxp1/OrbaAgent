import {
  NotConfiguredError,
  absoluteUrl,
  clientKey,
  jsonError,
  normalizeEmail,
  notConfigured,
  passwordProblem,
  rateLimited,
  readJson,
  rejectUntrustedOrigin,
  requireClient,
} from "@/lib/auth/flows";
import { publicRegistrationEnabled } from "@/lib/supabase/env";
import { nextCookieJar } from "@/lib/supabase/server";

/**
 * E-mail + password registration. The account stays unusable until the
 * verification e-mail is confirmed (`/auth/confirm`). Closed unless
 * AUTH_PUBLIC_REGISTRATION=true; invited accounts are created by an
 * administrator instead.
 */
export async function POST(request: Request) {
  const untrusted = rejectUntrustedOrigin(request);
  if (untrusted) return untrusted;
  if (!publicRegistrationEnabled())
    return jsonError(403, "REGISTRATION_CLOSED", "Registration is currently invite-only.");
  const body = await readJson<{ email?: unknown; password?: unknown; displayName?: unknown }>(
    request,
  );
  const email = normalizeEmail(body?.email);
  if (!email) return jsonError(400, "INVALID_INPUT", "Enter a valid e-mail address.");
  const problem = passwordProblem(body?.password);
  if (problem) return jsonError(400, "WEAK_PASSWORD", problem);
  const displayName =
    typeof body?.displayName === "string" ? body.displayName.trim().slice(0, 80) : "";
  if (rateLimited(`register:${clientKey(request)}`, 10, 60 * 60_000))
    return jsonError(429, "RATE_LIMITED", "Too many attempts. Try again later.");
  try {
    const client = requireClient(await nextCookieJar());
    const { data, error } = await client.auth.signUp({
      email,
      password: body?.password as string,
      options: {
        emailRedirectTo: absoluteUrl("/auth/confirm?next=/app"),
        data: displayName ? { full_name: displayName } : undefined,
      },
    });
    if (error) {
      // Do not disclose whether the address is already registered.
      if (/already|registered|exists/i.test(error.message))
        return Response.json({ success: true, verificationRequired: true, email });
      return jsonError(400, "SIGNUP_FAILED", error.message);
    }
    // Never leave a session behind for an unverified account.
    if (data.session) await client.auth.signOut({ scope: "local" });
    return Response.json({ success: true, verificationRequired: true, email });
  } catch (err) {
    if (err instanceof NotConfiguredError) return notConfigured();
    throw err;
  }
}

import {
  NotConfiguredError,
  clientKey,
  jsonError,
  normalizeEmail,
  notConfigured,
  rateLimited,
  readJson,
  rejectUntrustedOrigin,
  requireClient,
} from "@/lib/auth/flows";
import { accountAccess, billingEnabled } from "@/lib/billing/access";
import { emailIsVerified } from "@/lib/supabase/identity";
import { nextCookieJar } from "@/lib/supabase/server";

/** E-mail + password sign-in. Sets HttpOnly session cookies on success. */
export async function POST(request: Request) {
  const untrusted = rejectUntrustedOrigin(request);
  if (untrusted) return untrusted;
  const body = await readJson<{ email?: unknown; password?: unknown }>(request);
  const email = normalizeEmail(body?.email);
  const password = typeof body?.password === "string" ? body.password : "";
  if (!email || !password)
    return jsonError(400, "INVALID_INPUT", "E-mail and password are required.");
  if (
    rateLimited(`login:${clientKey(request)}`, 20, 10 * 60_000) ||
    rateLimited(`login:${email}`, 10, 10 * 60_000)
  )
    return jsonError(429, "RATE_LIMITED", "Too many attempts. Try again in a few minutes.");
  try {
    const client = requireClient(await nextCookieJar());
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    // Supabase (Confirm email = ON) rejects unconfirmed users itself, after the
    // password was verified; surface that distinctly so the UI can offer a resend.
    if (error?.code === "email_not_confirmed")
      return jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your e-mail address before signing in.", {
        email,
      });
    if (error || !data.user)
      return jsonError(401, "INVALID_CREDENTIALS", "E-mail or password is incorrect.");
    if (!emailIsVerified(data.user)) {
      await client.auth.signOut({ scope: "local" });
      return jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your e-mail address before signing in.", {
        email,
      });
    }
    if (billingEnabled()) {
      try {
        await accountAccess(data.user.id);
      } catch {
        return jsonError(503, "BILLING_UNAVAILABLE", "Orba could not verify account access.");
      }
    }
    return Response.json({ success: true, userId: data.user.id });
  } catch (err) {
    if (err instanceof NotConfiguredError) return notConfigured();
    throw err;
  }
}

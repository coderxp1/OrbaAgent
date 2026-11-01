import {
  NotConfiguredError,
  absoluteUrl,
  clientKey,
  jsonError,
  normalizeEmail,
  notConfigured,
  rateLimited,
  readJson,
  rejectUntrustedOrigin,
  requireClient,
} from "@/lib/auth/flows";
import { nextCookieJar } from "@/lib/supabase/server";

/** Start a password reset. Always answers 200 to avoid account enumeration. */
export async function POST(request: Request) {
  const untrusted = rejectUntrustedOrigin(request);
  if (untrusted) return untrusted;
  const body = await readJson<{ email?: unknown }>(request);
  const email = normalizeEmail(body?.email);
  if (!email) return jsonError(400, "INVALID_INPUT", "Enter a valid e-mail address.");
  if (
    rateLimited(`forgot:${clientKey(request)}`, 5, 15 * 60_000) ||
    rateLimited(`forgot:${email}`, 3, 15 * 60_000)
  )
    return jsonError(429, "RATE_LIMITED", "Please wait before requesting another e-mail.");
  try {
    const client = requireClient(await nextCookieJar());
    await client.auth.resetPasswordForEmail(email, {
      redirectTo: absoluteUrl("/auth/confirm?next=/reset-password"),
    });
  } catch (err) {
    if (err instanceof NotConfiguredError) return notConfigured();
  }
  return Response.json({ success: true });
}

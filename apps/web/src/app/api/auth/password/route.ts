import {
  NotConfiguredError,
  jsonError,
  notConfigured,
  passwordProblem,
  readJson,
  rejectUntrustedOrigin,
  requireClient,
} from "@/lib/auth/flows";
import { nextCookieJar } from "@/lib/supabase/server";

/**
 * Set a new password. Requires a live session - either a normal one (change
 * password) or the short-lived recovery session established by the reset
 * link via `/auth/confirm`.
 */
export async function POST(request: Request) {
  const untrusted = rejectUntrustedOrigin(request);
  if (untrusted) return untrusted;
  const body = await readJson<{ password?: unknown }>(request);
  const problem = passwordProblem(body?.password);
  if (problem) return jsonError(400, "WEAK_PASSWORD", problem);
  try {
    const client = requireClient(await nextCookieJar());
    const {
      data: { user },
    } = await client.auth.getUser();
    if (!user)
      return jsonError(401, "UNAUTHENTICATED", "The reset link has expired. Request a new one.");
    const { error } = await client.auth.updateUser({ password: body?.password as string });
    if (error) return jsonError(400, "PASSWORD_UPDATE_FAILED", error.message);
    // Invalidate every other session of the account after a password change.
    await client.auth.signOut({ scope: "others" });
    return Response.json({ success: true });
  } catch (err) {
    if (err instanceof NotConfiguredError) return notConfigured();
    throw err;
  }
}

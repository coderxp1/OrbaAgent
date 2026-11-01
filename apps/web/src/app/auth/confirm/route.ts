import { absoluteUrl, requireClient, safeNextPath } from "@/lib/auth/flows";
import { nextCookieJar } from "@/lib/supabase/server";
import type { EmailOtpType } from "@supabase/supabase-js";

const TYPES = new Set<EmailOtpType>([
  "signup",
  "email",
  "recovery",
  "invite",
  "email_change",
  "magiclink",
]);

/**
 * E-mail link landing (verification, invitation, password reset, e-mail
 * change). Uses the token-hash flow so the link works in any browser, not
 * only the one that started the request. Supabase e-mail templates must point
 * to `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=...`.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const tokenHash = url.searchParams.get("token_hash");
  const type = url.searchParams.get("type") as EmailOtpType | null;
  const code = url.searchParams.get("code");
  const requestedNext = url.searchParams.get("next");
  try {
    const client = requireClient(await nextCookieJar());
    if (code) {
      // Default Supabase templates send a PKCE code; accept it as well.
      const { data, error } = await client.auth.exchangeCodeForSession(code);
      if (error || !data.user)
        return Response.redirect(absoluteUrl("/login?error=link_expired"), 303);
      return Response.redirect(absoluteUrl(safeNextPath(requestedNext, "/app")), 303);
    }
    if (!tokenHash || !type || !TYPES.has(type))
      return Response.redirect(absoluteUrl("/login?error=link_invalid"), 303);
    const { data, error } = await client.auth.verifyOtp({ token_hash: tokenHash, type });
    if (error || !data.user)
      return Response.redirect(absoluteUrl("/login?error=link_expired"), 303);
    if (type === "recovery" || type === "invite")
      return Response.redirect(absoluteUrl(`/reset-password?mode=${type}`), 303);
    return Response.redirect(absoluteUrl(safeNextPath(requestedNext, "/app?verified=1")), 303);
  } catch {
    return Response.redirect(absoluteUrl("/login?error=auth_unavailable"), 303);
  }
}

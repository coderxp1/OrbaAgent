import { digest } from "@/lib/auth/desktop-handoff";
import { absoluteUrl, requireClient, safeNextPath } from "@/lib/auth/flows";
import { allowsPrivateStageAccount, emailIsVerified } from "@/lib/supabase/identity";
import { nextCookieJar } from "@/lib/supabase/server";
import { cookies } from "next/headers";

/**
 * OAuth / PKCE completion. Exchanges the one-time code for a session (cookies
 * are written HttpOnly by the server client). An account whose e-mail the
 * provider did not assert as verified is signed out again and sent to the
 * verification screen - an OAuth e-mail is never trusted blindly.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const next = safeNextPath(url.searchParams.get("next"));
  const providerError = url.searchParams.get("error_description") || url.searchParams.get("error");
  if (providerError || !code) {
    const reason = providerError ? "oauth_denied" : "oauth_code";
    return Response.redirect(absoluteUrl(`/login?error=${reason}`), 303);
  }
  try {
    const client = requireClient(await nextCookieJar());
    const { data, error } = await client.auth.exchangeCodeForSession(code);
    if (error || !data.user)
      return Response.redirect(absoluteUrl("/login?error=oauth_exchange"), 303);
    if (!allowsPrivateStageAccount(data.user.id)) {
      await client.auth.signOut({ scope: "local" });
      return Response.redirect(absoluteUrl("/login?error=private_pilot"), 303);
    }
    if (!emailIsVerified(data.user)) {
      const email = data.user.email ?? "";
      await client.auth.signOut({ scope: "local" });
      return Response.redirect(
        absoluteUrl(`/verify-email?email=${encodeURIComponent(email)}&reason=provider_unverified`),
        303,
      );
    }
    if (next.startsWith("/api/auth/desktop/finish?")) {
      // Bind this exact desktop-finish URL to the browser that just completed
      // OAuth; /api/auth/desktop/finish refuses any request without it.
      (await cookies()).set("orba_desktop_oauth", digest(next), {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/api/auth/desktop/finish",
        maxAge: 90,
      });
    }
    if (next.startsWith("/api/auth/extension/finish?")) {
      // Client-type separation is structural (EXTENSION-AUTH-DECISION
      // M3): the extension finish gets its OWN binding cookie, name and
      // path, digesting the exact extension finish URL (client type,
      // deviceId, device public key and extension ID included). Neither
      // client's binding cookie can satisfy the other's finish.
      (await cookies()).set("orba_extension_oauth", digest(next), {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/api/auth/extension/finish",
        maxAge: 90,
      });
    }
    return Response.redirect(absoluteUrl(next), 303);
  } catch {
    return Response.redirect(absoluteUrl("/login?error=auth_unavailable"), 303);
  }
}

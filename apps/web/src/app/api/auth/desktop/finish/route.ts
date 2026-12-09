import { digest, grantDesktopSession, validCode } from "@/lib/auth/desktop-handoff";
import { allowsPrivateStageAccount, emailIsVerified } from "@/lib/supabase/identity";
import { nextCookieJar, supabaseServerClient } from "@/lib/supabase/server";

/**
 * Desktop Google sign-in completion (ported from cca0f1e).
 *
 * Reached only via `/auth/callback?next=/api/auth/desktop/finish?...` after
 * Supabase OAuth: the callback binds this exact finish URL into the
 * HttpOnly `orba_desktop_oauth` cookie, so a finish URL cannot be forged or
 * replayed without a fresh OAuth run. On success the browser session is
 * encrypted into a one-time grant and the browser is redirected to the
 * desktop client's loopback listener with the one-time code.
 */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const port = params.get("port") || "";
  const challenge = params.get("challenge");
  if (
    !/^\d{4,5}$/.test(port) ||
    Number(port) < 1024 ||
    Number(port) > 65535 ||
    !validCode(challenge)
  )
    return new Response("Invalid desktop request", { status: 400 });
  try {
    const jar = await nextCookieJar();
    const binding = jar.getAll().find((cookie) => cookie.name === "orba_desktop_oauth");
    if (binding?.value !== digest(`/api/auth/desktop/finish?${params.toString()}`))
      return new Response("Start sign-in from Orba Desktop.", { status: 401 });
    jar.setAll?.([
      {
        name: "orba_desktop_oauth",
        value: "",
        options: { path: "/api/auth/desktop/finish", maxAge: 0 },
      },
    ]);
    const client = supabaseServerClient(jar);
    const user = await client?.auth.getUser();
    if (!user?.data.user || !emailIsVerified(user.data.user))
      return new Response("Sign in again from Orba Desktop.", { status: 401 });
    if (!allowsPrivateStageAccount(user.data.user.id))
      return new Response("Sign in again from Orba Desktop.", { status: 401 });
    const session = (await client?.auth.getSession())?.data.session;
    if (!session || session.user.id !== user.data.user.id)
      return new Response("Missing session", { status: 401 });
    const code = await grantDesktopSession(challenge, {
      access_token: session.access_token,
      refresh_token: session.refresh_token,
    });
    // Transfer this fresh OAuth session to the desktop cookie partition.
    // Leaving a second refresh-token holder in the browser can trigger token reuse detection.
    jar.setAll?.(
      jar
        .getAll()
        .filter(({ name }) => /^sb-.*-auth-token(?:\.\d+)?$/.test(name))
        .map(({ name }) => ({
          name,
          value: "",
          options: { path: "/", maxAge: 0, httpOnly: true, sameSite: "lax" as const },
        })),
    );
    return new Response(null, {
      status: 303,
      headers: {
        Location: `http://127.0.0.1:${port}/orba-callback?code=${code}`,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  } catch {
    return new Response("Desktop handoff is unavailable.", { status: 503 });
  }
}

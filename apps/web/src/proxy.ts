import { isPrivateStageAccount } from "@/lib/supabase/env";
import { type CookieOptions, createServerClient } from "@supabase/ssr";
import { type NextRequest, NextResponse } from "next/server";

/**
 * Edge proxy (Next 16 name for middleware) for the workspace routes.
 *
 * Two jobs, both cheap:
 *   1. Keep the Supabase session fresh on page navigations - the access token
 *      is rotated here so API routes rarely have to.
 *   2. Send visitors without any session to /login (with a safe `next`).
 *
 * Authorization is NOT decided here: every API route re-validates the
 * identity itself. The proxy only improves the experience.
 */
const PROTECTED = [/^\/app(?:\/|$)/];
const ORBA_COOKIES = ["__Host-orba_session", "orba_session"];

export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (!PROTECTED.some((re) => re.test(pathname))) return NextResponse.next();

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
  const hasOrbaSession = ORBA_COOKIES.some((n) => Boolean(request.cookies.get(n)?.value));

  let response = NextResponse.next({ request });
  const pilotUser = process.env.ORBA_PRIVATE_STAGE_USER_ID;
  let signedIn = pilotUser === undefined && hasOrbaSession;

  if (url && anonKey) {
    const cookieOptions: CookieOptions = {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
    };
    const supabase = createServerClient(url, anonKey, {
      cookieOptions,
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (toSet: { name: string; value: string; options?: CookieOptions }[]) => {
          for (const { name, value } of toSet) request.cookies.set(name, value);
          response = NextResponse.next({ request });
          for (const { name, value, options } of toSet)
            response.cookies.set(name, value, { ...cookieOptions, ...options });
        },
      },
    });
    const hasSupabaseCookie = request.cookies.getAll().some((c) => c.name.startsWith("sb-"));
    if (hasSupabaseCookie) {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (
        user &&
        (pilotUser === undefined || isPrivateStageAccount(user.id)) &&
        (user.email_confirmed_at ||
          user.identities?.some((i) => i.identity_data?.email_verified === true))
      )
        signedIn = true;
    }
  }

  if (signedIn) return response;
  const login = request.nextUrl.clone();
  login.pathname = "/login";
  login.search = `?next=${encodeURIComponent(pathname + search)}`;
  return NextResponse.redirect(login);
}

export const config = {
  matcher: ["/app/:path*"],
};

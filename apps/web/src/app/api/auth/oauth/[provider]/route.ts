import {
  NotConfiguredError,
  absoluteUrl,
  isOAuthProvider,
  notConfigured,
  requireClient,
  safeNextPath,
} from "@/lib/auth/flows";
import { nextCookieJar } from "@/lib/supabase/server";

/**
 * Start an OAuth sign-in. The PKCE verifier is created on the server and
 * stored in an HttpOnly cookie; `/auth/callback` completes the exchange.
 * Supabase validates `state`, so the callback cannot be replayed or injected.
 */
export async function GET(request: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  if (!isOAuthProvider(provider)) return new Response("Unknown provider", { status: 404 });
  const url = new URL(request.url);
  const next = safeNextPath(url.searchParams.get("next"));
  try {
    const client = requireClient(await nextCookieJar());
    const { data, error } = await client.auth.signInWithOAuth({
      provider,
      options: {
        redirectTo: absoluteUrl(`/auth/callback?next=${encodeURIComponent(next)}`),
        skipBrowserRedirect: true,
        scopes: provider === "github" ? "read:user user:email" : undefined,
      },
    });
    if (error || !data.url) return Response.redirect(absoluteUrl("/login?error=oauth_start"), 303);
    return Response.redirect(data.url, 303);
  } catch (err) {
    if (err instanceof NotConfiguredError) return notConfigured();
    throw err;
  }
}

import { absoluteUrl, rejectUntrustedOrigin } from "@/lib/auth/flows";
import { accountAccess } from "@/lib/billing/access";
import { billingNotConfiguredResponse, stripe, stripeConfigured } from "@/lib/billing/stripe";
import { currentAccount } from "@/lib/supabase/identity";
import { nextCookieJar } from "@/lib/supabase/server";

/**
 * Stripe customer-portal session, recovered from codex/pricing-staging
 * c9e8a56 (the desktop-subscriptions branch never had a portal route, yet
 * the desktop client calls /api/billing/portal). Inert (501 JSON) when
 * Stripe is not configured; 404 when the account has no Stripe customer.
 */
export async function POST(request: Request) {
  const denied = rejectUntrustedOrigin(request);
  if (denied) return denied;
  if (!stripeConfigured()) return billingNotConfiguredResponse();
  try {
    const account = await currentAccount(await nextCookieJar());
    if (!account?.emailVerified) return new Response(null, { status: 401 });
    const { customer } = await accountAccess(account.id);
    if (!customer) return new Response(null, { status: 404 });
    const portal = await stripe().billingPortal.sessions.create({
      customer,
      return_url: absoluteUrl("/pricing#billing"),
    });
    return Response.json({ url: portal.url }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return new Response(null, { status: 503 });
  }
}

import { resolveBillingStatus } from "@/lib/billing/status";
import { supabaseAuthEnabled } from "@/lib/supabase/env";
import { currentAccount } from "@/lib/supabase/identity";
import { nextCookieJar } from "@/lib/supabase/server";

/**
 * Subscription status for the desktop client: `{allowed, state, ...}`.
 *
 * Thin adapter over the current platform entitlements (see
 * `@/lib/billing/status`). There is deliberately no checkout/portal route:
 * the current platform has no Stripe client, price configuration, or
 * customer linkage to build them on without new financial commitments.
 */
export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  try {
    if (!supabaseAuthEnabled())
      return Response.json({ allowed: false, state: "unavailable" }, { status: 503, headers });
    const account = await currentAccount(await nextCookieJar());
    if (!account) return Response.json({ code: "UNAUTHENTICATED" }, { status: 401, headers });
    if (!account.emailVerified)
      return Response.json({ code: "UNAUTHENTICATED" }, { status: 401, headers });
    return Response.json(resolveBillingStatus(account.entitlements), { headers });
  } catch {
    return Response.json({ code: "BILLING_UNAVAILABLE" }, { status: 503, headers });
  }
}

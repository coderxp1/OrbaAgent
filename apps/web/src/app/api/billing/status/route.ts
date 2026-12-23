import { accountCustomer } from "@/lib/billing/access";
import { resolveBillingStatus } from "@/lib/billing/status";
import { billingEnabled } from "@/lib/billing/stripe";
import { supabaseAuthEnabled } from "@/lib/supabase/env";
import { currentAccount } from "@/lib/supabase/identity";
import { nextCookieJar } from "@/lib/supabase/server";

/**
 * Subscription status for the desktop client: `{allowed, state, ...}`.
 *
 * Thin adapter over the current platform entitlements (see
 * `@/lib/billing/status`): the entitlements row is the single source of
 * truth, and Stripe webhook reconciliation writes into it. The recovered
 * status route (which read a parallel access table and 503'd when
 * billing was disabled) is NOT used — it would break this contract,
 * under which a free account is `allowed: true`.
 *
 * One additive field over the original adapter: `canManage`, true when
 * billing is enabled and the account has a linked Stripe customer (the
 * desktop client uses it to show "Manage subscription" → /api/billing/portal).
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
    const status = resolveBillingStatus(account.entitlements);
    const canManage = billingEnabled() ? Boolean(await accountCustomer(account.id)) : false;
    return Response.json({ ...status, canManage }, { headers });
  } catch {
    return Response.json({ code: "BILLING_UNAVAILABLE" }, { status: 503, headers });
  }
}

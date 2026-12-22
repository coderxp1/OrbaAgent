import { supabaseAdminClient } from "@/lib/supabase/server";
import { billingEnabled } from "./stripe";

export { billingEnabled };

/**
 * Billing linkage over the CURRENT entitlements system.
 *
 * The recovered billing branches kept plan state in a parallel
 * `orba_account_access` table (trial_started_at / paid_until / paid_plan).
 * That design is NOT ported: on the current platform the plan, source,
 * status and expiry live in the single `public.entitlements` row (see
 * `@/lib/billing/status` and `loadAccount`), and Stripe state reconciles
 * INTO that row via `orba_reconcile_subscription` (migration
 * 20261209_0009_billing_stripe.sql, adapted from 772137f).
 *
 * `public.orba_billing_accounts` therefore holds ONLY Stripe linkage that
 * has no home in entitlements: the Stripe customer id, the current
 * subscription id, the reconciliation revision counter and the checkout
 * lease. It never stores a plan.
 */
export interface BillingAccount {
  customer: string | null;
  subscriptionId: string | null;
  revision: number;
}

interface BillingAccountRow {
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_revision: number | string;
}

/** Load (creating if needed) the Stripe linkage row for an account. */
export async function accountAccess(userId: string): Promise<BillingAccount> {
  const admin = supabaseAdminClient();
  const inserted = await admin
    .from("orba_billing_accounts")
    .upsert({ user_id: userId }, { onConflict: "user_id", ignoreDuplicates: true });
  if (inserted.error) throw inserted.error;
  const { data, error } = await admin
    .from("orba_billing_accounts")
    .select("stripe_customer_id, stripe_subscription_id, stripe_revision")
    .eq("user_id", userId)
    .single();
  if (error || !data) throw error || new Error("Missing billing account record");
  const row = data as BillingAccountRow;
  return {
    customer: row.stripe_customer_id,
    subscriptionId: row.stripe_subscription_id,
    revision: Number(row.stripe_revision) || 0,
  };
}

/**
 * Billing linkage without creating a row (status path): returns null when
 * the account has never touched billing. Never throws — status must stay
 * available even when the billing tables are not migrated yet.
 */
export async function accountCustomer(userId: string): Promise<string | null> {
  try {
    const { data, error } = await supabaseAdminClient()
      .from("orba_billing_accounts")
      .select("stripe_customer_id")
      .eq("user_id", userId)
      .maybeSingle();
    if (error || !data) return null;
    return (data as { stripe_customer_id: string | null }).stripe_customer_id;
  } catch {
    return null;
  }
}

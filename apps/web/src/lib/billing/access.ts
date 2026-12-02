import { supabaseAdminClient } from "@/lib/supabase/server";
import { entitlementsForPlan } from "@orbaagent/shared";
import { isSubscriptionPlan } from "./stripe";

export const billingEnabled = () => process.env.ORBA_BILLING_ENABLED === "true";
const weekMs = 7 * 24 * 60 * 60 * 1000;

export function resolveAccess(trialStarted: string, paidUntil: string | null, now = Date.now()) {
  const trialEnds = Date.parse(trialStarted) + weekMs;
  const paidEnds = paidUntil ? Date.parse(paidUntil) : 0;
  return {
    allowed: trialEnds > now || paidEnds > now,
    state: paidEnds > now ? "paid" : trialEnds > now ? "trial" : "expired",
    expiresAt: new Date(Math.max(trialEnds, paidEnds || 0)).toISOString(),
  };
}

export async function accountAccess(userId: string) {
  const admin = supabaseAdminClient();
  const inserted = await admin
    .from("orba_account_access")
    .upsert({ user_id: userId }, { onConflict: "user_id", ignoreDuplicates: true });
  if (inserted.error) throw inserted.error;
  const { data, error } = await admin
    .from("orba_account_access")
    .select("trial_started_at, stripe_customer_id, paid_until, paid_plan")
    .eq("user_id", userId)
    .single();
  if (error || !data) throw error || new Error("Missing access record");
  const paidPlan = isSubscriptionPlan(data.paid_plan) ? data.paid_plan : null;
  const access = resolveAccess(data.trial_started_at, paidPlan ? data.paid_until : null);
  return {
    ...access,
    plan: access.state === "paid" ? paidPlan : access.state === "trial" ? ("basic" as const) : null,
    customer: data.stripe_customer_id as string | null,
  };
}

export async function accountBilling(userId: string) {
  const access = await accountAccess(userId);
  const plan = access.plan
    ? entitlementsForPlan(access.plan, {
        source: access.state === "paid" ? "billing" : "default",
        expiresAt: access.expiresAt,
      })
    : null;
  const entitlements = plan
    ? { ...plan, features: plan.features.filter((feature) => !feature.startsWith("media.video.")) }
    : null;
  return { ...access, entitlements };
}

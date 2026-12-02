import Stripe from "stripe";

export const SUBSCRIPTION_PLANS = ["basic", "pro"] as const;
export type SubscriptionPlan = (typeof SUBSCRIPTION_PLANS)[number];
export type BillingInterval = "monthly" | "yearly";
export const SUBSCRIPTION_AMOUNTS = {
  basic: { monthly: 999, yearly: 9999 },
  pro: { monthly: 2499, yearly: 24999 },
} satisfies Record<SubscriptionPlan, Record<BillingInterval, number>>;

export function isSubscriptionPlan(plan: unknown): plan is SubscriptionPlan {
  return plan === "basic" || plan === "pro";
}

export function stripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("Stripe is not configured");
  if (!/^[sr]k_test_/.test(key) && process.env.ORBA_BILLING_LIVE !== "true") {
    throw new Error("Live Stripe billing is disabled");
  }
  return new Stripe(key, { maxNetworkRetries: 1, timeout: 10000 });
}

export function subscriptionPrices() {
  return {
    basic: {
      monthly: process.env.STRIPE_BASIC_MONTHLY_PRICE_ID,
      yearly: process.env.STRIPE_BASIC_YEARLY_PRICE_ID,
    },
    pro: {
      monthly: process.env.STRIPE_PRO_MONTHLY_PRICE_ID,
      yearly: process.env.STRIPE_PRO_YEARLY_PRICE_ID,
    },
  } satisfies Record<SubscriptionPlan, Record<BillingInterval, string | undefined>>;
}

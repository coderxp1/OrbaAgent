import { readFileSync } from "node:fs";
import Stripe from "stripe";

/**
 * Stripe client + billing configuration, consolidated from the recovered
 * billing branches (codex/pricing-staging c9e8a56 and
 * codex/desktop-subscriptions 772137f + 6b0661e).
 *
 * Safety model — billing is INERT unless every gate is deliberately set:
 *   1. `ORBA_BILLING_ENABLED` must be exactly "true" (master switch).
 *   2. `ORBA_STRIPE_LIVEMODE` must be explicitly "true" or "false"; the
 *      secret key's prefix (sk_/rk_ + test_/live_) must match that mode.
 *   3. Live mode additionally requires the SEPARATE deliberate flag
 *      `ORBA_BILLING_LIVE` = "true". A live-mode key alone can never
 *      silently activate billing.
 * Secrets may be supplied directly or via protected secret mounts:
 * `STRIPE_SECRET_KEY_FILE` / `STRIPE_WEBHOOK_SECRET_FILE` point at files
 * whose contents are the secret (6b0661e). Setting both forms is an error.
 * Secret VALUES are never logged or returned; only env NAMES appear here.
 */

type StripeSecret = "STRIPE_SECRET_KEY" | "STRIPE_WEBHOOK_SECRET";
type Env = Readonly<Record<string, string | undefined>>;

export const SUBSCRIPTION_PLANS = ["basic", "pro"] as const;
export type SubscriptionPlan = (typeof SUBSCRIPTION_PLANS)[number];
export type BillingInterval = "monthly" | "yearly";

/** USD amounts (cents) validated against the configured price at checkout. */
export const SUBSCRIPTION_AMOUNTS = {
  basic: { monthly: 999, yearly: 9999 },
  pro: { monthly: 2499, yearly: 24999 },
} satisfies Record<SubscriptionPlan, Record<BillingInterval, number>>;

export function isSubscriptionPlan(plan: unknown): plan is SubscriptionPlan {
  return plan === "basic" || plan === "pro";
}

export const billingEnabled = (env: Env = process.env) => env.ORBA_BILLING_ENABLED === "true";

/** The separate deliberate flag required before any live-mode key works. */
export const liveBillingAllowed = (env: Env = process.env) => env.ORBA_BILLING_LIVE === "true";

function secret(name: StripeSecret, env: Env = process.env) {
  const file = env[`${name}_FILE`];
  if (file && env[name]) throw new Error("Ambiguous Stripe secret configuration");
  return (file ? readFileSync(file, "utf8") : env[name])?.trim();
}

function secretSafe(name: StripeSecret, env: Env = process.env): string | undefined {
  try {
    return secret(name, env);
  } catch {
    return undefined;
  }
}

export function stripeLivemode(env: Env = process.env) {
  const mode = env.ORBA_STRIPE_LIVEMODE;
  if (mode !== "true" && mode !== "false") throw new Error("Stripe mode must be explicit");
  return mode === "true";
}

export function stripe(env: Env = process.env) {
  const livemode = stripeLivemode(env);
  if (livemode && !liveBillingAllowed(env)) {
    throw new Error("Live Stripe billing is disabled");
  }
  const prefix = livemode ? "live" : "test";
  const key = secret("STRIPE_SECRET_KEY", env);
  if (!key || !new RegExp(`^(?:sk|rk)_${prefix}_`).test(key))
    throw new Error("Stripe credential does not match configured mode");
  return new Stripe(key, { maxNetworkRetries: 1, timeout: 10000 });
}

export function stripeWebhookSecret(env: Env = process.env) {
  const value = secret("STRIPE_WEBHOOK_SECRET", env);
  if (!value?.startsWith("whsec_")) throw new Error("Stripe webhook is not configured");
  return value;
}

/**
 * Non-throwing feature detection used by the billing routes: billing only
 * counts as configured when the master switch is on, a secret key is
 * present, the pinned mode matches the key, and (for live mode) the
 * separate live flag is set. Webhook configuration is checked separately
 * by the webhook route via {@link webhookConfigured}.
 */
export function stripeConfigured(env: Env = process.env): boolean {
  if (!billingEnabled(env)) return false;
  let livemode: boolean;
  try {
    livemode = stripeLivemode(env);
  } catch {
    return false;
  }
  if (livemode && !liveBillingAllowed(env)) return false;
  const key = secretSafe("STRIPE_SECRET_KEY", env);
  if (!key) return false;
  return new RegExp(`^(?:sk|rk)_${livemode ? "live" : "test"}_`).test(key);
}

export function webhookConfigured(env: Env = process.env): boolean {
  if (!stripeConfigured(env)) return false;
  const value = secretSafe("STRIPE_WEBHOOK_SECRET", env);
  return Boolean(value?.startsWith("whsec_"));
}

/** Clean inert response for checkout/portal/webhook when not configured. */
export function billingNotConfiguredResponse(): Response {
  return Response.json(
    { code: "BILLING_NOT_CONFIGURED", error: "Billing is not configured on this deployment." },
    { status: 501, headers: { "Cache-Control": "no-store" } },
  );
}

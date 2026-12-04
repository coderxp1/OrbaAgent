import { readFileSync } from "node:fs";
import Stripe from "stripe";

type StripeSecret = "STRIPE_SECRET_KEY" | "STRIPE_WEBHOOK_SECRET";

function secret(name: StripeSecret) {
  const file = process.env[`${name}_FILE`];
  if (file && process.env[name]) throw new Error("Ambiguous Stripe secret configuration");
  return (file ? readFileSync(file, "utf8") : process.env[name])?.trim();
}

export function stripeLivemode() {
  const mode = process.env.ORBA_STRIPE_LIVEMODE;
  if (mode !== "true" && mode !== "false") throw new Error("Stripe mode must be explicit");
  return mode === "true";
}

export function stripe() {
  const prefix = stripeLivemode() ? "live" : "test";
  const key = secret("STRIPE_SECRET_KEY");
  if (!key || !new RegExp(`^(?:sk|rk)_${prefix}_`).test(key))
    throw new Error("Stripe credential does not match configured mode");
  return new Stripe(key, { maxNetworkRetries: 1, timeout: 10000 });
}

export function stripeWebhookSecret() {
  const value = secret("STRIPE_WEBHOOK_SECRET");
  if (!value?.startsWith("whsec_")) throw new Error("Stripe webhook is not configured");
  return value;
}

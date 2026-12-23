import type Stripe from "stripe";
import type { SubscriptionPrice } from "./prices";

export function subscriptionAccess(
  subscriptions: readonly Stripe.Subscription[],
  prices: readonly SubscriptionPrice[],
  customer: string,
  now = Date.now(),
) {
  const grants = subscriptions.flatMap((subscription) => {
    const owner =
      typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id;
    if (owner !== customer || subscription.items.has_more || subscription.items.data.length !== 1)
      return [];
    const item = subscription.items.data[0];
    const price = prices.find(
      (entry) => entry.id === item.price.id && entry.currency === item.price.currency,
    );
    if (
      !price &&
      item.price.id !== process.env.STRIPE_MONTHLY_PRICE_ID &&
      item.price.id !== process.env.STRIPE_YEARLY_PRICE_ID
    )
      return [];
    if (!price && subscription.status !== "active") return [];
    const invoice = subscription.latest_invoice;
    const trial = subscription.status === "trialing";
    const end = trial ? subscription.trial_end : item.current_period_end;
    if (
      !end ||
      end * 1000 <= now ||
      (!trial &&
        (subscription.status !== "active" ||
          typeof invoice !== "object" ||
          invoice?.status !== "paid"))
    )
      return [];
    return [{ plan: price?.plan ?? "pro", end, trial, subscriptionId: subscription.id }];
  });
  return grants.sort(
    (a, b) => Number(b.plan === "pro") - Number(a.plan === "pro") || b.end - a.end,
  )[0];
}

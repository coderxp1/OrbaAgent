export const plans = ["basic", "pro"] as const;
export const currencies = ["usd", "eur"] as const;
export const intervals = ["monthly", "yearly"] as const;

export interface SubscriptionPrice {
  id: string;
  plan: (typeof plans)[number];
  currency: (typeof currencies)[number];
  interval: (typeof intervals)[number];
}

export function subscriptionPrices(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const prices: SubscriptionPrice[] = [];
  for (const plan of plans)
    for (const currency of currencies)
      for (const interval of intervals) {
        const id =
          env[
            `STRIPE_PRICE_${plan.toUpperCase()}_${currency.toUpperCase()}_${interval.toUpperCase()}`
          ];
        if (!id || !/^price_[A-Za-z0-9]+$/.test(id) || prices.some((price) => price.id === id))
          return [];
        prices.push({ id, plan, currency, interval });
      }
  return prices;
}

export function checkoutPrice(prices: SubscriptionPrice[], selection: unknown) {
  if (!selection || typeof selection !== "object") return undefined;
  const { plan, currency, interval } = selection as Partial<SubscriptionPrice>;
  return prices.find(
    (price) => price.plan === plan && price.currency === currency && price.interval === interval,
  );
}

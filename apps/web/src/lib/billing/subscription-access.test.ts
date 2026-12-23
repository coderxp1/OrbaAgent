import type Stripe from "stripe";
import { expect, it } from "vitest";
import { checkoutPrice, currencies, intervals, plans, subscriptionPrices } from "./prices";
import { subscriptionAccess } from "./subscription-access";

const config = Object.fromEntries(
  plans.flatMap((plan) =>
    currencies.flatMap((currency) =>
      intervals.map((interval) => [
        `STRIPE_PRICE_${plan.toUpperCase()}_${currency.toUpperCase()}_${interval.toUpperCase()}`,
        `price_${plan}${currency}${interval}`,
      ]),
    ),
  ),
);
const prices = subscriptionPrices(config);

it("maps all eight combinations to the same tiers across currencies and rejects incomplete or ambiguous configuration", () => {
  expect(prices).toHaveLength(8);
  for (const price of prices) expect(checkoutPrice(prices, price)).toEqual(price);
  expect(
    checkoutPrice(prices, { plan: "pro", currency: "gbp", interval: "monthly" }),
  ).toBeUndefined();
  expect(
    subscriptionPrices({
      ...config,
      STRIPE_PRICE_PRO_USD_MONTHLY: config.STRIPE_PRICE_BASIC_USD_MONTHLY,
    }),
  ).toEqual([]);
  expect(subscriptionPrices({})).toEqual([]);
});

it("grants only a linked, current trial or paid period and revokes failed or cancelled subscriptions", () => {
  for (const price of prices) {
    const subscription = {
      id: "sub_fixture",
      customer: "cus_fixture",
      status: "trialing",
      trial_end: 200,
      latest_invoice: { status: "open" },
      items: {
        has_more: false,
        data: [{ price: { id: price.id, currency: price.currency }, current_period_end: 500 }],
      },
    } as unknown as Stripe.Subscription;
    expect(subscriptionAccess([subscription], prices, "cus_fixture", 100_000)).toMatchObject({
      plan: price.plan,
      trial: true,
      end: 200,
    });
    expect(subscriptionAccess([subscription], prices, "cus_other", 100_000)).toBeUndefined();
    expect(subscriptionAccess([subscription], prices, "cus_fixture", 200_000)).toBeUndefined();
    const active: Stripe.Subscription = {
      ...subscription,
      status: "active",
      latest_invoice: { status: "paid" } as Stripe.Invoice,
    };
    expect(subscriptionAccess([active], prices, "cus_fixture", 300_000)).toMatchObject({
      plan: price.plan,
      trial: false,
      end: 500,
    });
    for (const status of ["past_due", "unpaid", "canceled", "paused"] as const)
      expect(
        subscriptionAccess([{ ...active, status }], prices, "cus_fixture", 300_000),
      ).toBeUndefined();
    expect(
      subscriptionAccess(
        [{ ...active, latest_invoice: { status: "open" } as Stripe.Invoice }],
        prices,
        "cus_fixture",
        300_000,
      ),
    ).toBeUndefined();
  }
});

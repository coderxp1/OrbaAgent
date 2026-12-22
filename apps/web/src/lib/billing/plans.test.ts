import { describe, expect, it } from "vitest";
import { PUBLIC_PLANS, formatPrice, periodLabel, priceForCycle } from "./plans";

/**
 * The displayed prices are a product-truth claim, not a design choice:
 * Basic is $9.99/month ($99.99/year) and Pro is $24.99/month
 * ($249.99/year), each with a 7-day free trial. These tests pin the
 * values so a redesign cannot silently drift the pricing page away
 * from the live rates.
 */
describe("PUBLIC_PLANS pricing truth", () => {
  it("lists exactly the Basic and Pro plans", () => {
    expect(PUBLIC_PLANS.map((plan) => plan.id)).toEqual(["basic", "pro"]);
    expect(PUBLIC_PLANS.map((plan) => plan.name)).toEqual(["Basic", "Pro"]);
  });

  it("prices Basic at $9.99 monthly and $99.99 annual", () => {
    const basic = PUBLIC_PLANS.find((plan) => plan.id === "basic");
    expect(basic?.monthlyPrice).toBe(9.99);
    expect(basic?.annualPrice).toBe(99.99);
  });

  it("prices Pro at $24.99 monthly and $249.99 annual", () => {
    const pro = PUBLIC_PLANS.find((plan) => plan.id === "pro");
    expect(pro?.monthlyPrice).toBe(24.99);
    expect(pro?.annualPrice).toBe(249.99);
  });

  it("gives every plan a 7-day free trial", () => {
    for (const plan of PUBLIC_PLANS) expect(plan.trialDays).toBe(7);
  });
});

describe("priceForCycle / formatPrice / periodLabel", () => {
  it("returns the monthly price on the monthly cycle and the annual price on the annual cycle", () => {
    const basic = PUBLIC_PLANS[0];
    expect(priceForCycle(basic, "monthly")).toBe(9.99);
    expect(priceForCycle(basic, "annual")).toBe(99.99);
  });

  it("formats prices with a dollar sign and two decimals", () => {
    expect(formatPrice(9.99)).toBe("$9.99");
    expect(formatPrice(249.99)).toBe("$249.99");
  });

  it("labels the billing period for each cycle", () => {
    expect(periodLabel("monthly")).toBe("per month");
    expect(periodLabel("annual")).toBe("per year");
  });
});

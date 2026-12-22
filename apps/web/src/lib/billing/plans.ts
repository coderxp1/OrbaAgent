/**
 * Public plan pricing — the single source of truth for what the pricing
 * page displays.
 *
 * The live prices are Basic $9.99/month ($99.99/year) and Pro
 * $24.99/month ($249.99/year), each with a 7-day free trial. Those are
 * the rates configured for the product's Stripe prices; this module
 * only carries the display values and must be updated in the same
 * change as any price change, never independently.
 *
 * There is deliberately no checkout here: the web app has no Stripe
 * client wired up (see `@/lib/billing/status`), so the pricing page
 * presents the plans and their prices and states plainly that in-app
 * checkout is not available yet, rather than simulating a purchase.
 */

export type BillingCycle = "monthly" | "annual";

export interface PublicPlan {
  id: "basic" | "pro";
  name: string;
  description: string;
  /** Whole-dollar-and-cents price for one month, billed monthly. */
  monthlyPrice: number;
  /** Price for a full year, billed annually. */
  annualPrice: number;
  /** Free-trial length in days; the same for every public plan. */
  trialDays: number;
  isPopular?: boolean;
  features: string[];
}

export const PUBLIC_PLANS: PublicPlan[] = [
  {
    id: "basic",
    name: "Basic",
    description: "For everyday work with your Orba agents.",
    monthlyPrice: 9.99,
    annualPrice: 99.99,
    trialDays: 7,
    features: [
      "Orba Light, Pro and Max chat profiles",
      "Projects, websites and artifacts",
      "Connectors for your everyday tools",
      "Image generation and editing",
    ],
  },
  {
    id: "pro",
    name: "Pro",
    description: "For heavier use, with higher limits and video.",
    monthlyPrice: 24.99,
    annualPrice: 249.99,
    trialDays: 7,
    isPopular: true,
    features: [
      "Everything in Basic",
      "Higher usage limits",
      "Video generation with Orba Video",
      "GitHub integration",
    ],
  },
];

/** The price a plan costs under the given billing cycle. */
export function priceForCycle(plan: PublicPlan, cycle: BillingCycle): number {
  return cycle === "monthly" ? plan.monthlyPrice : plan.annualPrice;
}

/** Display form of a price, e.g. `$9.99`. */
export function formatPrice(value: number): string {
  return `$${value.toFixed(2)}`;
}

/** The per-period caption shown next to a price, e.g. `per month`. */
export function periodLabel(cycle: BillingCycle): string {
  return cycle === "monthly" ? "per month" : "per year";
}

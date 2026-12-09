import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as checkout } from "./checkout/route";
import { POST as portal } from "./portal/route";
import { POST as webhook } from "./webhook/route";

/**
 * With no Stripe/billing env configured (the state of every current
 * deployment), checkout/portal/webhook must be inert: a clean 501 JSON
 * error, before any auth, database or Stripe work.
 */
const BILLING_ENV = [
  "ORBA_BILLING_ENABLED",
  "ORBA_CHECKOUT_ENABLED",
  "ORBA_BILLING_LIVE",
  "ORBA_STRIPE_LIVEMODE",
  "STRIPE_SECRET_KEY",
  "STRIPE_SECRET_KEY_FILE",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_WEBHOOK_SECRET_FILE",
] as const;

function request(path: string) {
  return new Request(`https://example.test${path}`, {
    method: "POST",
    headers: { origin: "https://example.test", "content-type": "application/json" },
    body: JSON.stringify({ plan: "pro", interval: "monthly" }),
  });
}

describe("billing routes are inert without Stripe configuration", () => {
  beforeEach(() => {
    for (const name of BILLING_ENV) vi.stubEnv(name, "");
    vi.stubEnv("ALLOWED_ORIGINS", "https://example.test");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("checkout returns 501 BILLING_NOT_CONFIGURED", async () => {
    const response = await checkout(request("/api/billing/checkout"));
    expect(response.status).toBe(501);
    await expect(response.json()).resolves.toMatchObject({ code: "BILLING_NOT_CONFIGURED" });
  });

  it("portal returns 501 BILLING_NOT_CONFIGURED", async () => {
    const response = await portal(request("/api/billing/portal"));
    expect(response.status).toBe(501);
    await expect(response.json()).resolves.toMatchObject({ code: "BILLING_NOT_CONFIGURED" });
  });

  it("webhook returns 501 BILLING_NOT_CONFIGURED (no signature check on an unconfigured deployment)", async () => {
    const response = await webhook(request("/api/billing/webhook"));
    expect(response.status).toBe(501);
    await expect(response.json()).resolves.toMatchObject({ code: "BILLING_NOT_CONFIGURED" });
  });
});

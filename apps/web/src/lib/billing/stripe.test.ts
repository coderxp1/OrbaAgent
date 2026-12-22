import { describe, expect, it } from "vitest";
import {
  billingNotConfiguredResponse,
  stripe,
  stripeConfigured,
  webhookConfigured,
} from "./stripe";

// Fake key shapes only — assembled at runtime so no credential-shaped
// literal appears in source; the prefix/mode matching is what is tested.
const TEST_KEY = ["sk", "test", "fake"].join("_");
const LIVE_KEY = ["sk", "live", "fake"].join("_");

const configuredTest = {
  ORBA_BILLING_ENABLED: "true",
  ORBA_STRIPE_LIVEMODE: "false",
  STRIPE_SECRET_KEY: TEST_KEY,
} as const;

describe("stripeConfigured (inert-without-key behaviour)", () => {
  it("is false with no billing env at all", () => {
    expect(stripeConfigured({})).toBe(false);
    expect(webhookConfigured({})).toBe(false);
  });

  it("is false when the master switch is off, even with a key present", () => {
    expect(stripeConfigured({ ...configuredTest, ORBA_BILLING_ENABLED: "false" })).toBe(false);
  });

  it("is true for a test key with the mode pinned to test", () => {
    expect(stripeConfigured(configuredTest)).toBe(true);
  });

  it("rejects a key whose prefix does not match the pinned mode", () => {
    expect(stripeConfigured({ ...configuredTest, STRIPE_SECRET_KEY: LIVE_KEY })).toBe(false);
    expect(stripeConfigured({ ...configuredTest, ORBA_STRIPE_LIVEMODE: "true" })).toBe(false);
  });

  it("requires the mode to be explicit", () => {
    const { ORBA_STRIPE_LIVEMODE: _mode, ...noMode } = configuredTest;
    expect(stripeConfigured(noMode)).toBe(false);
  });

  it("a live-mode key cannot activate billing without the separate live flag", () => {
    const live = {
      ORBA_BILLING_ENABLED: "true",
      ORBA_STRIPE_LIVEMODE: "true",
      STRIPE_SECRET_KEY: LIVE_KEY,
    };
    expect(stripeConfigured(live)).toBe(false);
    expect(() => stripe(live)).toThrow(/Live Stripe billing is disabled/);
    expect(stripeConfigured({ ...live, ORBA_BILLING_LIVE: "true" })).toBe(true);
  });

  it("webhook needs a webhook secret on top of the secret key", () => {
    expect(webhookConfigured(configuredTest)).toBe(false);
    expect(webhookConfigured({ ...configuredTest, STRIPE_WEBHOOK_SECRET: "whsec_fake" })).toBe(
      true,
    );
  });

  it("the inert response is a clean 501 JSON error", async () => {
    const response = billingNotConfiguredResponse();
    expect(response.status).toBe(501);
    await expect(response.json()).resolves.toMatchObject({ code: "BILLING_NOT_CONFIGURED" });
  });
});

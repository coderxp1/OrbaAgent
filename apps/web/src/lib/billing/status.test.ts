import { entitlementsForPlan } from "@orbaagent/shared";
import { describe, expect, it } from "vitest";
import { resolveBillingStatus } from "./status";

describe("resolveBillingStatus", () => {
  it("allows a free account, mirroring the web workspace gate", () => {
    expect(resolveBillingStatus(entitlementsForPlan("free"))).toMatchObject({
      allowed: true,
      state: "free",
      plan: "free",
      expiresAt: null,
    });
  });

  it("reports a billing-sourced paid plan as paid", () => {
    const status = resolveBillingStatus(
      entitlementsForPlan("pro", { source: "billing", expiresAt: "2027-01-01T00:00:00Z" }),
    );
    expect(status).toMatchObject({ allowed: true, state: "paid", plan: "pro" });
    expect(status.expiresAt).toBe("2027-01-01T00:00:00Z");
  });

  it("degrades an expired paid plan to free (expiry handled by entitlementsForPlan)", () => {
    const status = resolveBillingStatus(
      entitlementsForPlan("pro", {
        source: "billing",
        expiresAt: "2020-01-01T00:00:00Z",
        now: Date.parse("2026-12-09T00:00:00Z"),
      }),
    );
    expect(status.plan).toBe("free");
    expect(status.allowed).toBe(true);
  });
});

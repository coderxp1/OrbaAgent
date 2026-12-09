import { type Entitlements, hasFeature } from "@orbaagent/shared";

/**
 * Desktop billing-status mapping over the CURRENT platform entitlements.
 *
 * The current web app has no Stripe integration: subscription state lives in
 * the Supabase `entitlements` row (plan / source / status / expires_at),
 * resolved by `loadAccount` into an {@link Entitlements} snapshot (an expired
 * plan already degrades to Free there). This module is only a shape adapter
 * to the `{allowed, state, expiresAt}` contract the desktop client consumes
 * from `GET /api/billing/status` — it creates no billing state of its own.
 *
 * `allowed` mirrors the web gate: the account may use the workspace when its
 * (expiry-aware) plan grants `workspace.access`.
 */
export interface BillingStatus {
  allowed: boolean;
  state: "paid" | "manual" | "free";
  plan: Entitlements["plan"];
  expiresAt: string | null;
}

export function resolveBillingStatus(entitlements: Entitlements): BillingStatus {
  return {
    allowed: hasFeature(entitlements, "workspace.access"),
    state:
      entitlements.plan === "free"
        ? "free"
        : entitlements.source === "billing"
          ? "paid"
          : "manual",
    plan: entitlements.plan,
    expiresAt: entitlements.expiresAt ?? null,
  };
}

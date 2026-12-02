import { absoluteUrl, readJson, rejectUntrustedOrigin } from "@/lib/auth/flows";
import { accountAccess, billingEnabled } from "@/lib/billing/access";
import {
  SUBSCRIPTION_AMOUNTS,
  isSubscriptionPlan,
  stripe,
  subscriptionPrices,
} from "@/lib/billing/stripe";
import { currentAccount } from "@/lib/supabase/identity";
import { nextCookieJar, supabaseAdminClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const denied = rejectUntrustedOrigin(request);
  if (denied) return denied;
  if (!billingEnabled()) return new Response(null, { status: 503 });
  try {
    const account = await currentAccount(await nextCookieJar());
    if (!account?.emailVerified) return new Response(null, { status: 401 });
    const body = await readJson<{ plan?: unknown; interval?: unknown }>(request);
    const { plan, interval } = body ?? {};
    if (!isSubscriptionPlan(plan)) return new Response(null, { status: 400 });
    if (interval !== "monthly" && interval !== "yearly") return new Response(null, { status: 400 });
    const price = subscriptionPrices()[plan][interval];
    if (!price) return new Response(null, { status: 503 });
    const payment = stripe();
    const configuredPrice = await payment.prices.retrieve(price);
    if (
      !configuredPrice.active ||
      configuredPrice.currency !== "usd" ||
      configuredPrice.unit_amount !== SUBSCRIPTION_AMOUNTS[plan][interval] ||
      configuredPrice.recurring?.interval !== (interval === "monthly" ? "month" : "year") ||
      configuredPrice.recurring.interval_count !== 1 ||
      configuredPrice.recurring.usage_type !== "licensed"
    )
      return Response.json({ error: "This price is temporarily unavailable." }, { status: 503 });
    const access = await accountAccess(account.id);
    const admin = supabaseAdminClient();
    const now = new Date();
    const lease = new Date(now.getTime() + 120000).toISOString();
    const claim = await admin
      .from("orba_account_access")
      .update({ checkout_lease_until: lease })
      .eq("user_id", account.id)
      .or(`checkout_lease_until.is.null,checkout_lease_until.lt.${now.toISOString()}`)
      .select("user_id")
      .maybeSingle();
    if (claim.error) throw claim.error;
    if (!claim.data)
      return Response.json({ error: "Checkout is already starting." }, { status: 409 });
    try {
      let customer = access.customer;
      if (!customer) {
        // A stable creation key keeps concurrent first checkout requests on one Stripe customer.
        customer = (
          await payment.customers.create(
            {
              email: account.email,
              metadata: { orba_user_id: account.id },
            },
            { idempotencyKey: `orba-customer-${account.id}` },
          )
        ).id;
        const saved = await admin
          .from("orba_account_access")
          .update({ stripe_customer_id: customer })
          .eq("user_id", account.id);
        if (saved.error) throw saved.error;
      }
      const subscriptions = await payment.subscriptions.list({ customer, limit: 100 });
      if (
        subscriptions.data.some((s) =>
          ["active", "past_due", "unpaid", "incomplete", "trialing", "paused"].includes(s.status),
        )
      )
        return Response.json(
          { error: "You already have a subscription. Check its payment status." },
          { status: 409 },
        );
      const open = await payment.checkout.sessions.list({ customer, status: "open", limit: 1 });
      const current = open.data[0];
      if (current?.metadata?.orba_price === price && current.url) {
        return Response.json({ url: current.url }, { headers: { "Cache-Control": "no-store" } });
      }
      if (current) await payment.checkout.sessions.expire(current.id);
      const session = await payment.checkout.sessions.create(
        {
          mode: "subscription",
          integration_identifier: "orba-subscription-htwqdzmp",
          metadata: { orba_price: price },
          customer,
          line_items: [{ price, quantity: 1 }],
          success_url: absoluteUrl("/api/billing/return"),
          cancel_url: absoluteUrl("/pricing#billing"),
        },
        { idempotencyKey: `orba-checkout-${account.id}-${lease}` },
      );
      if (!session.url) return new Response(null, { status: 503 });
      return Response.json({ url: session.url }, { headers: { "Cache-Control": "no-store" } });
    } finally {
      await admin
        .from("orba_account_access")
        .update({ checkout_lease_until: null })
        .eq("user_id", account.id)
        .eq("checkout_lease_until", lease);
    }
  } catch {
    return Response.json(
      { error: "Checkout could not start. Refresh your subscription status and try again." },
      { status: 503 },
    );
  }
}

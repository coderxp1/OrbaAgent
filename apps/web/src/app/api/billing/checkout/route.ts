import { absoluteUrl, rejectUntrustedOrigin } from "@/lib/auth/flows";
import { accountAccess, billingEnabled } from "@/lib/billing/access";
import { checkoutPrice, subscriptionPrices } from "@/lib/billing/prices";
import { stripe } from "@/lib/billing/stripe";
import { currentAccount } from "@/lib/supabase/identity";
import { nextCookieJar, supabaseAdminClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const denied = rejectUntrustedOrigin(request);
  if (denied) return denied;
  if (!billingEnabled() || process.env.ORBA_CHECKOUT_ENABLED !== "true") return new Response(null, { status: 503 });
  try {
    const account = await currentAccount(await nextCookieJar());
    if (!account?.emailVerified) return new Response(null, { status: 401 });
    const prices = subscriptionPrices();
    if (!prices.length) return new Response(null, { status: 503 });
    const selection = checkoutPrice(prices, await request.json().catch(() => null));
    if (!selection) return new Response(null, { status: 400 });
    const price = selection.id;
    const payment = stripe();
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
      const subscriptions = [];
      for await (const subscription of payment.subscriptions.list({ customer, status: "all", limit: 100 }))
        subscriptions.push(subscription);
      if (
        subscriptions.some((s) =>
          ["active", "past_due", "unpaid", "incomplete", "trialing", "paused"].includes(s.status),
        )
      )
        return Response.json(
          { error: "You already have a subscription. Check its payment status." },
          { status: 409 },
        );
      const open = await payment.checkout.sessions.list({ customer, status: "open", limit: 1 });
      if (open.data.length) {
        if (open.data[0].metadata?.orba_price !== price)
          return Response.json(
            { error: "You have a checkout open for another billing interval." },
            { status: 409 },
          );
        return Response.json(
          { url: open.data[0].url },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      const session = await payment.checkout.sessions.create(
        {
          mode: "subscription",
          client_reference_id: account.id,
          metadata: { orba_price: price },
          subscription_data: { metadata: { orba_user_id: account.id }, ...(!subscriptions.some((subscription) =>
            subscription.items.data.some((item) => prices.some((entry) => entry.id === item.price.id)),
          ) ? { trial_period_days: 7 } : {}) },
          payment_method_collection: "always",
          automatic_tax: { enabled: process.env.ORBA_STRIPE_TAX_ENABLED === "true" },
          billing_address_collection: "required",
          customer_update: { address: "auto" },
          customer,
          line_items: [{ price, quantity: 1 }],
          success_url: absoluteUrl("/api/billing/return"),
          cancel_url: absoluteUrl("/api/billing/return"),
        },
        { idempotencyKey: `orba-checkout-${account.id}-${price}-${Math.floor(Date.now() / 3600000)}` },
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
      {
        error:
          "Checkout could not start. If you already opened Checkout, finish or close that session first.",
      },
      { status: 503 },
    );
  }
}

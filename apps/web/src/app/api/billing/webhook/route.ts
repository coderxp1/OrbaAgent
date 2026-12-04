import { billingEnabled } from "@/lib/billing/access";
import { stripe, stripeLivemode, stripeWebhookSecret } from "@/lib/billing/stripe";
import { subscriptionPrices } from "@/lib/billing/prices";
import { subscriptionAccess } from "@/lib/billing/subscription-access";
import { supabaseAdminClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const signature = request.headers.get("stripe-signature");
  if (!billingEnabled()) return new Response(null, { status: 503 });
  if (!signature) return new Response(null, { status: 400 });
  let config;
  try {
    config = { payment: stripe(), secret: stripeWebhookSecret(), livemode: stripeLivemode() };
  } catch {
    return new Response(null, { status: 503 });
  }
  const { payment, secret, livemode } = config;
  let event: ReturnType<typeof payment.webhooks.constructEvent>;
  try {
    event = payment.webhooks.constructEvent(await request.text(), signature, secret);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (
    ![
      "checkout.session.completed",
      "checkout.session.async_payment_succeeded",
      "customer.subscription.paused",
      "customer.subscription.resumed",
      "customer.subscription.created",
      "customer.subscription.updated",
      "customer.subscription.deleted",
      "invoice.paid",
      "invoice.payment_failed",
    ].includes(event.type)
  )
    return new Response(null, { status: 204 });
  const object = event.data.object as { customer?: string | { id: string } | null };
  const customer = typeof object.customer === "string" ? object.customer : object.customer?.id;
  if (!customer) return new Response(null, { status: 204 });
  try {
    if (event.livemode !== livemode)
      return new Response(null, { status: 400 });
    const prices = subscriptionPrices();
    if (!prices.length) return new Response(null, { status: 503 });
    const admin = supabaseAdminClient();
    const { data: account, error: accountError } = await admin.from("orba_account_access")
      .select("stripe_revision").eq("stripe_customer_id", customer).maybeSingle();
    if (accountError) throw accountError;
    if (!account) return new Response(null, { status: 204 });
    const subscriptions = [];
    for await (const subscription of payment.subscriptions.list({
      customer, status: "all", expand: ["data.latest_invoice"],
    })) subscriptions.push(subscription);
    const grant = subscriptionAccess(subscriptions, prices, customer);
    const end = grant ? new Date(grant.end * 1000).toISOString() : null;
    const { error } = await admin.rpc("orba_reconcile_subscription", {
      p_event: event.id, p_customer: customer, p_revision: account.stripe_revision,
      p_plan: grant?.plan ?? null, p_subscription: grant?.subscriptionId ?? null,
      p_trial: grant?.trial ? end : null, p_paid: grant && !grant.trial ? end : null,
    });
    if (error) throw error;
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 503 });
  }
}

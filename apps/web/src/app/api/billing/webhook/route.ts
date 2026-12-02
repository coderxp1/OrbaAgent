import { billingEnabled } from "@/lib/billing/access";
import {
  SUBSCRIPTION_PLANS,
  type SubscriptionPlan,
  stripe,
  subscriptionPrices,
} from "@/lib/billing/stripe";
import { supabaseAdminClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const signature = request.headers.get("stripe-signature");
  if (!secret || !billingEnabled()) return new Response(null, { status: 503 });
  if (!signature) return new Response(null, { status: 400 });
  let payment: ReturnType<typeof stripe>;
  try {
    payment = stripe();
  } catch {
    return new Response(null, { status: 503 });
  }
  let event: ReturnType<typeof payment.webhooks.constructEvent>;
  try {
    event = payment.webhooks.constructEvent(await request.text(), signature, secret);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (event.livemode && process.env.ORBA_BILLING_LIVE !== "true")
    return new Response(null, { status: 400 });
  if (
    ![
      "checkout.session.completed",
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
    const prices = subscriptionPrices();
    let paidPlan: SubscriptionPlan | null = null;
    let lastPaidPeriod = 0;
    for await (const subscription of payment.subscriptions.list({
      customer,
      status: "active",
      expand: ["data.latest_invoice"],
    })) {
      const invoice = subscription.latest_invoice;
      if (typeof invoice !== "object" || invoice?.status !== "paid") continue;
      for (const item of subscription.items.data) {
        const plan = SUBSCRIPTION_PLANS.find((candidate) =>
          Object.values(prices[candidate]).includes(item.price.id),
        );
        if (plan && item.current_period_end > lastPaidPeriod) {
          lastPaidPeriod = item.current_period_end;
          paidPlan = plan;
        }
      }
    }
    const { error } = await supabaseAdminClient()
      .from("orba_account_access")
      .update({
        paid_until: lastPaidPeriod ? new Date(lastPaidPeriod * 1000).toISOString() : null,
        paid_plan: paidPlan,
        stripe_event_at: event.created,
      })
      .eq("stripe_customer_id", customer)
      .lte("stripe_event_at", event.created);
    if (error) throw error;
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 503 });
  }
}

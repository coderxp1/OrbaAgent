import { billingEnabled } from "@/lib/billing/access";
import { stripe, subscriptionPrices } from "@/lib/billing/stripe";
import { supabaseAdminClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const signature = request.headers.get("stripe-signature");
  if (!secret || !billingEnabled()) return new Response(null, { status: 503 });
  if (!signature) return new Response(null, { status: 400 });
  const payment = stripe();
  let event: ReturnType<typeof payment.webhooks.constructEvent>;
  try {
    event = payment.webhooks.constructEvent(await request.text(), signature, secret);
  } catch {
    return new Response(null, { status: 400 });
  }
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
    const accepted = Object.values(subscriptionPrices()).filter(Boolean);
    let lastPaidPeriod = 0;
    for await (const subscription of payment.subscriptions.list({
      customer,
      status: "active",
      expand: ["data.latest_invoice"],
    })) {
      const invoice = subscription.latest_invoice;
      if (typeof invoice !== "object" || invoice?.status !== "paid") continue;
      for (const item of subscription.items.data) {
        if (accepted.includes(item.price.id))
          lastPaidPeriod = Math.max(lastPaidPeriod, item.current_period_end);
      }
    }
    const { error } = await supabaseAdminClient()
      .from("orba_account_access")
      .update({
        paid_until: lastPaidPeriod ? new Date(lastPaidPeriod * 1000).toISOString() : null,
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

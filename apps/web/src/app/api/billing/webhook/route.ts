import { subscriptionPrices } from "@/lib/billing/prices";
import {
  billingNotConfiguredResponse,
  stripe,
  stripeLivemode,
  stripeWebhookSecret,
  webhookConfigured,
} from "@/lib/billing/stripe";
import { subscriptionAccess } from "@/lib/billing/subscription-access";
import { supabaseAdminClient } from "@/lib/supabase/server";

/**
 * Stripe webhook, recovered from codex/desktop-subscriptions 772137f +
 * 6b0661e (signature verification, explicit pinned mode, secret-file
 * mounts, event de-duplication + revision-checked reconciliation).
 *
 * Adaptation to the current platform: reconciliation writes through
 * `orba_reconcile_subscription`, which updates the account's single
 * `public.entitlements` row (plan / source='billing' / status /
 * expires_at / billing_ref) plus the Stripe linkage row — there is no
 * parallel paid_until/paid_plan store anymore.
 *
 * Inert (501 JSON) when billing/Stripe/webhook are not configured.
 * Signatures are always verified when configured, and events whose
 * livemode does not match the pinned mode are rejected.
 */
export async function POST(request: Request) {
  if (!webhookConfigured()) return billingNotConfiguredResponse();
  const signature = request.headers.get("stripe-signature");
  if (!signature) return new Response(null, { status: 400 });
  let config: {
    payment: ReturnType<typeof stripe>;
    secret: ReturnType<typeof stripeWebhookSecret>;
    livemode: ReturnType<typeof stripeLivemode>;
  };
  try {
    config = { payment: stripe(), secret: stripeWebhookSecret(), livemode: stripeLivemode() };
  } catch {
    return billingNotConfiguredResponse();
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
    if (event.livemode !== livemode) return new Response(null, { status: 400 });
    const prices = subscriptionPrices();
    if (!prices.length) return billingNotConfiguredResponse();
    const admin = supabaseAdminClient();
    const { data: account, error: accountError } = await admin
      .from("orba_billing_accounts")
      .select("stripe_revision")
      .eq("stripe_customer_id", customer)
      .maybeSingle();
    if (accountError) throw accountError;
    if (!account) return new Response(null, { status: 204 });
    const subscriptions = [];
    for await (const subscription of payment.subscriptions.list({
      customer,
      status: "all",
      expand: ["data.latest_invoice"],
    }))
      subscriptions.push(subscription);
    const grant = subscriptionAccess(subscriptions, prices, customer);
    const end = grant ? new Date(grant.end * 1000).toISOString() : null;
    const { error } = await admin.rpc("orba_reconcile_subscription", {
      p_event: event.id,
      p_customer: customer,
      p_revision: (account as { stripe_revision: number }).stripe_revision,
      p_plan: grant?.plan ?? null,
      p_subscription: grant?.subscriptionId ?? null,
      p_paid: end,
    });
    if (error) throw error;
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 503 });
  }
}

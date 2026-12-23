/**
 * Post-checkout landing, recovered from codex/desktop-subscriptions
 * (cca0f1e lineage). Deliberately grants nothing: it only tells the user
 * to return to the app, where /api/billing/status re-verifies payment
 * from reconciled entitlements. (The pricing-staging variant redirected
 * to /pricing#billing; the desktop text response is kept because the
 * desktop client is the caller that lands here.)
 */
export function GET() {
  return new Response(
    "Return to Orba Desktop and select Check access. Orba verifies payment before restoring access.",
    {
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
      },
    },
  );
}

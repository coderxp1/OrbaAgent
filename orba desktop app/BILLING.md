# Desktop trial and subscriptions

Stage the Supabase migration and backend together with the Windows installer. Keep the public installer on its current release until the integration is accepted.

- Enable the Google provider on the Supabase project and allow the staging Orba origin's /auth/callback URL. Set APP_URL to the staging origin. Enable AUTH_PUBLIC_REGISTRATION for email sign-up. The desktop uses the system browser and a one-use, verifier-bound handoff to transfer the Supabase session.
- Apply migration 20261202_0004_desktop_trial.sql. Store a stable ORBA_SESSION_SECRET of at least 32 characters and the Supabase service-role key in the server secret store.
- Configure STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_MONTHLY_PRICE_ID and STRIPE_YEARLY_PRICE_ID for one Stripe account. Subscribe the /api/billing/webhook endpoint to checkout.session.completed, customer.subscription.created, customer.subscription.updated, customer.subscription.deleted, invoice.paid and invoice.payment_failed.
- Enable ORBA_BILLING_ENABLED after staging is configured. A verified account receives one seven-day trial on first access under the enabled policy. Supabase account operations are blocked after expiry until Stripe confirms a current paid period. Older desktop builds and web requests using the same account face the same backend check.
- Test a real Google sign-in, email registration, desktop restart, trial expiry, monthly and yearly Stripe test checkout, signature verification, payment recovery and subscription cancellation. A Checkout redirect alone cannot unlock access.

For rollback, restore the previous web image and release link together. Keep the access records and active Stripe subscriptions for reconciliation.

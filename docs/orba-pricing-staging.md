# Orba pricing and billing staging review

December 2, 2026. All amounts are USD except where specified. The two subscription prices are proposed. This worktree is a local staging preview and uses no live payment configuration.

## Catalog and customer terms

| Plan | Monthly | Yearly, paid upfront | Yearly savings vs 12 monthly payments |
| --- | ---: | ---: | ---: |
| Orba Basic | $9.99 | $99.99 | $19.89 (16.59%) |
| Orba Pro | $24.99 | $249.99 | $49.89 (16.64%) |

One seven-day trial per verified Orba account, starting when the account first reaches the enabled billing workflow. The trial uses Basic access and reduced allowances. Checkout is opt-in. The trial ends automatically without a payment. A paid monthly or yearly subscription renews until canceled. For standard cancellation at period end, the customer keeps access through the paid-through date. Disclose the total including applicable tax and the renewal schedule before the customer submits payment. Confirm regional cancellation and digital-service requirements before launch. [Stripe Tax for subscriptions](https://docs.stripe.com/billing/taxes/collect-taxes)

## Proposed launch allowances

| Per account | 7-day trial | Basic per UTC month | Pro per UTC month |
| --- | ---: | ---: | ---: |
| AI runs | 10 | 50 | 140 |
| Image requests | 3 | 10 | 40 |
| Premium-model runs within AI run allowance | 0 | 0 | Up to 20 after model-cost gating passes |
| Total hosted worker wall time | 15 min | 5 h | 20 h |
| Hosted concurrent jobs | 1 | 1 | 2 after queue validation |
| Task duration limit | 3 min | 6 min | 15 min after timeout and resume validation |
| Retained artifacts | 250 MB | 1 GB | 5 GB |
| Included HeyGen video | 0 | 0 | 0 |

AI run and image request limits are implemented for the metered chat path in staging. The counter measures admitted requests. Provider retries, failures, duplicate dispatches, and automatic refunds need explicit job accounting before the final customer terms are set. Annual subscribers receive the same monthly limits and unused included quota does not roll forward. A plan change uses the same monthly counters, so changing tiers does not reset usage. The paid quota resets on the first day of each UTC calendar month.

Basic is intended to include bounded autonomous runs, an isolated and approved computer session, coding, document creation, approved MCP integrations and validated standard models. Pro is intended to add qualified premium models, advanced multi-agent orchestration, bounded parallel execution, longer background jobs, priority queue weight and larger image limits. Except for features already evidenced in an isolated complete customer flow, keep these commitments out of public marketing until execution, cost caps and permission boundaries pass. The current staging comparison lists proposed run and image allowances. It does not claim that advanced orchestration, priority, computer access or a specific integration is available. The chat route currently keeps host execution tools out of the web surface.

## Unit economics

These are estimates at the proposed limits. Provider public rates are benchmarks. The account's actual invoices, currency, deployment mix, GPU throughput and merchant agreement are still required.

| Recurring direct cost per active account-month | Basic | Pro | Basis |
| --- | ---: | ---: | --- |
| IONOS models | $0.18 | $1.56 | Basic has 50 runs with 20k input and 4k output tokens each using Mistral Small at $0.11 and $0.33 per million. Pro has 120 standard runs at 30k/7k and 20 premium runs at 45k/9k using Qwen3.8-27B at $0.45 and $2.70 per million. Budget includes all steps per run, including input reused across steps. |
| Images | $0.14 | $0.56 | 10 or 40 one-megapixel image requests at $0.014. This prices a metered provider lane even when an existing fixed-cost GPU is idle. High resolution and reference images add cost. |
| Autonomous task execution | $0.35 | $1.20 | 5 or 20 worker hours at an assumed marginal $0.06 per occupied hour. Basic adds $0.05 for job overhead. VPS baseline is budgeted separately. Validate both with actual CPU/RAM, sandbox and queue occupancy. |
| Composio and other integrations | $0.10 | $0.35 | Per-account variable reserve over the base account budget. Model paid tool calls, triggers and partner pass-through separately before enabling them by default. |
| Storage and bandwidth | $0.10 | $0.30 | 1 or 5 GB at $0.015/GB-month plus storage operations, backup and proxy-egress reserve. Direct R2 egress is free under published standard pricing. External compute/proxy transfer can have separate charges. |
| HeyGen | $0.00 | $0.00 | Separate usage purchase or authorized provider account. |
| **Variable cost before payment fees** | **$0.87** | **$3.97** | Computed with unrounded inputs. |

Rate references. [IONOS US AI price list](https://docs.ionos.com/cloud/support/general-information/price-list/ionos-cloud-inc) · [Composio platform pricing](https://composio.dev/pricing/platform) · [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/) · [HeyGen API pricing](https://help.heygen.com/en/articles/10060327-heygen-api-pricing-credits-explained)

US domestic online card scenario uses 2.9% + $0.30 per transaction and 0.7% Stripe Billing. A Germany-based merchant can have different fees, including 1.5% + €0.25 for standard EEA cards before Billing. Cross-border cards, FX, Stripe Tax, disputes and refunds are excluded. [Stripe US payments](https://stripe.com/pricing) · [Stripe Billing](https://stripe.com/billing/pricing) · [Stripe Germany](https://stripe.com/en-de/pricing)

| Net calculation | Basic | Pro |
| --- | ---: | ---: |
| Fee per monthly payment | $0.66 | $1.20 |
| Fee per annual payment | $3.90 | $9.30 |
| Monthly billed contribution per account-month | $8.46 | $19.82 |
| Yearly billed contribution per account-month | $7.14 | $16.08 |
| Yearly billed contribution margin before fixed costs | 85.7% | 77.2% |

### Infrastructure and sensitivity

Use a baseline of $154/month for the sensitivity exercise. It includes a $100 VPS allocation, $25 identity/database/monitoring allowance and $29 Composio allocation. STRATO published examples are €39/month for 8 vCPU and €56/month for 12 vCPU on sample terms. This is sizing context, with actual Orba invoices needed. Incremental worker hours above are an added capacity reserve, so do not bill those hours against the same rented capacity twice in the actuals. [STRATO VPS offers](https://www.strato.de/server/linux-vserver/) · [Composio platform](https://composio.dev/pricing/platform)

The Orba GPU discovery identified an H200 NVL. For the existing host, use actual monthly all-in rental as the fixed-cost input. The $600 and $2,200 figures below are scenario inputs, with neither treated as the server's actual bill. A $2,200 24/7 estimate implies roughly $3.01/hour over 730 hours. At $600/month, 2,000 successful self-hosted images/month would allocate $0.30 each if images carried the entire GPU cost. At 10,000 images it is $0.06 each. At $2,200/month those figures are $1.10 and $0.22. Allocate shared GPU cost by the measured GPU seconds of images and video. Compare incremental inference spend against that rate, keeping any fixed GPU bill in the monthly sensitivity instead of also pricing its allocation as a per-image cost.

| Paid accounts, 70% Basic and 30% Pro, all annual | No GPU cost, $154 fixed | $600 GPU, $754 fixed | $2,200 GPU, $2,354 fixed |
| ---: | ---: | ---: | ---: |
| 100 | $828 | $228 | -$1,372 |
| 250 | $2,302 | $1,702 | $102 |
| 500 | $4,758 | $4,158 | $2,558 |

These figures are monthly contribution after modeled variable costs and fixed costs, before payroll, taxes, customer support, refunds, acquisition and trial subsidy. Break-even in this scenario is 16, 77 or 240 paid accounts respectively. At 100 paid customers and $600 GPU rent, the annual mix contributes just $2.28 per paid account after fixed costs. Budget **$0.15 per verified trial** initially, which is $1.50 per converted subscriber at 10% conversion. If all 140 Pro runs use the modeled premium route at 45k/9k tokens, model cost rises from $1.56 to $6.24 per account-month. A hard premium-model budget and a shared run-level token and worker time cap matter more than the headline run count. Use metered images for early demand if that preserves contractual flexibility.

HeyGen examples from its API list price are $0.99/min for Avatar III studio, $2.31/min for Avatar IV photo, $4.83/min for Avatar IV studio, $7.20/min for Avatar V digital twin and $5.82/min for Video Agent. One minute of Avatar V would consume about 87% of Basic's $8.33 monthly-equivalent annual revenue before any fees. Quote based on confirmed engine and duration, show the balance before submission, and charge optional prepaid credit or use the authorized customer's provider account. Exact markup and minimum purchase remain to be set after quoting and settlement tests. [HeyGen API pricing](https://help.heygen.com/en/articles/10060327-heygen-api-pricing-credits-explained)

## Architecture and rollout

1. **Identity and trial.** Supabase verified user UUID owns the trial, Stripe customer mapping and usage. Electron authenticates through a browser and redeems a verifier-bound handoff to a session. Web and desktop use the same backend identity and billing status. Expired users may sign in and manage billing or choose a paid plan. Protected workspace APIs apply the backend authorization response.
2. **Stripe catalog and portal.** Put Basic and Pro in separate Stripe products with monthly and yearly licensed prices. The server validates plan, interval, USD amount and price type before Checkout. Use the same authenticated account's Stripe customer for the customer portal. Configure cancellation at period end, payment method changes and approved plan transitions. Confirm proration and annual plan changes in the sandbox before exposing them. Configure tax codes, price behavior and tax registrations for the actual merchant. [Stripe Checkout subscriptions](https://docs.stripe.com/get-started/use-cases/saas-subscriptions) · [Customer portal](https://docs.stripe.com/customer-management/integrate-customer-portal)
3. **Billing reconciliation.** The staged webhook verifies the signature, refuses live events while live billing is off and resolves plan from configured subscription price and paid invoice. The browser return only sends the user to the billing UI. Before launch, reconcile any legacy customers and close event ordering/race cases with a per-customer reconciliation queue and stored event IDs. Verify renewal, cancel, failed payments, retry, refunds, disputes and early fraud signals. Keep previously paid access through its actual entitlement expiry during dunning according to the agreed policy. Add missing lifecycle handling and scheduled reconciliation before activation. [Stripe billing webhooks](https://docs.stripe.com/billing/subscriptions/webhooks)
4. **Usage and fulfillment.** Postgres serializes admissions by account row and derives the current quota and usage period on the server. The staging chat route meters accepted runs and image tool executions, applies iteration and input bounds, and excludes separately billed video. The staging project provider routes also block paid-account media add-ons. For production, carry one durable operation ID from admission through orchestration, integration, recovery and artifact fulfillment. Reserve against quotas before dispatch and reconcile actual token counts, worker seconds, storage bytes and provider charges on completion. Fail closed if policy or usage storage is unavailable, enforce concurrency while acquired, and apply limits at every provider entry point. Queue priority should be weighted so Basic keeps service when Pro is busy.
5. **Extras.** Keep paid usage credit tracking separate from plan allowances. Evaluate Metronome for credit rating and balance tied to the Stripe customer, while Orba owns the real-time dispatch reservation and provider request key. Use a single credit balance source and show reserved, spent and remaining amounts from reconciled data. Allow customer-owned provider authorization from the verified account, encrypt scoped credentials server-side, record owner and provider, and require explicit consent before spending their balance. The staging account UI shows included usage and identifies additional credits as unavailable until the add-on is implemented.
6. **Activation gate.** Use a separate Supabase project and Stripe sandbox with test-only keys. Set APP_URL to the staging origin and allow its auth callback in the staging Supabase project. Apply migrations 0004 and 0005 and configure four Stripe test Price IDs and webhook secret. Keep ORBA_BILLING_LIVE unset. Run Google and email auth, desktop restart, cross-client pricing/status, trial expiry, four Checkout combinations, trusted webhook reconciliation, cancel, renewal, refunds, usage cap, concurrent attempts, recovery deduplication and cross-account isolation with real sandbox objects. Lock the launch allowances only after measuring P50/P95 model and tool costs. Activate production billing and change the public installer only after approval.

## Evidence and open items

- Local staging preview is at http://127.0.0.1:3194/pricing. Screenshots cover desktop yearly, phone monthly, and an account view driven by test data.
- Browser checks cover Chromium and WebKit at 320, 390, 768 and 1,440 CSS pixels. The Electron integration fixture covers sign-in, trial expiry, protected chat and a selected Pro yearly Checkout handoff.
- Local database checks verify the migration, role grants, isolated counters, expiry, caps and continuity across a plan change. These use an embedded local Postgres test instance.
- Real Google/Supabase sign-in, Stripe sandbox operations, hosted staging, prepaid credit fulfillment, provider-account video and measured production cost remain pending. The Stripe connector was unauthenticated, and no separate Orba staging hostname or Stripe sandbox configuration was available in this session. Production remained untouched.

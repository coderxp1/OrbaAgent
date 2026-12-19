# Orba connector pilot evidence

## Private staging

The [private marketplace](https://staging.orbaagent.dev/app/integrations/marketplace) uses a dedicated Docker Compose project and a separate PostgreSQL volume. The live container continues to use the deployed image at commit `8f8cf28`. Staging uses the verified test account through the existing Supabase Auth project. It carries the public Supabase configuration for that sign-in flow and holds no live Supabase service-role key or customer-storage volume. A separate Composio owner namespace keeps the tester's staging connections distinct inside the shared `orba_production` project. Public registration is disabled in staging. The routing rule matches only `staging.orbaagent.dev`.

The project API key was installed at `/etc/orba/secrets/composio.key` using SSH standard input after verifying the VPS host key. The root-owned directory uses mode `0700`. The root-owned file uses group 1000 and mode `0440`. The stage reads the key through a read-only bind mount. From the web image running as its ordinary service user, a real Composio metadata call returned HTTP 200. A value-only scan confirmed the project credential was absent from the runtime environment and 23 browser build files.

TLS was verified over the normal public hostname. An unsigned browser is redirected to the Orba sign-in page and an unauthenticated catalog request returns 401. Tests cover the exact Supabase pilot identity, rejection of other users and API keys, and cross-tenant connector reads. The test account uses Google sign-in. After the owner added the staging callback to the Supabase allowlist, a live probe confirmed the Google handoff, secure HttpOnly PKCE cookie and return to staging when consent is canceled. Successful account sign-in and provider consent require the test account owner. An isolated Composio probe also verified the live staging callback for private GitHub, Notion, Google Calendar and Slack Connect Links and removed its four pending connections. The stage currently uses a 20-attempt daily budget and a 72-hour operator-verified Pro pilot grant for unattended reads.

## Durable connector reads

The connected-app agent tool can enqueue one approved read on a verified private account and report a job ID. The queue persists to PostgreSQL before returning success. A server worker atomically claims queued jobs, verifies ownership and the pinned OAuth connection and operation, then reserves usage and executes the read. The same accounting ledger covers immediate and background execution. Job IDs link audit events to background executions. Owner-scoped status queries provide results for 24 hours. Database tests verified the five-job queue limit, per-owner separation, denial of mismatched reservations, duplicate reservation rejection, interrupted claims and direct database access denial. The live staging worker moved a synthetic job with a mismatched owner to authorization-required with zero provider reservations.

A worker restart preserves queued jobs. When an in-flight claim expires, the job reports interruption and does not replay a call of uncertain outcome. Replaced or revoked connections go to authorization-required before execution. This pilot handles approved read operations. General multi-step autonomous job plans and write approvals need separate validation.

## Baseline test investigation

All 52 failures reproduced on Windows at deployed baseline `8f8cf28`. The baseline Linux run used Node 22 and FFmpeg in a clean isolated container. Fifty of the original failures cleared in Linux. Three browser tests then failed with missing Chromium in that container. The browser suites passed 23 of 23 after installing Chromium and its Linux dependencies.

The full Linux candidate suite at `bfa55fc` passed 906 tests with three skips and zero failures. The subsequent private sign-in change passed all 19 targeted auth tests and a production-mode image build.

| Windows failures | Cause and verification | Deployment impact |
| ---: | --- | --- |
| 38 | The MCP Hub and HeyGen fixtures require POSIX owner and mode checks. The Hub correctly refuses to create a private store when the Windows filesystem cannot provide those guarantees. All these tests passed on Linux. | Keep the current POSIX boundary and validate MCP on Linux. Desktop uses the server Hub through the existing network path. |
| 12 | Existing media, voice and SQLite tests rely on POSIX child-process, file-lock and executable behavior. Windows reported locked WAL files, absent SIGKILL semantics and FFmpeg failures. All twelve passed in the clean Linux run. | Keep Linux FFmpeg and Node prerequisites in the release image. These tests do not exercise the connector PostgreSQL queue. |
| 2 | SDXL chat fixtures expected a Qwen model even though the local worker contract selects the model reported by the diffusion backend. The fixtures also left a SQLite handle open in teardown. | Fixtures now advertise the SDXL model, check payloads outside mocked fetch error handling, and close the media job store before cleanup. This does not change media behavior. |

## Activation and rollback

Stage candidate deployed from `649ab14c1d0bd21199a9963ae90d38583fd9914c`, image `sha256:06e7c3611f1ad5a7f1f2c46cd6426f078cdb097c1b1239c3a94f31c3f53ecdc7`. The live production image remains `sha256:932ab4fda6f5d1abb0730ff88070eacfb52c5ce1acc15f03d6b15ebefc8b69a8`. Desktop staging source is at `fd98aa6c59a9d8ea54670e1cb3b69c8cd541480b` on the separate desktop branch. Publisher checks and real provider consent, read, background dispatch, isolation and revocation evidence are required before a public release. Keep the production overlay and public marketplace disabled until written commercial terms and explicit release approval are received.

Composio acknowledged receipt of Orba's December 2 sales inquiry about embedded commercial use on Basic and Pro, required agreements, attribution, and OAuth branding. The inquiry used the publicly listed Orba contact address for replies. Written terms are pending.

To take the private stage offline, stop its Compose web service. Its exact host route disappears automatically, and its database volume is retained for investigation. For production rollback after a future approved activation, restore the previously recorded production image, remove the Composio overlay and worker configuration, and restart the web service. The additive migrations contain only connector data and can remain in place. Disable provider access at the Composio project level only if a credential needs rotation or affected permissions must be revoked. Desktop rollback restores the prior signed installer.

## Estimated connector operating costs

Staging reuses the current VPS and excludes live media and GPU services. Its capped pilot allows at most 20 attempted operations per day, or roughly 600 per 30 days at full usage. On the published Pro base rate of $29 per month, eligible own-auth calls priced at $0.0003 would represent $0.18 of usage for 600 calls before credits or included allocations. Managed OAuth is billed at the published per-integration rate. Use the live per-provider usage export to model the actual mix before pricing a production allowance.

Model token charges for chat and any agent planning remain separate. PostgreSQL stores temporary bounded job results and execution metadata. The connector budget covers provider execution, and API requests for discovery, status and authorization count against the organization rate limit independently. Apply organization spend controls and verify retention, DPA and negotiated terms before scaling. [Platform pricing](https://composio.dev/pricing/platform) · [Rate limits](https://docs.composio.dev/reference/rate-limits) · [Commercial terms](https://composio.dev/terms)

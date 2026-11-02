# Account authentication with Supabase — setup & acceptance runbook

Status (2026-11-02): **live in production.** Credentials are configured on the
production host only (root-owned `.env`, never in the repository). E-mail,
Google and GitHub providers are enabled in the Supabase project; e-mail
confirmation is on; public registration is closed.

Database: migrations 0001-0003 are applied in production (2026-11-02); the
`profiles` / `entitlements` tables are the source of truth. `auth.users.app_metadata`
(`orba_role`, `orba_plan`, service-role-writable only) is kept as a mirror by the
provisioning script and is consulted by `loadAccount()` only if a profile or
entitlement row is missing - verified in production: an account whose
app_metadata claims administrator/pro but whose rows say user/free resolves to
user/free.

Media ingest with account tenants: every account is its own tenant (auth user
id). The GPU worker's artifact ingest accepts such a workspace only when the id
resolves to an existing auth user (`apps/web/src/lib/auth/account-workspaces.ts`),
in addition to the static `ORBA_TENANT_ID`/`ORBA_TENANTS` set.

## 1. Architecture (what runs where)

| Concern | Where | Notes |
|---|---|---|
| Identity provider | Supabase Auth (e-mail/password, Google, GitHub) | Supabase stores credentials; we never see passwords. |
| Session | HttpOnly `sb-<ref>-auth-token*` cookies set **server-side** (`@supabase/ssr`) | No Supabase client in the browser; no key in client bundles. |
| Backend validation | `apps/web/src/lib/supabase/identity.ts` → `auth.getUser()` on every request | Validates against the Auth server, not a local JWT decode. Unverified e-mail ⇒ unauthenticated. |
| Identity boundary | `apps/web/src/lib/auth/guard.ts` (`resolveIdentityFromSources`) | Precedence: Orba session → API key → **Supabase session** → deployment → anonymous. |
| Tenant model | `tenantId = userId = auth.users.id` | Every existing scope rule (artifacts route, Projects SQLite rows, uploads dir, image-service lineage) keys on tenant ⇒ per-user isolation without a data migration. |
| Roles | `public.profiles.role` (`user` / `administrator`) | Only changeable via `admin_set_role()` / service role (trigger-protected). |
| Entitlements | `public.entitlements.plan` (`free` / `pro` / `enterprise`), independent from role | Matrix in `packages/shared/src/lib/entitlements.ts`. Enforced in the tool router (`services/agent-runtime/src/router.ts`) and via `authorizeFeature()` in routes. |
| Admin API | `GET/POST /api/admin/accounts` | Administrator check first, then service-role client; all changes audited in `admin_audit`. |
| RLS | `supabase/migrations/20261101_0001_identity_entitlements.sql` | Users read/update only their own profile, read only their own entitlement; anon has no grants. |

## 2. Environment variables (production `.env`, passed through `docker-compose.prod.yml` to `web` and `api`)

| Variable | Required | Exposure | Purpose |
|---|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | yes | server (name is conventional; nothing client-side reads it) | `https://<ref>.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | yes | server | anon/publishable key; all reads go through RLS |
| `SUPABASE_SERVICE_ROLE_KEY` | yes (admin API, provisioning) | **server only – never in a browser or log** | bypasses RLS |
| `SUPABASE_DB_URL` | migrations only (operator shell, not the container) | server only | `postgresql://postgres.<ref>:<pw>@…:5432/postgres` |
| `NEXT_PUBLIC_APP_URL` | yes | server | `https://orbaagent.dev` – base for redirect/e-mail links |
| `AUTH_PUBLIC_REGISTRATION` | yes | server | `false` until acceptance passes; `true` opens self-service sign-up |
| existing `ORBA_SESSION_SECRET`, `ORBA_API_KEYS` | keep | server | operator credential path stays available during transition |

## 3. Supabase dashboard configuration

**Authentication → URL configuration**
- Site URL: `https://orbaagent.dev`
- Redirect URLs (allow-list): `https://orbaagent.dev/auth/callback`, `https://orbaagent.dev/auth/confirm`, `https://orbaagent.dev/**`

**Authentication → Providers**
- Email: enabled; **Confirm email = ON**; Secure email change = ON; minimum password length 10.
- Google: enabled. Needs a Google Cloud OAuth 2.0 *Web application* client:
  - Authorised JavaScript origins: `https://orbaagent.dev`
  - Authorised redirect URI: `https://<ref>.supabase.co/auth/v1/callback`
  - Paste Client ID / Client secret into Supabase.
- GitHub: enabled. Needs a GitHub OAuth App (Settings → Developer settings → OAuth Apps):
  - Homepage URL: `https://orbaagent.dev`
  - Authorization callback URL: `https://<ref>.supabase.co/auth/v1/callback`
  - Paste Client ID / Client secret into Supabase. Our server requests scopes `read:user user:email` so a verified primary e-mail is returned.
- Account linking: leave "Allow manual linking" off; automatic linking by verified e-mail is what lets `jp@paulhartmann.dev` sign in via Google, GitHub **or** password on the same account.

**Authentication → Email templates** (token-hash flow so links work in any browser):
- Confirm signup: `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=signup&next=/app`
- Invite user: `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=invite`
- Reset password: `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=recovery`
- Change email: `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email_change`
- **SMTP:** the built-in sender is limited to a few e-mails/hour and lands in spam. Configure custom SMTP (Authentication → SMTP) before opening registration.

**Authentication → Sign in / providers → "Allow new users to sign up"**: may stay ON (our `/api/auth/register` is the gate: closed unless `AUTH_PUBLIC_REGISTRATION=true`; OAuth sign-ups create Free accounts with no media access).

## 4. Database

```bash
SUPABASE_DB_URL='postgresql://…' scripts/supabase/apply-migrations.sh
```
Creates `profiles`, `entitlements`, `organizations`, `organization_members`, `admin_audit`, the
`handle_new_user` trigger (profile + Free entitlement for every new auth user), `is_admin()`,
`admin_set_entitlement()`, `admin_set_role()`, and all RLS policies (0001); backfills accounts
that pre-date the trigger and sets explicit least-privilege grants - anon nothing, authenticated
SELECT only plus UPDATE of `display_name`/`avatar_url` (0002); adds the `entitlements -> profiles`
FK used by the admin listing (0003). Idempotent.

Without `psql` on the host: `docker run --rm --network host --env-file <file with PGURL=...> \
-v $PWD/supabase/migrations:/m:ro postgres:17-alpine sh -c 'for f in /m/*.sql; do psql "$PGURL" -v ON_ERROR_STOP=1 -f $f; done'`.
The Supabase direct host (`db.<ref>.supabase.co:5432`) is IPv6-only; `--network host` is required
on hosts whose Docker bridge has no IPv6 (or use the session pooler on IPv4).

## 5. Provision the administrator / Pro test account

```bash
SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SERVICE_ROLE_KEY=… \
node scripts/supabase/provision-account.mjs --email jp@paulhartmann.dev --role administrator --plan pro
```
- Creates the user **unverified** and sends an invitation e-mail; opening it verifies the address
  and lands on `/reset-password?mode=invite` to choose a password.
- Sets `profiles.role=administrator`, `entitlements.plan=pro (source=manual)`.
- Prints a read-back verification (`emailConfirmedAt`, `role`, `plan`) – that output is the proof
  the account exists; nothing is claimed before it.
- Afterwards Google/GitHub sign-in with the same verified e-mail attaches to this account.

## 6. Acceptance checklist (run against https://orbaagent.dev)

1. Registration (`AUTH_PUBLIC_REGISTRATION=true` temporarily, or an invited address) → e-mail arrives → link → `/app`.
2. E-mail verification: sign-in before clicking the link ⇒ `EMAIL_NOT_VERIFIED`; after ⇒ success.
3. Google sign-in → `/auth/callback` → `/app`; `/api/auth/me` shows `providers: ["google", …]`.
4. GitHub sign-in → same.
5. Existing user password sign-in.
6. Password reset: `/forgot-password` → e-mail → `/reset-password` → new password → other sessions revoked.
7. Logout (`POST /api/auth/logout`) clears cookies; refresh keeps a live session (proxy refreshes tokens).
8. Protected workspace: `/app` without session ⇒ redirect `/login?next=/app`; APIs ⇒ 401.
9. Two different accounts: `/api/projects` and `/api/artifacts/<tenant>/…` are disjoint; cross-tenant URL ⇒ 403/404.
10. Admin account: `/api/auth/me` ⇒ `role=administrator, plan=pro`; a Free account calling a media tool ⇒ `ENTITLEMENT_REQUIRED`; the Pro account generates image + video.

Only after 1–10 pass: set `AUTH_PUBLIC_REGISTRATION=true` and recreate `web`.

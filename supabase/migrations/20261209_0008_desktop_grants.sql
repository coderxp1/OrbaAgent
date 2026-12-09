-- One-time, verifier-bound desktop sign-in handoffs.
-- Ported from 20261202_0004_desktop_trial.sql (desktop branches); the
-- orba_account_access table from that migration is NOT ported: the current
-- platform's subscription state lives in public.entitlements.
create table public.orba_desktop_grants (
  code_hash text primary key,
  challenge text not null,
  session_ciphertext text not null,
  expires_at timestamptz not null default now() + interval '90 seconds'
);
alter table public.orba_desktop_grants enable row level security;
revoke all on public.orba_desktop_grants from public, anon, authenticated;
grant select, insert, delete on public.orba_desktop_grants to service_role;

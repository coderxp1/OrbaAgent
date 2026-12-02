-- One trial per verified account and private, short-lived desktop handoffs.
create table public.orba_account_access (
  user_id uuid primary key references auth.users(id) on delete cascade,
  trial_started_at timestamptz not null default now(),
  stripe_customer_id text unique,
  paid_until timestamptz,
  checkout_lease_until timestamptz,
  stripe_event_at bigint not null default 0
);
alter table public.orba_account_access enable row level security;
revoke all on public.orba_account_access from public, anon, authenticated;
grant select, insert, update, delete on public.orba_account_access to service_role;

create table public.orba_desktop_grants (
  code_hash text primary key,
  challenge text not null,
  session_ciphertext text not null,
  expires_at timestamptz not null default now() + interval '90 seconds'
);
alter table public.orba_desktop_grants enable row level security;
revoke all on public.orba_desktop_grants from public, anon, authenticated;
grant select, insert, delete on public.orba_desktop_grants to service_role;

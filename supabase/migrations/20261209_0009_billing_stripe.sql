-- Stripe billing consolidation onto the CURRENT entitlements system.
--
-- Recovered sources:
--   * 20261202_0005_billing_usage.sql (codex/pricing-staging, c9e8a56)
--   * 20261204_0005_stripe_reconciliation.sql (codex/desktop-subscriptions, 772137f)
-- Both recovered migrations are renumbered/merged here as 0009: the current
-- branch already uses 20261202_0006/_0007 and 20261209_0008, and both source
-- migrations assumed the parallel `orba_account_access` table, which the
-- current platform deliberately does not have (see 20261209_0008 header).
--
-- Design: `public.entitlements` stays the ONLY plan store. Stripe linkage
-- (customer / subscription / revision / checkout lease) lives in
-- `orba_billing_accounts`; webhook reconciliation writes the granted plan
-- INTO the entitlements row (source='billing') via
-- orba_reconcile_subscription(). No parallel paid_plan/paid_until store.

-- ------------------------------------------------------------- basic plan
-- Stripe sells Basic + Pro (pricing-staging); the entitlements check must
-- admit 'basic' or a reconciled Basic subscription cannot be stored.
alter table public.entitlements drop constraint if exists entitlements_plan_check;
alter table public.entitlements
  add constraint entitlements_plan_check check (plan in ('free', 'basic', 'pro', 'enterprise'));

-- ------------------------------------------------------- stripe linkage
create table if not exists public.orba_billing_accounts (
  user_id uuid primary key references public.entitlements(user_id) on delete cascade,
  stripe_customer_id text unique,
  stripe_subscription_id text,
  stripe_revision bigint not null default 0,
  checkout_lease_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.orba_billing_accounts enable row level security;
revoke all on public.orba_billing_accounts from public, anon, authenticated;
grant select, insert, update, delete on public.orba_billing_accounts to service_role;

drop trigger if exists orba_billing_accounts_set_updated_at on public.orba_billing_accounts;
create trigger orba_billing_accounts_set_updated_at before update on public.orba_billing_accounts
  for each row execute function public.set_updated_at();

-- ------------------------------------------------- webhook event dedupe
create table if not exists public.orba_stripe_events (
  event_id text primary key,
  processed_at timestamptz not null default now()
);
alter table public.orba_stripe_events enable row level security;
revoke all on public.orba_stripe_events from public, anon, authenticated;
grant insert, select on public.orba_stripe_events to service_role;

-- ------------------------------------------- reconciliation (from 772137f)
-- De-duplicates by Stripe event id, refuses to apply on a stale revision
-- (40001 -> the webhook returns 503 and Stripe retries), and reconciles
-- the grant INTO entitlements. A manual entitlement is never clobbered:
-- when source='manual' only the linkage row is updated.
create or replace function public.orba_reconcile_subscription(
  p_event text, p_customer text, p_revision bigint,
  p_plan text, p_subscription text, p_paid timestamptz
) returns boolean language plpgsql set search_path = '' as $$
declare
  target_user uuid;
begin
  insert into public.orba_stripe_events(event_id) values (p_event) on conflict do nothing;
  if not found then return true; end if;
  update public.orba_billing_accounts
    set stripe_revision = stripe_revision + 1,
        stripe_subscription_id = p_subscription
    where stripe_customer_id = p_customer and stripe_revision = p_revision
    returning user_id into target_user;
  if not found then
    raise exception 'Subscription changed during reconciliation' using errcode = '40001';
  end if;
  update public.entitlements
    set plan = coalesce(p_plan, 'free'),
        source = 'billing',
        status = case when p_plan is null then 'canceled' else 'active' end,
        expires_at = p_paid,
        billing_ref = p_subscription
    where user_id = target_user and source <> 'manual';
  return true;
end;
$$;
revoke all on function public.orba_reconcile_subscription(text,text,bigint,text,text,timestamptz)
  from public, anon, authenticated;
grant execute on function public.orba_reconcile_subscription(text,text,bigint,text,text,timestamptz)
  to service_role;

-- ------------------------------------------------- usage (from c9e8a56)
-- Adapted: the original metered off orba_account_access (paid_plan /
-- paid_until / trial window). Here the plan and expiry come from the
-- entitlements row. There is no server-side trial window on the current
-- platform (Stripe trialing reconciles to a dated Basic/Pro entitlement),
-- so only a current Basic/Pro entitlement is metered; anything else is
-- not admitted by this meter, exactly as an expired account was not
-- admitted by the original.
create table if not exists public.orba_billing_usage (
  user_id uuid not null references public.entitlements(user_id) on delete cascade,
  window_key text not null,
  runs integer not null default 0 check (runs >= 0),
  images integer not null default 0 check (images >= 0),
  primary key (user_id, window_key)
);
alter table public.orba_billing_usage enable row level security;
revoke all on public.orba_billing_usage from public, anon, authenticated;
grant select, insert, update on public.orba_billing_usage to service_role;

create or replace function public.orba_meter_usage(p_user_id uuid, p_operation text default null)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  entitlement public.entitlements%rowtype;
  clock_time timestamptz;
  usage_window text;
  resets_at timestamptz;
  run_limit int;
  image_limit int;
  run_count int;
  image_count int;
  allowed boolean := true;
begin
  if p_operation is not null and p_operation not in ('run', 'image') then
    raise exception 'Unknown usage operation';
  end if;
  select * into entitlement from public.entitlements where user_id = p_user_id for update;
  if not found then return jsonb_build_object('allowed', false); end if;

  clock_time := clock_timestamp();
  if entitlement.plan in ('basic', 'pro')
     and entitlement.status = 'active'
     and (entitlement.expires_at is null or entitlement.expires_at > clock_time) then
    usage_window := to_char(clock_time at time zone 'UTC', 'YYYY-MM');
    resets_at := (date_trunc('month', clock_time at time zone 'UTC') + interval '1 month') at time zone 'UTC';
    run_limit := case when entitlement.plan = 'pro' then 140 else 50 end;
    image_limit := case when entitlement.plan = 'pro' then 40 else 10 end;
  else
    return jsonb_build_object('allowed', false);
  end if;

  select u.runs, u.images into run_count, image_count
    from public.orba_billing_usage u where u.user_id = p_user_id and u.window_key = usage_window;
  run_count := coalesce(run_count, 0);
  image_count := coalesce(image_count, 0);
  if p_operation = 'run' then
    allowed := run_count < run_limit;
    if allowed then run_count := run_count + 1; end if;
  elsif p_operation = 'image' then
    allowed := image_count < image_limit;
    if allowed then image_count := image_count + 1; end if;
  end if;

  if p_operation is not null and allowed then
    insert into public.orba_billing_usage (user_id, window_key, runs, images)
      values (p_user_id, usage_window, run_count, image_count)
      on conflict on constraint orba_billing_usage_pkey
      do update set runs = excluded.runs, images = excluded.images;
  end if;
  return jsonb_build_object(
    'allowed', allowed, 'runs', run_count, 'images', image_count,
    'runLimit', run_limit, 'imageLimit', image_limit, 'resetsAt', resets_at
  );
end;
$$;
revoke all on function public.orba_meter_usage(uuid, text) from public, anon, authenticated;
grant execute on function public.orba_meter_usage(uuid, text) to service_role;

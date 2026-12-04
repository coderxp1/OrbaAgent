alter table public.orba_account_access
  add column stripe_revision bigint not null default 0,
  add column stripe_plan text check (stripe_plan in ('basic', 'pro')),
  add column stripe_subscription_id text,
  add column stripe_trial_until timestamptz;

create table public.orba_stripe_events (
  event_id text primary key,
  processed_at timestamptz not null default now()
);
alter table public.orba_stripe_events enable row level security;
revoke all on public.orba_stripe_events from public, anon, authenticated;

create function public.orba_reconcile_subscription(
  p_event text, p_customer text, p_revision bigint,
  p_plan text, p_subscription text, p_trial timestamptz, p_paid timestamptz
) returns boolean language plpgsql set search_path = '' as $$
begin
  insert into public.orba_stripe_events(event_id) values (p_event) on conflict do nothing;
  if not found then return true; end if;
  update public.orba_account_access
    set stripe_revision = stripe_revision + 1, stripe_plan = p_plan,
        stripe_subscription_id = p_subscription, stripe_trial_until = p_trial, paid_until = p_paid
    where stripe_customer_id = p_customer and stripe_revision = p_revision;
  if not found then
    raise exception 'Subscription changed during reconciliation' using errcode = '40001';
  end if;
  return true;
end;
$$;
revoke all on function public.orba_reconcile_subscription(text,text,bigint,text,text,timestamptz,timestamptz)
  from public, anon, authenticated;
grant execute on function public.orba_reconcile_subscription(text,text,bigint,text,text,timestamptz,timestamptz)
  to service_role;
grant insert, select on public.orba_stripe_events to service_role;

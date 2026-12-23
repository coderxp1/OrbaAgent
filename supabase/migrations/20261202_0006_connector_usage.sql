-- Usage is partitioned by Orba's opaque connector owner. Neither table stores arguments,
-- OAuth material, provider output, or customer data returned by an action.
create table public.orba_connector_daily_usage (
  owner_key text not null,
  usage_day date not null,
  attempts integer not null check (attempts > 0),
  primary key (owner_key, usage_day)
);

create table public.orba_connector_execution (
  id uuid primary key default gen_random_uuid(),
  owner_key text not null,
  toolkit text not null,
  operation text not null,
  outcome text not null default 'reserved' check (outcome in ('reserved', 'succeeded', 'failed')),
  created_at timestamptz not null default now()
);
create index orba_connector_execution_owner_time on public.orba_connector_execution (owner_key, created_at);

alter table public.orba_connector_daily_usage enable row level security;
alter table public.orba_connector_execution enable row level security;
revoke all on public.orba_connector_daily_usage, public.orba_connector_execution from public, anon, authenticated;
grant select, insert, update on public.orba_connector_daily_usage, public.orba_connector_execution to service_role;

create function public.orba_reserve_connector_call(
  p_owner text, p_toolkit text, p_operation text, p_daily_limit integer
) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  event_id uuid;
begin
  if p_daily_limit is null or p_daily_limit < 1 or p_daily_limit > 10000
      or length(p_owner) <> 64
      or length(p_toolkit) not between 1 and 80
      or length(p_operation) not between 1 and 200 then
    raise exception 'Invalid connector reservation';
  end if;
  insert into public.orba_connector_daily_usage (owner_key, usage_day, attempts)
  values (p_owner, (now() at time zone 'UTC')::date, 1)
  on conflict (owner_key, usage_day)
    do update set attempts = public.orba_connector_daily_usage.attempts + 1
    where public.orba_connector_daily_usage.attempts < p_daily_limit;
  if not found then return null; end if;
  insert into public.orba_connector_execution (owner_key, toolkit, operation)
  values (p_owner, p_toolkit, p_operation)
  returning id into event_id;
  return event_id;
end;
$$;
revoke all on function public.orba_reserve_connector_call(text, text, text, integer) from public, anon, authenticated;
grant execute on function public.orba_reserve_connector_call(text, text, text, integer) to service_role;

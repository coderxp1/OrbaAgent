-- Account-scoped usage. Calendar months use UTC. A trial has one fixed window.
alter table public.orba_account_access
  add column paid_plan text check (paid_plan in ('basic', 'pro'));

create table public.orba_billing_usage (
  user_id uuid not null references public.orba_account_access(user_id) on delete cascade,
  window_key text not null,
  runs integer not null default 0 check (runs >= 0),
  images integer not null default 0 check (images >= 0),
  primary key (user_id, window_key)
);
alter table public.orba_billing_usage enable row level security;
revoke all on public.orba_billing_usage from public, anon, authenticated;

-- The authenticated server supplies the account ID and operation. The database
-- derives the active plan and counters while holding the same account row lock.
create function public.orba_meter_usage(p_user_id uuid, p_operation text default null)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  account public.orba_account_access%rowtype;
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
  select * into account from public.orba_account_access where user_id = p_user_id for update;
  if not found then return jsonb_build_object('allowed', false); end if;

  clock_time := clock_timestamp();
  if account.paid_until > clock_time and account.paid_plan in ('basic', 'pro') then
    usage_window := to_char(clock_time at time zone 'UTC', 'YYYY-MM');
    resets_at := (date_trunc('month', clock_time at time zone 'UTC') + interval '1 month') at time zone 'UTC';
    run_limit := case when account.paid_plan = 'pro' then 140 else 50 end;
    image_limit := case when account.paid_plan = 'pro' then 40 else 10 end;
  elsif account.trial_started_at + interval '168 hours' > clock_time then
    usage_window := 'trial';
    resets_at := account.trial_started_at + interval '168 hours';
    run_limit := 10;
    image_limit := 3;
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
grant select, insert, update on public.orba_billing_usage to service_role;

create table public.orba_connector_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_key text not null check (length(owner_key) = 64),
  user_id uuid not null,
  app text not null,
  operation text not null,
  connection_id text not null,
  arguments jsonb not null check (
    jsonb_typeof(arguments) = 'object' and octet_length(arguments::text) <= 48000
  ),
  status text not null default 'queued' check (
    status in ('queued', 'running', 'completed', 'failed', 'authorization_required', 'interrupted')
  ),
  result text check (length(result) <= 32000),
  created_at timestamptz not null default now(),
  claim_id uuid,
  lease_until timestamptz,
  completed_at timestamptz
);
create index orba_connector_jobs_queued on public.orba_connector_jobs (created_at) where status = 'queued';
create index orba_connector_jobs_owner on public.orba_connector_jobs (owner_key, status);
alter table public.orba_connector_jobs enable row level security;
revoke all on public.orba_connector_jobs from public, anon, authenticated;
grant select, insert, update, delete on public.orba_connector_jobs to service_role;

alter table public.orba_connector_execution add column job_id uuid;
create unique index orba_connector_execution_job on public.orba_connector_execution (job_id)
  where job_id is not null;

create function public.orba_enqueue_connector_job(
  p_owner text, p_user uuid, p_app text, p_operation text, p_connection text, p_arguments jsonb
) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  job_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_owner, 817296));
  if (select count(*) from public.orba_connector_jobs
        where owner_key = p_owner and status in ('queued', 'running')) >= 5 then
    return null;
  end if;
  insert into public.orba_connector_jobs (owner_key, user_id, app, operation, connection_id, arguments)
  values (p_owner, p_user, p_app, p_operation, p_connection, p_arguments)
  returning id into job_id;
  return job_id;
end;
$$;

create function public.orba_claim_connector_job()
returns setof public.orba_connector_jobs
language plpgsql
set search_path = ''
as $$
begin
  delete from public.orba_connector_jobs where completed_at < now() - interval '24 hours';
  update public.orba_connector_jobs
     set status = 'interrupted', completed_at = now(), arguments = '{}'::jsonb
   where (status = 'running' and lease_until < now())
      or (status = 'queued' and created_at < now() - interval '24 hours');

  return query
    with next_job as (
      select id from public.orba_connector_jobs
       where status = 'queued'
       order by created_at, id limit 1 for update skip locked
    )
    update public.orba_connector_jobs j
       set status = 'running', claim_id = gen_random_uuid(), lease_until = now() + interval '2 minutes'
      from next_job where j.id = next_job.id
      returning j.*;
end;
$$;

revoke all on function public.orba_enqueue_connector_job(text, uuid, text, text, text, jsonb),
  public.orba_claim_connector_job() from public, anon, authenticated;
grant execute on function public.orba_enqueue_connector_job(text, uuid, text, text, text, jsonb),
  public.orba_claim_connector_job() to service_role;

create function public.orba_reserve_connector_job_call(
  p_owner text, p_toolkit text, p_operation text, p_daily_limit integer, p_job uuid
) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  event_id uuid;
begin
  if not exists (
    select from public.orba_connector_jobs where id = p_job and owner_key = p_owner
      and operation = p_operation and status = 'running' and lease_until > now()
  ) then
    raise exception 'Connector job is unavailable';
  end if;
  event_id := public.orba_reserve_connector_call(p_owner, p_toolkit, p_operation, p_daily_limit);
  update public.orba_connector_execution set job_id = p_job where id = event_id;
  return event_id;
end;
$$;
revoke all on function public.orba_reserve_connector_job_call(text, text, text, integer, uuid)
  from public, anon, authenticated;
grant execute on function public.orba_reserve_connector_job_call(text, text, text, integer, uuid)
  to service_role;

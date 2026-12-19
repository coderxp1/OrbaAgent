-- OrbaAgent identity, roles and entitlements.
-- Applies on top of Supabase Auth (auth.users). Idempotent.
--
-- Design:
--   * profiles      1:1 with auth.users. Carries the account ROLE (user | administrator).
--   * entitlements  1:1 with auth.users. Carries the subscription PLAN (free | pro | enterprise),
--                   independent from the role. Writable only by the service role / administrators.
--   * organizations + organization_members  for explicitly shared resources (later).
--   * admin_audit   every privileged change is recorded.
-- Row Level Security is enabled on every table; the anon/authenticated roles can only
-- reach their own rows. The service-role key bypasses RLS and is server-only.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- profiles
create table if not exists public.profiles (
  id            uuid primary key references auth.users (id) on delete cascade,
  email         text,
  display_name  text,
  avatar_url    text,
  role          text not null default 'user' check (role in ('user', 'administrator')),
  preferences   jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists profiles_email_idx on public.profiles (lower(email));

-- ------------------------------------------------------------ entitlements
create table if not exists public.entitlements (
  user_id     uuid primary key references auth.users (id) on delete cascade,
  plan        text not null default 'free' check (plan in ('free', 'pro', 'enterprise')),
  source      text not null default 'default' check (source in ('default', 'manual', 'billing')),
  status      text not null default 'active' check (status in ('active', 'past_due', 'canceled')),
  expires_at  timestamptz,
  granted_by  uuid references auth.users (id) on delete set null,
  note        text,
  billing_ref text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ----------------------------------------------------------- organizations
create table if not exists public.organizations (
  id          uuid primary key default gen_random_uuid(),
  slug        text not null unique,
  name        text not null,
  plan        text not null default 'free' check (plan in ('free', 'pro', 'enterprise')),
  created_by  uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create table if not exists public.organization_members (
  org_id      uuid not null references public.organizations (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  role        text not null default 'member' check (role in ('owner', 'admin', 'member')),
  created_at  timestamptz not null default now(),
  primary key (org_id, user_id)
);

-- ------------------------------------------------------------- admin audit
create table if not exists public.admin_audit (
  id         bigserial primary key,
  actor_id   uuid,
  action     text not null,
  subject_id uuid,
  details    jsonb not null default '{}'::jsonb,
  at         timestamptz not null default now()
);

-- -------------------------------------------------------------- utilities
create or replace function public.set_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at before update on public.profiles
  for each row execute function public.set_updated_at();
drop trigger if exists entitlements_set_updated_at on public.entitlements;
create trigger entitlements_set_updated_at before update on public.entitlements
  for each row execute function public.set_updated_at();
drop trigger if exists organizations_set_updated_at on public.organizations;
create trigger organizations_set_updated_at before update on public.organizations
  for each row execute function public.set_updated_at();

-- True when the calling JWT belongs to an administrator. SECURITY DEFINER so it
-- can be used inside policies on profiles itself without recursion.
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'administrator'
  );
$$;
revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to authenticated, service_role;

create or replace function public.is_org_member(p_org uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.organization_members m
    where m.org_id = p_org and m.user_id = auth.uid()
  );
$$;
grant execute on function public.is_org_member(uuid) to authenticated, service_role;

-- Every new auth user gets a profile and a Free entitlement.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, display_name, avatar_url)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name'),
    new.raw_user_meta_data ->> 'avatar_url'
  )
  on conflict (id) do update set email = excluded.email;
  insert into public.entitlements (user_id) values (new.id)
  on conflict (user_id) do nothing;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Keep profiles.email in sync with auth.users.email.
create or replace function public.handle_user_email_change() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update public.profiles set email = new.email where id = new.id;
  return new;
end $$;
drop trigger if exists on_auth_user_email_changed on auth.users;
create trigger on_auth_user_email_changed after update of email on auth.users
  for each row execute function public.handle_user_email_change();

-- A user may edit their own profile but never their own role.
create or replace function public.protect_profile_role() returns trigger
language plpgsql as $$
begin
  if new.role is distinct from old.role
     and coalesce(auth.role(), '') <> 'service_role'
     and not public.is_admin() then
    raise exception 'role can only be changed by an administrator' using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists profiles_protect_role on public.profiles;
create trigger profiles_protect_role before update on public.profiles
  for each row execute function public.protect_profile_role();

-- Administrator operations (callable with an administrator JWT; audited).
create or replace function public.admin_set_entitlement(
  p_user uuid, p_plan text, p_expires_at timestamptz default null, p_note text default null
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' and not public.is_admin() then
    raise exception 'administrator required' using errcode = '42501';
  end if;
  insert into public.entitlements (user_id, plan, source, status, expires_at, granted_by, note)
  values (p_user, p_plan, 'manual', 'active', p_expires_at, auth.uid(), p_note)
  on conflict (user_id) do update
    set plan = excluded.plan, source = 'manual', status = 'active',
        expires_at = excluded.expires_at, granted_by = excluded.granted_by, note = excluded.note;
  insert into public.admin_audit (actor_id, action, subject_id, details)
  values (auth.uid(), 'entitlement.set', p_user,
          jsonb_build_object('plan', p_plan, 'expires_at', p_expires_at, 'note', p_note));
end $$;
grant execute on function public.admin_set_entitlement(uuid, text, timestamptz, text) to authenticated, service_role;

create or replace function public.admin_set_role(p_user uuid, p_role text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' and not public.is_admin() then
    raise exception 'administrator required' using errcode = '42501';
  end if;
  update public.profiles set role = p_role where id = p_user;
  insert into public.admin_audit (actor_id, action, subject_id, details)
  values (auth.uid(), 'role.set', p_user, jsonb_build_object('role', p_role));
end $$;
grant execute on function public.admin_set_role(uuid, text) to authenticated, service_role;

-- ------------------------------------------------------- row level security
alter table public.profiles             enable row level security;
alter table public.entitlements         enable row level security;
alter table public.organizations        enable row level security;
alter table public.organization_members enable row level security;
alter table public.admin_audit          enable row level security;

drop policy if exists profiles_select_own on public.profiles;
create policy profiles_select_own on public.profiles
  for select to authenticated using (id = auth.uid() or public.is_admin());
drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles
  for update to authenticated using (id = auth.uid() or public.is_admin())
  with check (id = auth.uid() or public.is_admin());
-- No insert/delete for end users: rows are created by the auth trigger and
-- removed by the cascade from auth.users.

drop policy if exists entitlements_select_own on public.entitlements;
create policy entitlements_select_own on public.entitlements
  for select to authenticated using (user_id = auth.uid() or public.is_admin());
-- Writes only via admin_set_entitlement() or the service role (billing webhooks).

drop policy if exists organizations_select_member on public.organizations;
create policy organizations_select_member on public.organizations
  for select to authenticated using (public.is_org_member(id) or public.is_admin());
drop policy if exists org_members_select_member on public.organization_members;
create policy org_members_select_member on public.organization_members
  for select to authenticated using (public.is_org_member(org_id) or public.is_admin());

drop policy if exists admin_audit_select_admin on public.admin_audit;
create policy admin_audit_select_admin on public.admin_audit
  for select to authenticated using (public.is_admin());

-- Lock down default grants: anon gets nothing, authenticated gets what RLS allows.
revoke all on public.profiles, public.entitlements, public.organizations,
           public.organization_members, public.admin_audit from anon;
grant select, update on public.profiles to authenticated;
grant select on public.entitlements, public.organizations, public.organization_members,
               public.admin_audit to authenticated;

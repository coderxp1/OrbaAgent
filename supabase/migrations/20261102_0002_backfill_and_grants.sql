-- Backfill + explicit least-privilege grants.
--
-- 1) Accounts that existed before 0001 never fired handle_new_user(); give them
--    their profile and Free entitlement rows. Idempotent.
-- 2) Supabase's default privileges grant `authenticated` every table privilege on
--    new public tables. RLS already denies anything without a policy, but the
--    grants are made explicit and minimal here so the boundary does not depend
--    on policies alone: anon nothing; authenticated read-only, plus update of
--    the two self-service profile columns (the role column is trigger-protected
--    and additionally not grantable here).

insert into public.profiles (id, email, display_name, avatar_url)
select u.id, u.email,
       coalesce(u.raw_user_meta_data ->> 'full_name', u.raw_user_meta_data ->> 'name'),
       u.raw_user_meta_data ->> 'avatar_url'
from auth.users u
left join public.profiles p on p.id = u.id
where p.id is null;

insert into public.entitlements (user_id)
select u.id from auth.users u
left join public.entitlements e on e.user_id = u.id
where e.user_id is null;

revoke all on public.profiles, public.entitlements, public.organizations,
           public.organization_members, public.admin_audit from anon, authenticated;
grant select on public.profiles, public.entitlements, public.organizations,
                public.organization_members, public.admin_audit to authenticated;
grant update (display_name, avatar_url) on public.profiles to authenticated;

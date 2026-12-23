-- entitlements.user_id also references profiles(id) so PostgREST can embed
-- `profiles -> entitlements` (used by /api/admin/accounts). profiles.id already
-- cascades from auth.users, so semantics are unchanged. Idempotent.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'entitlements_user_id_profiles_fkey'
  ) then
    alter table public.entitlements
      add constraint entitlements_user_id_profiles_fkey
      foreign key (user_id) references public.profiles (id) on delete cascade;
  end if;
end $$;

notify pgrst, 'reload schema';

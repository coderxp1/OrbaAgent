-- Rollback for 20261209_0008_desktop_grants.sql
-- Removes the one-time desktop sign-in handoff grant table and everything in
-- it. Grants are 90-second, single-use rows, so dropping the table loses no
-- durable state; any in-flight desktop sign-in simply fails and can be
-- restarted from Orba Desktop. Run against the same Supabase project the
-- forward migration was applied to.
drop table if exists public.orba_desktop_grants;

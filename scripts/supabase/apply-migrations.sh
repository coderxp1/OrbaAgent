#!/usr/bin/env bash
# Apply supabase/migrations/*.sql in order using psql.
# Requires SUPABASE_DB_URL (postgres connection string from the Supabase dashboard,
# "Connection string > URI", session mode). Idempotent: migrations use IF NOT EXISTS.
set -euo pipefail
: "${SUPABASE_DB_URL:?SUPABASE_DB_URL is required}"
cd "$(dirname "$0")/../.."
for f in supabase/migrations/*.sql; do
  echo "== applying $f"
  psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -q -f "$f"
done
echo "== verifying"
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -At -c "
select 'tables', count(*) from information_schema.tables where table_schema='public' and table_name in ('profiles','entitlements','organizations','organization_members','admin_audit')
union all select 'rls_enabled', count(*) from pg_tables where schemaname='public' and rowsecurity and tablename in ('profiles','entitlements','organizations','organization_members','admin_audit')
union all select 'policies', count(*) from pg_policies where schemaname='public';"

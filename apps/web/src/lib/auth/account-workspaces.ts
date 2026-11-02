import { readServiceRoleKey, supabaseAuthEnabled } from "@/lib/supabase/env";
import { supabaseAdminClient } from "@/lib/supabase/server";

/**
 * Account-backed workspaces.
 *
 * With Supabase authentication every account is its own tenant and the tenant
 * id is the auth user id. Those workspaces are not enumerable in `ORBA_TENANTS`,
 * so the ingest boundary accepts a workspace that is a UUID *and* resolves to
 * an existing auth user through the service-role Admin API. Anything else is
 * rejected exactly as before. Positive answers are cached briefly; negative
 * answers are not cached so a freshly created account is served immediately.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const POSITIVE_TTL_MS = 5 * 60_000;
const known = new Map<string, number>();

export type UserLookup = (userId: string) => Promise<boolean>;

const defaultLookup: UserLookup = async (userId) => {
  const admin = supabaseAdminClient();
  const { data, error } = await admin.auth.admin.getUserById(userId);
  return !error && !!data?.user?.id;
};

export function accountWorkspacesAvailable(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!supabaseAuthEnabled(env)) return false;
  try {
    return readServiceRoleKey(env).length > 0;
  } catch {
    return false;
  }
}

export async function isAccountWorkspace(
  workspace: string,
  options: {
    env?: Record<string, string | undefined>;
    lookup?: UserLookup;
    now?: () => number;
  } = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  if (!UUID_RE.test(workspace) || !accountWorkspacesAvailable(env)) return false;
  const id = workspace.toLowerCase();
  const until = known.get(id);
  if (until && until > now()) return true;
  let exists = false;
  try {
    exists = await (options.lookup ?? defaultLookup)(id);
  } catch {
    exists = false;
  }
  if (exists) known.set(id, now() + POSITIVE_TTL_MS);
  return exists;
}

/** Test hook. */
export function resetAccountWorkspaceCache(): void {
  known.clear();
}

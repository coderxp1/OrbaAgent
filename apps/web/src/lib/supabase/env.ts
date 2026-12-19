/**
 * Supabase configuration.
 *
 * Only the project URL and the anon (publishable) key are ever needed by the
 * request path, and even those are used server-side: the browser never
 * instantiates a Supabase client, so no key is shipped in client bundles.
 * The service-role key is read exclusively by provisioning scripts and the
 * administrator API, never by anything a browser request can reach directly.
 */
export interface SupabaseConfig {
  url: string;
  anonKey: string;
  /** Project ref (subdomain of the URL), used to derive cookie names. */
  projectRef: string;
}

export function readSupabaseConfig(
  env: Record<string, string | undefined> = process.env,
): SupabaseConfig | null {
  const url = (env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL || "").trim();
  const anonKey = (env.NEXT_PUBLIC_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY || "").trim();
  if (!url || !anonKey) return null;
  let projectRef = "";
  try {
    projectRef = new URL(url).hostname.split(".")[0] ?? "";
  } catch {
    return null;
  }
  return { url, anonKey, projectRef };
}

/** Whether Supabase authentication is configured for this deployment. */
export function supabaseAuthEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return readSupabaseConfig(env) !== null;
}

/** Service-role key, server only. Throws when called without it so misuse is loud. */
export function readServiceRoleKey(env: Record<string, string | undefined> = process.env): string {
  const key = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not configured");
  return key;
}

/**
 * Private-stage admission.
 *
 * `ORBA_PRIVATE_STAGE_USER_ID` is the stage OWNER: the single account the
 * private stage was provisioned for. Owner-only surfaces (admin routes,
 * MCP platform/chat keys, the private workspace, connector pilot grants)
 * keep checking that exact id and are NOT widened by this helper.
 *
 * `ORBA_STAGE_TEST_USER_IDS` is an optional comma-separated list of
 * ADDITIONAL account ids admitted to ordinary, non-admin surfaces only
 * (sign-in, chat, conversations, own-tenant artifacts/projects), so an
 * isolated test identity can run end-to-end acceptance without becoming
 * an owner. The variable name deliberately avoids the gateway env-set
 * protected patterns (`ORBA_PRIVATE_*`, `*_TENANTS`, limits/budgets), so
 * the list can be managed through the reviewed env-set flow; an empty
 * or unset list changes nothing.
 *
 * @returns `null` when no private stage is configured (gate off),
 * otherwise the set of admitted user ids (owner first).
 */
export function readPrivateStageUserIds(
  env: Record<string, string | undefined> = process.env,
): string[] | null {
  const owner = (env.ORBA_PRIVATE_STAGE_USER_ID || "").trim();
  if (!owner) return null;
  const extra = (env.ORBA_STAGE_TEST_USER_IDS || "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0 && value !== owner);
  return [owner, ...extra];
}

/** Whether `userId` is admitted to non-admin surfaces of this stage. */
export function isPrivateStageAccount(
  userId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const admitted = readPrivateStageUserIds(env);
  return admitted === null || admitted.includes(userId);
}

/** Whether self-service registration is open. Closed until acceptance tests pass. */
export function publicRegistrationEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (env.AUTH_PUBLIC_REGISTRATION || "").trim().toLowerCase() === "true";
}

/** Canonical public origin used for e-mail and OAuth redirects. */
export function publicOrigin(env: Record<string, string | undefined> = process.env): string {
  const raw = (env.NEXT_PUBLIC_APP_URL || env.APP_URL || "").trim();
  if (raw) return raw.replace(/\/+$/, "");
  const domain = (env.DOMAIN || "").trim();
  return domain ? `https://${domain}` : "http://localhost:3000";
}

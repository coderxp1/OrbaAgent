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

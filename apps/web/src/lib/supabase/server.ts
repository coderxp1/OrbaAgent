import { type CookieOptions, createServerClient } from "@supabase/ssr";
import { type SupabaseClient, createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { readServiceRoleKey, readSupabaseConfig } from "./env";

/**
 * Server-side Supabase clients.
 *
 * Session cookies are HttpOnly, Secure (in production), SameSite=Lax and
 * scoped to `/`. All authentication operations (password sign-in, sign-up,
 * OAuth start, code exchange, OTP verification, sign-out) run in route
 * handlers, so the browser never needs to read the session and no Supabase
 * client runs in the browser at all.
 */

const COOKIE_OPTIONS: CookieOptions = {
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  path: "/",
};

/** Minimal cookie jar the clients read from and write to. */
export interface CookieJar {
  getAll(): { name: string; value: string }[];
  setAll?(cookies: { name: string; value: string; options?: CookieOptions }[]): void;
}

export function supabaseServerClient(jar: CookieJar): SupabaseClient | null {
  const config = readSupabaseConfig();
  if (!config) return null;
  return createServerClient(config.url, config.anonKey, {
    cookieOptions: COOKIE_OPTIONS,
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (toSet: { name: string; value: string; options?: CookieOptions }[]) => {
        if (!jar.setAll) return;
        try {
          jar.setAll(toSet.map((c) => ({ ...c, options: { ...COOKIE_OPTIONS, ...c.options } })));
        } catch {
          // Server Components cannot write cookies; the proxy/route handlers
          // refresh the session instead. Ignoring is the documented pattern.
        }
      },
    },
  });
}

/** Cookie jar backed by the current Next.js request. */
export async function nextCookieJar(): Promise<CookieJar> {
  const store = await cookies();
  return {
    getAll: () => store.getAll().map(({ name, value }) => ({ name, value })),
    setAll: (list) => {
      for (const { name, value, options } of list) store.set(name, value, options);
    },
  };
}

/** Supabase client bound to the current request's cookies. */
export async function supabaseForRequest(): Promise<SupabaseClient | null> {
  return supabaseServerClient(await nextCookieJar());
}

/**
 * Service-role client. Bypasses Row Level Security - use only in
 * administrator routes and provisioning code, never on behalf of a browser
 * request without an explicit administrator check first.
 */
export function supabaseAdminClient(): SupabaseClient {
  const config = readSupabaseConfig();
  if (!config) throw new Error("Supabase is not configured");
  return createClient(config.url, readServiceRoleKey(), {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

/** Allows a private stage to keep connector data separate from live customer data. */
export function connectorDataClient(): SupabaseClient {
  const url = process.env.ORBA_CONNECTOR_DATA_URL;
  const key = process.env.ORBA_CONNECTOR_DATA_SERVICE_KEY;
  if (!url && !key) return supabaseAdminClient();
  if (!url || !key) throw new Error("Connector data service is not configured");
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

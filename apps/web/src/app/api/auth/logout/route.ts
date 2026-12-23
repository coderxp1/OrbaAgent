import { rejectUntrustedOrigin } from "@/lib/auth/flows";
import { sessionCookieNames } from "@/lib/auth/session-cookie";
import { nextCookieJar, supabaseServerClient } from "@/lib/supabase/server";
import { cookies } from "next/headers";

/** Sign out: revoke the Supabase session and clear every session cookie. */
export async function POST(request: Request) {
  const untrusted = rejectUntrustedOrigin(request);
  if (untrusted) return untrusted;
  const client = supabaseServerClient(await nextCookieJar());
  if (client) {
    try {
      await client.auth.signOut({ scope: "local" });
    } catch {
      // Cookies are cleared below regardless.
    }
  }
  const store = await cookies();
  for (const name of sessionCookieNames()) store.delete(name);
  for (const c of store.getAll()) if (c.name.startsWith("sb-")) store.delete(c.name);
  return new Response(null, { status: 204 });
}

import { accountAccess, billingEnabled } from "@/lib/billing/access";
import { currentAccount } from "@/lib/supabase/identity";
import { nextCookieJar } from "@/lib/supabase/server";

export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  try {
    const account = await currentAccount(await nextCookieJar());
    if (!account?.emailVerified)
      return Response.json({ code: "UNAUTHENTICATED" }, { status: 401, headers });
    if (!billingEnabled())
      return Response.json({ allowed: false, state: "unavailable" }, { status: 503, headers });
    const { allowed, state, expiresAt, plan } = await accountAccess(account.id);
    return Response.json({ allowed, state, expiresAt, plan }, { headers });
  } catch {
    return Response.json({ code: "BILLING_UNAVAILABLE" }, { status: 503, headers });
  }
}

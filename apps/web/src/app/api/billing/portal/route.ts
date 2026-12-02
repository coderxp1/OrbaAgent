import { absoluteUrl, rejectUntrustedOrigin } from "@/lib/auth/flows";
import { accountAccess, billingEnabled } from "@/lib/billing/access";
import { stripe } from "@/lib/billing/stripe";
import { currentAccount } from "@/lib/supabase/identity";
import { nextCookieJar } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const denied = rejectUntrustedOrigin(request);
  if (denied) return denied;
  if (!billingEnabled()) return new Response(null, { status: 503 });
  try {
    const account = await currentAccount(await nextCookieJar());
    if (!account?.emailVerified) return new Response(null, { status: 401 });
    const { customer } = await accountAccess(account.id);
    if (!customer) return new Response(null, { status: 404 });
    const portal = await stripe().billingPortal.sessions.create({
      customer,
      return_url: absoluteUrl("/pricing#billing"),
    });
    return Response.json({ url: portal.url }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return new Response(null, { status: 503 });
  }
}

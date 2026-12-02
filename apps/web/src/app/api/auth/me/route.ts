import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { accountBilling, billingEnabled } from "@/lib/billing/access";
import { publicRegistrationEnabled, supabaseAuthEnabled } from "@/lib/supabase/env";
import { currentAccount } from "@/lib/supabase/identity";
import { nextCookieJar } from "@/lib/supabase/server";

/**
 * The signed-in account as the UI needs it. Includes the unverified state so
 * the verification screen can be shown; API routes never accept an
 * unverified account.
 */
export async function GET(request: Request) {
  const flags = { supabase: supabaseAuthEnabled(), registrationOpen: publicRegistrationEnabled() };
  if (flags.supabase) {
    const account = await currentAccount(await nextCookieJar());
    if (account) {
      const usesBilling = account.emailVerified && billingEnabled();
      const access = usesBilling ? await accountBilling(account.id).catch(() => null) : null;
      const entitlements = usesBilling ? access?.entitlements : account.entitlements;
      return Response.json({
        authenticated: account.emailVerified,
        account: {
          id: account.id,
          email: account.email,
          emailVerified: account.emailVerified,
          displayName: account.displayName,
          avatarUrl: account.avatarUrl,
          role: account.role,
          plan: entitlements?.plan ?? null,
          features: entitlements?.features ?? [],
          limits: entitlements?.limits ?? null,
          billingState: usesBilling ? (access?.state ?? "unavailable") : null,
          providers: account.providers,
        },
        flags,
      });
    }
  }
  // Operator credential sessions (transitional) still count as signed in.
  const { identity, mode } = await resolveRequestIdentity(request);
  if (authorize(identity, mode, request))
    return Response.json({ authenticated: false, account: null, flags }, { status: 401 });
  return Response.json({
    authenticated: true,
    account: {
      id: identity.userId,
      email: identity.email ?? null,
      emailVerified: true,
      displayName: identity.userId,
      avatarUrl: null,
      role: identity.role ?? "administrator",
      plan: identity.entitlements?.plan ?? "enterprise",
      features: identity.entitlements?.features ?? [],
      limits: identity.entitlements?.limits ?? null,
      providers: [identity.source],
    },
    flags,
  });
}

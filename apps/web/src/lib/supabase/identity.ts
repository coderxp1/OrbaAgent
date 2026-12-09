import {
  type Entitlements,
  type RoleId,
  type SessionIdentity,
  entitlementsForPlan,
  isPlanId,
  isRoleId,
} from "@orbaagent/shared";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { isPrivateStageAccount } from "./env";
import { type CookieJar, supabaseServerClient } from "./server";

/**
 * Resolve the caller from Supabase session cookies.
 *
 * `auth.getUser()` validates the access token against the Auth server (it does
 * not merely decode the JWT), so a forged or revoked token is rejected here.
 * The profile and entitlement rows are read through the user's own session,
 * which means Row Level Security applies to the lookup as well.
 *
 * The tenant of a personal account is the account itself (`tenantId ===
 * userId`). Every existing scoping rule (artifacts, projects, uploads, image
 * lineage) keys on the tenant, so a user can only ever reach their own data.
 */

export interface SupabaseAccount {
  id: string;
  email: string;
  emailVerified: boolean;
  displayName: string | null;
  avatarUrl: string | null;
  role: RoleId;
  entitlements: Entitlements;
  providers: string[];
}

export class UnverifiedEmailError extends Error {
  constructor(public readonly email: string) {
    super("E-mail address not verified");
    this.name = "UnverifiedEmailError";
  }
}

/** Whether Supabase asserts the account's e-mail as verified. */
export function emailIsVerified(user: User): boolean {
  if (user.email_confirmed_at) return true;
  // An OAuth identity is only trusted when the provider asserted the e-mail as
  // verified; GitHub/Google expose this as `email_verified` in identity data.
  return (user.identities ?? []).some(
    (i) => i.identity_data?.email === user.email && i.identity_data?.email_verified === true,
  );
}

export function allowsPrivateStageAccount(
  userId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isPrivateStageAccount(userId, env);
}

export async function loadAccount(client: SupabaseClient, user: User): Promise<SupabaseAccount> {
  const [{ data: profile }, { data: ent }] = await Promise.all([
    client
      .from("profiles")
      .select("display_name, avatar_url, role")
      .eq("id", user.id)
      .maybeSingle(),
    client
      .from("entitlements")
      .select("plan, source, status, expires_at")
      .eq("user_id", user.id)
      .maybeSingle(),
  ]);
  // `app_metadata` is writable only through the service-role Admin API (never by
  // the user), so it is a trustworthy mirror of role/plan. It is consulted only
  // while the profile/entitlement rows are absent (e.g. schema not yet migrated).
  const meta = (user.app_metadata ?? {}) as Record<string, unknown>;
  const metaRole = profile ? undefined : meta.orba_role;
  const metaPlan = ent ? undefined : meta.orba_plan;
  const role: RoleId = isRoleId(profile?.role)
    ? profile.role
    : isRoleId(metaRole)
      ? metaRole
      : "user";
  const plan =
    isPlanId(ent?.plan) && ent?.status !== "canceled"
      ? ent.plan
      : isPlanId(metaPlan)
        ? metaPlan
        : "free";
  const source =
    ent?.source === "manual" || ent?.source === "billing"
      ? ent.source
      : metaPlan && plan !== "free"
        ? "manual"
        : "default";
  return {
    id: user.id,
    email: user.email ?? "",
    emailVerified: emailIsVerified(user),
    displayName:
      (profile?.display_name as string | null) ??
      (user.user_metadata?.full_name as string | undefined) ??
      (user.user_metadata?.name as string | undefined) ??
      null,
    avatarUrl:
      (profile?.avatar_url as string | null) ??
      (user.user_metadata?.avatar_url as string | undefined) ??
      null,
    role,
    entitlements: entitlementsForPlan(plan, { source, expiresAt: ent?.expires_at ?? null }),
    providers: (user.identities ?? []).map((i) => i.provider),
  };
}

/** Current account for the request, or null when there is no valid Supabase session. */
export async function currentAccount(jar: CookieJar): Promise<SupabaseAccount | null> {
  const client = supabaseServerClient(jar);
  if (!client) return null;
  const {
    data: { user },
    error,
  } = await client.auth.getUser();
  if (error || !user || !allowsPrivateStageAccount(user.id)) return null;
  return loadAccount(client, user);
}

/**
 * Session identity for the request guard. An account whose e-mail is not
 * verified yields no identity: the caller is treated as unauthenticated until
 * verification completes.
 */
export async function findSupabaseSession(jar: CookieJar): Promise<SessionIdentity | null> {
  const account = await currentAccount(jar);
  if (!account || !account.emailVerified) return null;
  return {
    tenantId: account.id,
    userId: account.id,
    source: "supabase",
    role: account.role,
    entitlements: account.entitlements,
    email: account.email,
    displayName: account.displayName ?? undefined,
  };
}

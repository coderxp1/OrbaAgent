import { isPrivateStageAccount, supabaseAuthEnabled } from "@/lib/supabase/env";
import { findSupabaseSession } from "@/lib/supabase/identity";
import { nextCookieJar } from "@/lib/supabase/server";
import {
  type AuthMode,
  type CallerIdentity,
  type CookieReader,
  type CredentialStore,
  type FeatureKey,
  type HeaderReader,
  type SessionIdentity,
  canAccessTenant,
  denyFeature,
  deploymentIdentityFromEnv,
  hasFeature,
  readAuthMode,
  readPresentedApiKey,
  readPresentedSession,
  resolveAuthMode,
  resolveCallerIdentity,
} from "@orbaagent/shared";
import { cookies } from "next/headers";
import { getCredentialStore } from "./credentials";
import { isTrustedOrigin, sessionCookieNames } from "./session-cookie";

/**
 * Request-scoped identity resolution and route authorization.
 *
 * Every protected route resolves the caller through {@link resolveRequestIdentity}
 * and then passes the result through {@link authorize}. The tenant a request
 * may act in is always the tenant that the caller's identity resolved to, so
 * a caller cannot reach another tenant's artifacts by guessing a path.
 */

/** Where a request's credentials are read from. */
export interface IdentitySources {
  headers: HeaderReader;
  cookies?: CookieReader | undefined;
  /**
   * Resolver for an identity-provider session (Supabase). Invoked only when
   * no Orba session or API key authenticated the request. Kept injectable so
   * the guard stays unit-testable without network access.
   */
  providerSession?: (() => Promise<SessionIdentity | null>) | undefined;
}

/** The resolved identity plus the policy that applies to the deployment. */
export interface ResolvedRequest {
  identity: CallerIdentity;
  mode: AuthMode;
}

/**
 * Resolve the caller's identity from a request's headers and cookies.
 *
 * Kept free of Next.js request context so it can be unit tested directly.
 */
export async function resolveIdentityFromSources(
  sources: IdentitySources,
  store: CredentialStore,
  env: Record<string, string | undefined> = process.env,
): Promise<ResolvedRequest> {
  const presentedApiKey = readPresentedApiKey(sources.headers);
  const apiKey = presentedApiKey ? await store.findApiKey(presentedApiKey) : null;

  // The session cookie may be presented under any of the accepted names
  // (the __Host- prefixed one in production, the plain one elsewhere).
  let session: SessionIdentity | null = null;
  for (const name of sessionCookieNames(env)) {
    const presented = readPresentedSession(sources.cookies, name);
    if (!presented) continue;
    session = await store.findSession(presented);
    if (session) break;
  }

  // Identity-provider session (Supabase). Consulted only when no Orba
  // credential authenticated the request, so the operator credential keeps
  // working during the transition.
  if (!session && !apiKey && sources.providerSession) {
    try {
      session = await sources.providerSession();
    } catch {
      session = null;
    }
  }

  const resolved = resolveCallerIdentity({
    session,
    apiKey,
    deployment: deploymentIdentityFromEnv(env),
  });
  const pilotUser = env.ORBA_PRIVATE_STAGE_USER_ID;
  // Private stage: only Supabase accounts admitted by the stage list
  // (the owner, plus any ORBA_STAGE_TEST_USER_IDS test identities) keep
  // their identity, and only in their own tenant (tenantId === userId).
  // Owner-only surfaces re-check the exact owner id themselves, so an
  // admitted test identity gains no administrator, MCP-key, platform or
  // private-workspace access here.
  const identity =
    pilotUser === undefined ||
    (resolved.source === "supabase" &&
      resolved.tenantId === resolved.userId &&
      isPrivateStageAccount(resolved.userId, env))
      ? resolved
      : resolveCallerIdentity({});

  return {
    identity,
    mode: resolveAuthMode({
      // Production never permits anonymous callers, including missing or malformed
      // configuration. Development retains the explicit local policy.
      mode:
        env.NODE_ENV === "production" || pilotUser !== undefined
          ? "required"
          : readAuthMode(env.ORBA_AUTH_MODE),
      hasCredentials: store.hasCredentials(),
    }),
  };
}

/**
 * Resolve the caller's identity for a Next.js route handler.
 */
export async function resolveRequestIdentity(
  request: Request,
  options: {
    store?: CredentialStore | undefined;
    env?: Record<string, string | undefined> | undefined;
  } = {},
): Promise<ResolvedRequest> {
  const env = options.env ?? process.env;
  const store = options.store ?? getCredentialStore(env);

  let cookieStore: CookieReader | undefined;
  try {
    cookieStore = await cookies();
  } catch {
    // Outside a request scope (for example a background invocation) there are
    // no cookies; the request then simply carries no session.
    cookieStore = undefined;
  }

  const providerSession = supabaseAuthEnabled(env)
    ? async () => findSupabaseSession(await nextCookieJar())
    : undefined;

  return resolveIdentityFromSources(
    { headers: request.headers, cookies: cookieStore, providerSession },
    store,
    env,
  );
}

/** 402-style rejection for a missing subscription entitlement. */
export function entitlementRequiredResponse(
  identity: CallerIdentity,
  feature: FeatureKey,
): Response {
  return Response.json(denyFeature(identity.entitlements, feature), { status: 403 });
}

/**
 * Check a feature entitlement on the server. Credential-only identities (API
 * key, deployment) carry no entitlement snapshot and keep the legacy
 * behaviour; account identities are checked against their plan.
 *
 * @returns `null` when allowed, otherwise the rejection.
 */
export function authorizeFeature(identity: CallerIdentity, feature: FeatureKey): Response | null {
  if (!identity.entitlements) return null;
  if (hasFeature(identity.entitlements, feature)) return null;
  return entitlementRequiredResponse(identity, feature);
}

/** Administrator check. */
export function authorizeAdministrator(identity: CallerIdentity): Response | null {
  if (identity.authenticated && identity.role === "administrator") return null;
  return forbiddenResponse();
}

/** 401 for a request that must be authenticated but carries no valid credential. */
export function unauthorizedResponse(): Response {
  return Response.json(
    { error: "Authentication required", code: "UNAUTHENTICATED" },
    { status: 401 },
  );
}

/** 403 for a request that is authenticated but not allowed to act here. */
export function forbiddenResponse(): Response {
  return Response.json({ error: "Forbidden", code: "FORBIDDEN" }, { status: 403 });
}

/**
 * Apply the deployment's authentication policy.
 *
 * When the caller was authenticated by a cookie-based session - the Orba
 * session cookie or the Supabase session cookies - a state-changing request
 * must also come from a trusted origin: the browser attaches those cookies
 * on its own, so the request is CSRF-able. A request authenticated by an
 * API key is not CSRF-able - the browser never attaches an Authorization
 * header on its own - so the origin check does not apply to it.
 *
 * @returns `null` when the request may proceed, otherwise the rejection.
 */
export function authorize(
  identity: CallerIdentity,
  mode: AuthMode,
  request?: Request,
  env: Record<string, string | undefined> = process.env,
): Response | null {
  if ((env.NODE_ENV === "production" || mode === "required") && !identity.authenticated) {
    return unauthorizedResponse();
  }
  if (
    request &&
    (identity.source === "session" || identity.source === "supabase") &&
    !isTrustedOrigin(request, env)
  ) {
    return forbiddenResponse();
  }
  return null;
}

/**
 * Check that a request may act inside the requested tenant.
 *
 * @returns `null` when access is allowed, otherwise the rejection.
 */
export function authorizeTenant(identity: CallerIdentity, tenantId: string): Response | null {
  if (!canAccessTenant(identity, tenantId)) {
    return forbiddenResponse();
  }
  return null;
}

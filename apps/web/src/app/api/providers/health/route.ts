import { authorizeAdministrator, resolveRequestIdentity } from "@/lib/auth/guard";
import { getProvidersAuthStatus } from "@orbaagent/model-gateway";

/**
 * Provider health probe (Register #17).
 *
 * Unauthenticated callers — the external liveness probe — receive exactly
 * `{ ok: true }`: proof the app is serving, with no provider configuration
 * content. The detailed provider status (which providers are configured,
 * counts and per-provider state) aids targeted attacks, so it is returned
 * only to an authenticated administrator. Failures return a generic body;
 * the internal error is logged server-side and never disclosed.
 */
export async function GET(request: Request) {
  const { identity } = await resolveRequestIdentity(request);
  if (authorizeAdministrator(identity) !== null) {
    return Response.json({ ok: true }, { status: 200 });
  }
  try {
    const status = await getProvidersAuthStatus();
    // Do not include any secrets; only booleans and counts
    return Response.json(status, { status: 200 });
  } catch (err: unknown) {
    console.error("providers health status failed", err);
    return Response.json(
      { error: "Provider status unavailable", code: "PROVIDERS_HEALTH_FAILED" },
      { status: 500 },
    );
  }
}

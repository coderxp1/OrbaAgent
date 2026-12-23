import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { getWebHubRuntime } from "@/lib/mcp-hub/runtime";

export const dynamic = "force-dynamic";

/**
 * Owner-only structural inspection of the configured Langdock
 * agents: names, models, capability flags, skills and integration
 * counts — never instruction text or credential material. Exists
 * so the agents entrusted with Orba traffic can be verified
 * against their actual configuration, not their labels.
 */
export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated) return Response.json({ error: "Authentication required" }, { status: 401 });
  const stageUser = process.env.ORBA_PRIVATE_STAGE_USER_ID;
  const principal = getWebHubRuntime().principal(identity.tenantId, identity.userId);
  const isStageOwner = stageUser !== undefined && identity.tenantId === stageUser && identity.userId === stageUser;
  if (!principal.administrator && !isStageOwner)
    return Response.json({ error: "Administrator access required" }, { status: 403 });
  const runtime = getWebHubRuntime();
  if (!runtime.langdockInspect)
    return Response.json({ error: "Langdock specialist configuration is not available" }, { status: 503 });
  try {
    return Response.json(await runtime.langdockInspect());
  } catch {
    return Response.json({ error: "Langdock inspection failed" }, { status: 502 });
  }
}

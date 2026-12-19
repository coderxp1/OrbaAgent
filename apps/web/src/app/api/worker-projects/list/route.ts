import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { listProjectDeliveries } from "@/lib/project-worker-artifacts";

/** Account-level list of the caller's published website projects.
 * Mirrors the delivery route's identity gates exactly; the list is
 * scoped to the authenticated tenant/user, never to a conversation
 * supplied by the client. */
async function list(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated) return new Response(null, {status: 401});
  const path = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  const tenant = identity.tenantId, owner = identity.userId;
  if (!path || !tenant || !owner || process.env.ORBA_PROJECT_WORKER_ENABLED !== "true" ||
      tenant !== process.env.ORBA_PROJECT_WORKER_TENANT || owner !== process.env.ORBA_PROJECT_WORKER_USER)
    return new Response(null, {status: 404});
  const projects = listProjectDeliveries(path, tenant, owner);
  return Response.json({projects}, {headers: {"Cache-Control": "private, no-store"}});
}

export {list as GET};

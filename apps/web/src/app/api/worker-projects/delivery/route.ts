import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { isTrustedOrigin } from "@/lib/auth/session-cookie";
import {previewBase} from "@/lib/project-preview";
import { projectDelivery, promoteProjectVersion } from "@/lib/project-worker-artifacts";
import { collectProjectSnapshot } from "@/lib/project-worker-snapshot";

async function delivery(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated) return new Response(null, {status: 401});
  const path = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  const tenant = identity.tenantId, owner = identity.userId;
  if (!path || !tenant || !owner || process.env.ORBA_PROJECT_WORKER_ENABLED !== "true" ||
      tenant !== process.env.ORBA_PROJECT_WORKER_TENANT || owner !== process.env.ORBA_PROJECT_WORKER_USER)
    return new Response(null, {status: 404});
  const conversation = new URL(request.url).searchParams.get("conversation");
  if (!conversation || conversation.length > 200) return new Response(null, {status: 400});
  const result = () => projectDelivery(path, tenant, owner, conversation);
  const current = result();
  if (!current) return new Response(null, {status: 404});
  if (request.method === "POST") {
    if (!isTrustedOrigin(request)) return new Response(null, {status: 403});
    if (current.publishable) {
      try {
        await collectProjectSnapshot(path, {tenant, owner, project: current.project}, current.publishable, request.signal);
      } catch {
        if (!result()?.versions.some(v => v.dispatch === current.publishable))
          return Response.json({error: "The workspace could not be verified for publication."}, {status: 409});
      }
    }
  }
  const final = result()!;
  const versions = await Promise.all(final.versions.map(async v => ({...v, preview: await previewBase(request, final.project, String(v.id))})));
  return Response.json({...final,versions}, {headers: {"Cache-Control": "private, no-store"}});
}

async function promote(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated) return new Response(null, {status: 401});
  if (!isTrustedOrigin(request)) return new Response(null, {status: 403});
  const path = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  const tenant = identity.tenantId, owner = identity.userId;
  if (!path || !tenant || !owner || process.env.ORBA_PROJECT_WORKER_ENABLED !== "true" ||
      tenant !== process.env.ORBA_PROJECT_WORKER_TENANT || owner !== process.env.ORBA_PROJECT_WORKER_USER)
    return new Response(null, {status: 404});
  const conversation = new URL(request.url).searchParams.get("conversation");
  if (!conversation || conversation.length > 200) return new Response(null, {status: 400});
  const body = (await request.json().catch(() => ({}))) as { artifactId?: unknown };
  if (typeof body.artifactId !== "string" || body.artifactId.length > 200)
    return Response.json({error: "artifactId is required"}, {status: 400});
  if (!promoteProjectVersion(path, tenant, owner, conversation, body.artifactId))
    return Response.json({error: "Only a version that passed review can be published."}, {status: 409});
  const final = projectDelivery(path, tenant, owner, conversation);
  if (!final) return new Response(null, {status: 404});
  const versions = await Promise.all(final.versions.map(async v => ({...v, preview: await previewBase(request, final.project, String(v.id))})));
  return Response.json({...final,versions}, {headers: {"Cache-Control": "private, no-store"}});
}

export {delivery as GET, delivery as POST, promote as PUT};

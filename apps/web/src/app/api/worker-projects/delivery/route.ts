import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { isTrustedOrigin } from "@/lib/auth/session-cookie";
import { reconcileBridgeProjectDelivery } from "@/lib/bridge-project-review";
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
  const initial = result();
  if (!initial) return new Response(null, {status: 404});
  // Cycle 114: checkpoint-vs-version reconciliation. Verified work
  // can strand in the guest worker with no version in the store
  // (a run whose publication was refused closed against an older
  // artifact); the store alone then reports a consistent reviewed
  // state and no surface ever looks at the worker again. The
  // panel's state fetch is the reconciliation surface: when the
  // store shows such stranded work and no chat run is in flight,
  // the standard review pipeline collects, reviews and promotes
  // it (or records the delivery failure) before we answer. In the
  // common case this is one indexed store query and no worker
  // round trip.
  await reconcileBridgeProjectDelivery({
    tenantId: tenant, userId: owner, conversationId: conversation,
  }).catch(() => undefined);
  const current = result() ?? initial;
  if (request.method === "POST") {
    if (!isTrustedOrigin(request)) return new Response(null, {status: 403});
    if (current.publishable) {
      try {
        await collectProjectSnapshot(path, {tenant, owner, project: current.project}, current.publishable, request.signal);
      } catch {
        // Publication on demand is an optimization, not a gate on
        // reading: when the worker refuses the snapshot (its replay
        // checkpoint names another dispatch — the divergence that
        // wedged the Form & Fold panel on 2026-12-09), the versions
        // already in the store remain the delivery state and must
        // stay loadable, so a project with any published version
        // falls through to its current state. Only a project with
        // nothing published has nothing to fall back to: there the
        // refusal is the honest answer.
        if (!result()?.versions.length)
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

import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { reconcileRecoverableJob, serializeMediaJob } from "@/lib/media-jobs/recovery";
import { getMediaJobStore } from "@/lib/media-jobs/store";

/**
 * GET /api/media/jobs?traceId=…  (also: requestId=…, jobId=…)
 *
 * Authenticated recovery endpoint for durable media jobs. The identity is
 * resolved exactly like the artifact routes (server-validated credential or
 * session, never client input) and jobs are looked up inside the caller's
 * tenant AND user scope only. A job that belongs to another tenant or another
 * user of the same tenant is indistinguishable from a missing one: 404.
 *
 * Reading a job may also finish its recovery: a `delivered`/`interrupted` job
 * whose raw worker artifact is on disk is verified, retained in Projects and
 * reported as completed. No provider submission ever happens here.
 */
const ID_PATTERN = /^[A-Za-z0-9_.:-]{4,160}$/;

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const unauthenticated = authorize(identity, mode, request);
  if (unauthenticated) return unauthenticated;
  if (!identity.authenticated) return new Response("Unauthorized", { status: 401 });

  const url = new URL(request.url);
  const pick = (key: string) => {
    const value = url.searchParams.get(key)?.trim();
    return value && ID_PATTERN.test(value) ? value : undefined;
  };
  const query = { traceId: pick("traceId"), requestId: pick("requestId"), jobId: pick("jobId") };
  if (!query.traceId && !query.requestId && !query.jobId)
    return Response.json({ error: "traceId, requestId or jobId required" }, { status: 400 });

  let store: ReturnType<typeof getMediaJobStore>;
  try {
    store = getMediaJobStore();
  } catch {
    return Response.json({ error: "Media job journal unavailable" }, { status: 503 });
  }
  if (!store) return Response.json({ error: "Media job journal disabled" }, { status: 404 });

  const scope = { tenantId: identity.tenantId, userId: identity.userId };
  const found = store.findForOwner(scope, query);
  if (found.length === 0) return Response.json({ error: "Not found" }, { status: 404 });

  const jobs = [];
  for (const job of found) jobs.push(await reconcileRecoverableJob(store, job, scope));

  return Response.json(
    { jobs: jobs.map(serializeMediaJob), serverTime: new Date().toISOString() },
    { headers: { "Cache-Control": "no-store" } },
  );
}

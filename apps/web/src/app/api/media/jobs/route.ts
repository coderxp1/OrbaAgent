import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { reconcileLangdockVideoJob } from "@/lib/media-jobs/langdock-video-status";
import { reconcileRecoverableJob, serializeMediaJob } from "@/lib/media-jobs/recovery";
import { getMediaJobStore } from "@/lib/media-jobs/store";
import { LANGDOCK_VIDEO_PROVIDER } from "@orbaagent/agent-runtime/durable-media-jobs";

/**
 * GET /api/media/jobs?traceId=…  (also: requestId=…, jobId=…, conversationId=…)
 *
 * Authenticated recovery endpoint for durable media jobs. The identity is
 * resolved exactly like the artifact routes (server-validated credential or
 * session, never client input) and jobs are looked up inside the caller's
 * tenant AND user scope only. A job that belongs to another tenant or another
 * user of the same tenant is indistinguishable from a missing one: 404.
 *
 * With `conversationId` (alone or as an extra filter) the endpoint returns
 * the caller's full media job history for that conversation — including
 * jobs completed long after the client recovery resume window — so Web and
 * Desktop clients render the same persistent video history.
 *
 * Reading a job may also finish its recovery: a `delivered`/`interrupted` job
 * whose raw worker artifact is on disk is verified, retained in Projects and
 * reported as completed. A Langdock/HeyGen job that is still `running` or
 * `interrupted` is instead reconciled through read-only provider status
 * reads (session first, then the video), which can complete it with the
 * verified provider MP4. No provider submission ever happens here.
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
  const query = {
    traceId: pick("traceId"),
    requestId: pick("requestId"),
    jobId: pick("jobId"),
    conversationId: pick("conversationId"),
  };
  if (!query.traceId && !query.requestId && !query.jobId && !query.conversationId)
    return Response.json(
      { error: "traceId, requestId, jobId or conversationId required" },
      { status: 400 },
    );

  let store: ReturnType<typeof getMediaJobStore>;
  try {
    store = getMediaJobStore();
  } catch {
    return Response.json({ error: "Media job journal unavailable" }, { status: 503 });
  }
  if (!store) return Response.json({ error: "Media job journal disabled" }, { status: 404 });

  const scope = { tenantId: identity.tenantId, userId: identity.userId };
  const byId = Boolean(query.traceId || query.requestId || query.jobId);
  let found = byId
    ? store.findForOwner(scope, query)
    : store.findForConversation(scope, query.conversationId!);
  if (byId && query.conversationId)
    found = found.filter((job) => job.conversationId === query.conversationId);
  if (found.length === 0) return Response.json({ error: "Not found" }, { status: 404 });

  const jobs = [];
  for (const job of found) {
    if (
      job.provider === LANGDOCK_VIDEO_PROVIDER &&
      (job.status === "running" || job.status === "interrupted")
    ) {
      try {
        jobs.push((await reconcileLangdockVideoJob(store, scope, job)) ?? job);
      } catch (error) {
        // A failed or ambiguous read-only status check never fails the poll
        // and never resubmits: the job stays open and a later poll reconciles
        // it (the store enforces the recovery lease and minimum poll interval).
        const code = (error as { code?: unknown } | null)?.code;
        console.warn(
          `[MEDIA JOBS] Langdock status check failed for ${job.jobId}` +
            `${typeof code === "string" ? ` (${code})` : ""}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        jobs.push(store.get(job.jobId) ?? job);
      }
    } else {
      jobs.push(await reconcileRecoverableJob(store, job, scope));
    }
  }

  return Response.json(
    { jobs: jobs.map(serializeMediaJob), serverTime: new Date().toISOString() },
    { headers: { "Cache-Control": "no-store" } },
  );
}

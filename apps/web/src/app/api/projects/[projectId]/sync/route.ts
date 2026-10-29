import { projectView } from "@/lib/projects/http";
import { withVideoMutate } from "@/lib/projects/video";
import { syncVideoProject } from "@orbaagent/agent-runtime/durable-video";
/** Owner-driven progress: reconcile, exact-identity recovery and bounded ingest. Never resubmits. */
export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  return withVideoMutate(request, async (store, scope, env) => {
    const { projectId } = await context.params;
    const sync = await syncVideoProject(store, scope, env, projectId);
    const records = (await store.load(scope, projectId)) ?? [];
    return Response.json(
      { ...projectView(records), jobs: sync.jobs },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  });
}

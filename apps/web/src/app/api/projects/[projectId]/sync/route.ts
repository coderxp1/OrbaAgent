import { projectView } from "@/lib/projects/http";
import { withProviderMutate } from "@/lib/projects/providers";
import { NARRATED_PREFIX, syncNarratedProject } from "@orbaagent/agent-runtime/durable-narrated";
import { syncVideoProject } from "@orbaagent/agent-runtime/durable-video";
import { syncDialogueProject } from "@orbaagent/agent-runtime/durable-voice";
/** Owner-driven progress for every provider the project has dispatched to: reconcile,
 * exact-identity recovery, bounded ingest / finalisation. Never resubmits. */
export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  return withProviderMutate(request, async (store, scope, envs) => {
    const { projectId } = await context.params;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(projectId))
      return Response.json({ error: "INVALID_REQUEST", code: "INVALID_REQUEST" }, { status: 400 });
    if (!(await store.load(scope, projectId)))
      return Response.json({ error: "NOT_FOUND", code: "NOT_FOUND" }, { status: 404 });
    if (projectId.startsWith(NARRATED_PREFIX)) {
      // Combined project: both provider legs plus the local compose step, in one owner call.
      const env = await envs.narrated();
      if (env instanceof Response) return env;
      const result = await syncNarratedProject(store, scope, env, projectId);
      const records = (await store.load(scope, projectId)) ?? [];
      return Response.json(
        { ...projectView(records), jobs: result.jobs, compose: result.compose },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    const tools = new Set(
      (await store.listDispatches(scope, projectId)).map((intent) => intent.binding.tool),
    );
    const jobs: unknown[] = [];
    if (tools.has("moneyprinterturbo")) {
      const env = await envs.video();
      if (env instanceof Response) return env;
      jobs.push(...(await syncVideoProject(store, scope, env, projectId)).jobs);
    }
    if (tools.has("orba-voice")) {
      const env = await envs.voice();
      if (env instanceof Response) return env;
      jobs.push(...(await syncDialogueProject(store, scope, env, projectId)).jobs);
    }
    const records = (await store.load(scope, projectId)) ?? [];
    return Response.json(
      { ...projectView(records), jobs },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  });
}

import { withProviderMutate } from "@/lib/projects/providers";
import { readJsonBody } from "@/lib/projects/video";
import { decideVideoApproval } from "@orbaagent/agent-runtime/durable-video";
import { decideDialogueApproval } from "@orbaagent/agent-runtime/durable-voice";
/** Owner decision on a pending approval. "approved" performs the single submission for the
 * provider named by the approval's binding (video render or voice synthesis). */
export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string; approvalId: string }> },
) {
  return withProviderMutate(request, async (store, scope, envs) => {
    const { projectId, approvalId } = await context.params;
    const body = (await readJsonBody(request)) as { decision?: unknown; expectedVersion?: unknown };
    if (
      (body.decision !== "approved" && body.decision !== "rejected") ||
      typeof body.expectedVersion !== "number"
    )
      return Response.json({ error: "Invalid decision" }, { status: 400 });
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(projectId))
      return Response.json({ error: "INVALID_REQUEST", code: "INVALID_REQUEST" }, { status: 400 });
    const records = await store.load(scope, projectId);
    const approval = records?.find((r) => r.kind === "approval" && r.id === approvalId);
    if (!records || approval?.kind !== "approval")
      return Response.json({ error: "NOT_FOUND", code: "NOT_FOUND" }, { status: 404 });
    const headers = { "Cache-Control": "no-store" };
    if (approval.binding.tool === "orba-voice") {
      const env = await envs.voice();
      if (env instanceof Response) return env;
      const outcome = await decideDialogueApproval(
        store,
        scope,
        env,
        projectId,
        approvalId,
        body.expectedVersion,
        body.decision,
      );
      return Response.json(outcome, { headers });
    }
    const env = await envs.video();
    if (env instanceof Response) return env;
    const outcome = await decideVideoApproval(
      store,
      scope,
      env,
      projectId,
      approvalId,
      body.expectedVersion,
      body.decision,
    );
    return Response.json(outcome, { headers });
  });
}

import { readJsonBody, withVideoMutate } from "@/lib/projects/video";
import { decideVideoApproval } from "@orbaagent/agent-runtime/durable-video";
/** Owner decision on a pending video approval. "approved" performs the single submission. */
export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string; approvalId: string }> },
) {
  return withVideoMutate(request, async (store, scope, env) => {
    const { projectId, approvalId } = await context.params;
    const body = (await readJsonBody(request)) as { decision?: unknown; expectedVersion?: unknown };
    if (
      (body.decision !== "approved" && body.decision !== "rejected") ||
      typeof body.expectedVersion !== "number"
    )
      return Response.json({ error: "Invalid decision" }, { status: 400 });
    const outcome = await decideVideoApproval(
      store,
      scope,
      env,
      projectId,
      approvalId,
      body.expectedVersion,
      body.decision,
    );
    return Response.json(outcome, { headers: { "Cache-Control": "no-store" } });
  });
}

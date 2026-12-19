import { readJsonBody, withVideoMutate } from "@/lib/projects/video";
import { createVideoRequest } from "@orbaagent/agent-runtime/durable-video";
/** Create a durable video request. Nothing is sent to the provider until the owner approves. */
export async function POST(request: Request) {
  return withVideoMutate(request, async (store, scope, env) => {
    const body = await readJsonBody(request);
    const created = await createVideoRequest(store, scope, env, body);
    return Response.json(created, { status: 201, headers: { "Cache-Control": "no-store" } });
  });
}

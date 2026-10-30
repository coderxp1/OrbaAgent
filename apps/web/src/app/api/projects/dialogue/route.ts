import { withVoiceMutate } from "@/lib/projects/providers";
import { readJsonBody } from "@/lib/projects/video";
import { createDialogueRequest } from "@orbaagent/agent-runtime/durable-voice";
/** Create a durable dialogue request. Nothing is sent to Orba Voice until the owner approves. */
export async function POST(request: Request) {
  return withVoiceMutate(request, async (store, scope, env) => {
    const body = await readJsonBody(request, 32768);
    const created = await createDialogueRequest(store, scope, env, body);
    return Response.json(created, { status: 201, headers: { "Cache-Control": "no-store" } });
  });
}

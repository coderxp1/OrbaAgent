import { withNarratedMutate } from "@/lib/projects/providers";
import { readJsonBody } from "@/lib/projects/video";
import { createNarratedRequest } from "@orbaagent/agent-runtime/durable-narrated";
/** Create a durable narrated-video request: one dialogue approval (Orba Voice), one footage
 * approval (MoneyPrinterTurbo) and a local compose step that only runs once both inputs are
 * verified. Nothing is sent to any provider here. */
export async function POST(request: Request) {
  return withNarratedMutate(request, async (store, scope, env) => {
    const body = await readJsonBody(request, 32768);
    const created = await createNarratedRequest(store, scope, env, body);
    return Response.json(created, { status: 201, headers: { "Cache-Control": "no-store" } });
  });
}

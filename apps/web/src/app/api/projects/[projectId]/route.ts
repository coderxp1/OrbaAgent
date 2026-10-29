import { projectView, withProjectRead } from "@/lib/projects/http";
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }) {
  return withProjectRead(request, async (store, scope) => {
    const { projectId } = await context.params;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(projectId))
      return Response.json({ error: "Project not found" }, { status: 404 });
    const records = await store.load(scope, projectId);
    if (!records)
      return Response.json(
        { error: "Project not found" },
        { status: 404, headers: { "Cache-Control": "no-store" } },
      );
    const jobs = (await store.listDispatches(scope, projectId)).map((d) => ({
      intentId: d.id,
      status: d.status,
      providerJobId: d.providerJobId,
      executionId: d.executionId,
      tool: d.binding.tool,
    }));
    return Response.json(
      { ...projectView(records), jobs },
      {
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  });
}

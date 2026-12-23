import { projectView, withProjectRead } from "@/lib/projects/http";
export async function GET(request: Request) {
  const url = new URL(request.url);
  const limit = Number(url.searchParams.get("limit") ?? 20);
  const offset = Number(url.searchParams.get("offset") ?? 0);
  return withProjectRead(request, async (store, scope) => {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > 10000
    )
      return Response.json({ error: "Invalid pagination" }, { status: 400 });
    const projects = await store.listProjects(scope, limit, offset);
    return Response.json(
      { projects: projects.map((project) => projectView([project]).project), limit, offset },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  });
}

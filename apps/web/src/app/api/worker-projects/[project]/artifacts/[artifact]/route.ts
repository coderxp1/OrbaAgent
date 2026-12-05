import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { readProjectArchive } from "@/lib/project-worker-artifacts";

export async function GET(request: Request, context: {
  params: Promise<{ project: string; artifact: string }>;
}) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated) return new Response(null, { status: 401 });
  const path = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  const { project, artifact } = await context.params;
  if (!path || process.env.ORBA_PROJECT_WORKER_ENABLED !== "true" ||
      identity.userId !== process.env.ORBA_PROJECT_WORKER_USER ||
      identity.tenantId !== process.env.ORBA_PROJECT_WORKER_TENANT ||
      ![project, artifact].every((id) => /^[a-f0-9-]{36}$/.test(id)))
    return new Response(null, { status: 404 });
  try {
    const bytes = readProjectArchive(path, { project, tenant: identity.tenantId, owner: identity.userId }, artifact);
    if (!bytes) return new Response(null, { status: 404 });
    return new Response(Uint8Array.from(bytes), { headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": 'attachment; filename="orba-project.zip"',
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    } });
  } catch {
    return new Response(null, { status: 503 });
  }
}

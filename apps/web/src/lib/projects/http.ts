import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import type { DurableRecord, PrincipalScope } from "@orbaagent/shared/durable-contracts";

export async function withProjectRead(
  request: Request,
  read: (store: SqliteProjectStore, scope: PrincipalScope) => Promise<Response>,
): Promise<Response> {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated)
    return Response.json({ error: "Authentication required" }, { status: 401 });
  return readProjectsForScope({ tenantId: identity.tenantId, userId: identity.userId }, read);
}

export async function readProjectsForScope(
  scope: PrincipalScope,
  read: (store: SqliteProjectStore, scope: PrincipalScope) => Promise<Response>,
): Promise<Response> {
  if (process.env.ORBA_PROJECT_PERSISTENCE_ENABLED !== "true" || !process.env.ORBA_PROJECT_DB_FILE)
    return Response.json(
      { error: "Durable Projects are not enabled", code: "PROJECTS_UNAVAILABLE" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  let store: SqliteProjectStore | undefined;
  try {
    store = SqliteProjectStore.openExisting(process.env.ORBA_PROJECT_DB_FILE, {
      scope,
      authorize: (r) => r.operation === "read",
    });
    return await read(store, scope);
  } catch {
    return Response.json(
      { error: "Project data is unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  } finally {
    store?.close();
  }
}
export function projectView(records: readonly DurableRecord[]) {
  const project = records.find((r) => r.kind === "project");
  return {
    project:
      project?.kind === "project"
        ? {
            id: project.id,
            title: project.title,
            status: project.status,
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
            version: project.version,
          }
        : null,
    tasks: records
      .filter((r) => r.kind === "task")
      .map((r) => ({
        id: r.id,
        status: r.status,
        specVersion: r.specVersion,
        criteria: r.criteria.map((c) => ({
          id: c.id,
          description: c.description,
          required: c.required,
          kind: c.kind,
        })),
        evidenceCount: r.evidence.length,
      })),
    executions: records
      .filter((r) => r.kind === "execution")
      .map((r) => ({
        id: r.id,
        taskId: r.taskId,
        status: r.status,
        operation: r.operation,
        attempt: r.attempt,
        startedAt: r.startedAt,
        endedAt: r.endedAt,
        errorCode: r.errorCode,
        version: r.version,
      })),
    artifacts: records
      .filter((r) => r.kind === "artifact")
      .map((r) => ({
        id: r.id,
        taskId: r.taskId,
        status: r.status,
        mediaType: r.mediaType,
        bytes: r.bytes,
        sha256: r.sha256,
        url:
          r.status === "verified" && r.locator
            ? `/api/artifacts/${encodeURIComponent(r.locator.workspace)}/${encodeURIComponent(r.locator.bundle)}/${r.locator.relativePath.split("/").map(encodeURIComponent).join("/")}`
            : null,
      })),
    approvals: records
      .filter((r) => r.kind === "approval")
      .map((r) => ({
        id: r.id,
        status: r.status,
        version: r.version,
        tool: r.binding.tool,
        action: r.binding.action,
        expiresAt: r.expiresAt,
        decidedAt: r.decidedAt,
      })),
  };
}

import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { duplicateVisualImageCreator } from "@/lib/langdock-duplication";

export const dynamic = "force-dynamic";

/**
 * Owner-only duplication of the Visual Image Creator (paul,
 * 2026-12-09): the agent behind Orba Image is not editable from
 * paul's Langdock account, so a faithful copy is created through
 * the Agents API — original untouched, configuration compared
 * field by field, paul granted editor access on the copy. The
 * response carries the comparison and the copy's id; it never
 * carries instruction text or credential material. Idempotent:
 * an existing copy is reported, never duplicated twice.
 */
export async function POST(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated) return Response.json({ error: "Authentication required" }, { status: 401 });
  const stageUser = process.env.ORBA_PRIVATE_STAGE_USER_ID;
  const isStageOwner = stageUser !== undefined && identity.tenantId === stageUser && identity.userId === stageUser;
  if (!isStageOwner)
    return Response.json({ error: "Stage owner access required" }, { status: 403 });
  try {
    return Response.json(await duplicateVisualImageCreator());
  } catch (error) {
    return Response.json(
      { error: "Duplication failed", detail: error instanceof Error ? error.message.slice(0, 600) : "unknown" },
      { status: 502 },
    );
  }
}

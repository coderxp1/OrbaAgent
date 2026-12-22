import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { isTrustedOrigin } from "@/lib/auth/session-cookie";
import { InvalidSkill, listCapabilityGaps, skillsDatabasePath } from "@/lib/personal-skills";
import { decideSkillDraft, getSkillDraftCard, listSkillDraftCards } from "@/lib/skill-creation";
import { resumeTaskAfterSkillRegistration } from "@/lib/skill-loop";
import { workerValidationPorts } from "@/lib/skill-validation";

/**
 * The skill registration card's route (SKILLS-ENGINE-DESIGN §5
 * step 3), following the permission card's shape: a scoped GET
 * the card polls for the drafts awaiting decision, and a POST
 * that records the user's decision. Registration happens only
 * here, only on an explicit approval — an authoring run can
 * assemble a draft but has no route to registering it.
 */

function reply(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function drafts(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated || !identity.userId || !identity.tenantId)
    return reply({ error: "Sign in to review skill registrations." }, 401);
  const file = skillsDatabasePath();
  if (
    !file ||
    process.env.ORBA_PROJECT_WORKER_ENABLED !== "true" ||
    identity.userId !== process.env.ORBA_PROJECT_WORKER_USER ||
    identity.tenantId !== process.env.ORBA_PROJECT_WORKER_TENANT
  )
    return reply({ error: "Skill registration review is available in the owner pilot." }, 404);
  if (request.method !== "GET" && !isTrustedOrigin(request))
    return reply({ error: "Untrusted request origin." }, 403);

  const scope = { tenant: identity.tenantId, user: identity.userId };
  try {
    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      if (params.has("gaps")) return reply({ gaps: listCapabilityGaps(file, scope) });
      const id = params.get("id");
      if (id) {
        const card = getSkillDraftCard(file, scope, id);
        return card ? reply({ draft: card }) : reply({ error: "Skill draft not found." }, 404);
      }
      const conversationId = params.get("c") ?? undefined;
      return reply({ drafts: listSkillDraftCards(file, scope, { conversationId }) });
    }
    if (request.method === "POST") {
      const input: unknown = await request.json().catch(() => null);
      if (!input || typeof input !== "object" || Array.isArray(input))
        return reply({ error: "Send a JSON registration decision." }, 400);
      const { draftId, decision } = input as Record<string, unknown>;
      if (
        typeof draftId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(draftId) ||
        (decision !== "approve" && decision !== "reject")
      )
        return reply({ error: "Select a draft and a decision." }, 400);
      const outcome = decideSkillDraft(file, scope, draftId, decision);
      if (!outcome) return reply({ error: "Skill draft not found." }, 404);
      if ("rejected" in outcome) return reply({ ok: true, rejected: true });
      // Skills loop step 6: an approval settles the interrupted
      // task's resumption exactly once — for an executable skill
      // that means real sandbox validation and enablement through
      // the unchanged gate; the recorded outcome (with or without
      // the skill) is reported to the caller, never hidden, and a
      // repeated decision replays the record instead of
      // re-validating. The ports are the production worker ports;
      // when the worker executor is not configured, the
      // capabilities fetch fails inside validation and is
      // recorded as such, so the task resumes without the skill
      // and the skill stays disabled.
      const ports = workerValidationPorts(process.env, identity.tenantId, request.signal) ?? {
        fetchCapabilities: async (): Promise<never> => {
          throw new Error("Skill validation worker is not configured.");
        },
        execute: async (): Promise<never> => {
          throw new Error("Skill validation worker is not configured.");
        },
      };
      const resumption = await resumeTaskAfterSkillRegistration(file, scope, draftId, ports);
      return reply(
        {
          ok: true,
          skillId: outcome.skillId,
          version: outcome.version,
          resumption: resumption
            ? { status: resumption.status, note: resumption.note, replayed: resumption.replayed }
            : null,
        },
        201,
      );
    }
    return reply({ error: "Unsupported method." }, 405);
  } catch (error) {
    if (error instanceof InvalidSkill) return reply({ error: error.message }, 422);
    return reply({ error: "The skills registry is temporarily unavailable." }, 503);
  }
}

export { drafts as GET, drafts as POST };

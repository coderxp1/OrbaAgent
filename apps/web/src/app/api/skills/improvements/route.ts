import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { isTrustedOrigin } from "@/lib/auth/session-cookie";
import { InvalidSkill, skillsDatabasePath } from "@/lib/personal-skills";
import {
  decideSkillImprovement,
  getSkillImprovementCard,
  listSkillImprovementCards,
} from "@/lib/skill-loop";

/**
 * The skill improvement card's decision surface (SKILLS-ENGINE
 * §5 step 8), the sibling of the registration card's route
 * (api/skills/drafts): a scoped GET the card polls for one
 * skill's pending improvement drafts, and a POST that records
 * the user's decision. An improvement reaches the registry
 * only here, only on an explicit approval — generation is a
 * draft in a separate table, and approval applies it as a new
 * version through the ordinary lifecycle, still behind the
 * validation gate for executable content. Same identity,
 * trusted-origin and owner-pilot gates as the drafts route.
 */

function reply(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function improvements(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated || !identity.userId || !identity.tenantId)
    return reply({ error: "Sign in to review skill improvements." }, 401);
  const file = skillsDatabasePath();
  if (
    !file ||
    process.env.ORBA_PROJECT_WORKER_ENABLED !== "true" ||
    identity.userId !== process.env.ORBA_PROJECT_WORKER_USER ||
    identity.tenantId !== process.env.ORBA_PROJECT_WORKER_TENANT
  )
    return reply({ error: "Skill improvement review is available in the owner pilot." }, 404);
  if (request.method !== "GET" && !isTrustedOrigin(request))
    return reply({ error: "Untrusted request origin." }, 403);

  const scope = { tenant: identity.tenantId, user: identity.userId };
  try {
    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      const id = params.get("id");
      if (id) {
        const card = getSkillImprovementCard(file, scope, id);
        return card
          ? reply({ draft: card })
          : reply({ error: "Skill improvement not found." }, 404);
      }
      const skillId = params.get("skill");
      if (!skillId)
        return reply(
          { error: "Pass ?skill=<skill id> to list a skill's improvements, or ?id=<draft id>." },
          400,
        );
      const drafts = listSkillImprovementCards(file, scope, skillId);
      return drafts ? reply({ drafts }) : reply({ error: "Skill not found." }, 404);
    }
    if (request.method === "POST") {
      const input: unknown = await request.json().catch(() => null);
      if (!input || typeof input !== "object" || Array.isArray(input))
        return reply({ error: "Send a JSON improvement decision." }, 400);
      const { draftId, decision } = input as Record<string, unknown>;
      if (
        typeof draftId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(draftId) ||
        (decision !== "approve" && decision !== "reject")
      )
        return reply({ error: "Select an improvement and a decision." }, 400);
      const outcome = decideSkillImprovement(file, scope, draftId, decision);
      if (!outcome) return reply({ error: "Skill improvement not found." }, 404);
      return "rejected" in outcome
        ? reply({ ok: true, rejected: true })
        : reply({ ok: true, skillId: outcome.skillId, version: outcome.version }, 201);
    }
    return reply({ error: "Unsupported method." }, 405);
  } catch (error) {
    if (error instanceof InvalidSkill) return reply({ error: error.message }, 422);
    return reply({ error: "The skills registry is temporarily unavailable." }, 503);
  }
}

export { improvements as GET, improvements as POST };

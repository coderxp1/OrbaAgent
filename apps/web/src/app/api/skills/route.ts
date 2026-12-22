import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { isTrustedOrigin } from "@/lib/auth/session-cookie";
import {
  InvalidSkill,
  convertSkill,
  deleteSkill,
  installSkill,
  listSkillVersions,
  listSkills,
  parseSkill,
  readSkill,
  readSkillVersion,
  rollbackSkill,
  setSkillEnabled,
  skillByteLimit,
  skillsDatabasePath,
  updateSkill,
} from "@/lib/personal-skills";
import { systemSkills } from "@/lib/system-skills";

function reply(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function body(request: Request) {
  if (!request.headers.get("content-type")?.startsWith("application/json") || !request.body)
    throw new InvalidSkill("Send a JSON skill request.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > skillByteLimit * 6 + 4096) {
        await reader.cancel();
        throw new InvalidSkill("The skill request is too large.");
      }
      chunks.push(part.value);
    }
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof InvalidSkill) throw error;
    throw new InvalidSkill("Invalid skill request.");
  } finally {
    reader.releaseLock();
  }
}

async function skills(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (!identity.authenticated || !identity.userId || !identity.tenantId)
    return reply({ error: "Sign in to manage your skills." }, 401);
  const file = skillsDatabasePath();
  if (
    !file ||
    process.env.ORBA_PROJECT_WORKER_ENABLED !== "true" ||
    identity.userId !== process.env.ORBA_PROJECT_WORKER_USER ||
    identity.tenantId !== process.env.ORBA_PROJECT_WORKER_TENANT
  )
    return reply({ error: "Skills management is available in the owner pilot." }, 404);
  if (request.method !== "GET" && !isTrustedOrigin(request))
    return reply({ error: "Untrusted request origin." }, 403);

  const scope = { tenant: identity.tenantId, user: identity.userId };
  try {
    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      const id = params.get("id");
      if (id && (params.has("versions") || params.has("version"))) {
        const versions = listSkillVersions(file, scope, id);
        if (versions) {
          if (!params.has("version")) return reply({ versions });
          const wanted = Number(params.get("version"));
          const version =
            Number.isInteger(wanted) && wanted > 0
              ? readSkillVersion(file, scope, id, wanted)
              : undefined;
          return version
            ? reply({ skill: version })
            : reply({ error: "Skill version not found." }, 404);
        }
        const system = systemSkills.find((candidate) => candidate.id === id);
        if (system) {
          const entry = {
            version: system.version,
            description: system.description,
            source: system.source,
            sha256: system.sha256,
            origin: "install",
            basedOn: null,
            recorded: null,
            ownership: system.ownership,
          };
          if (!params.has("version")) return reply({ versions: [entry] });
          return Number(params.get("version")) === system.version
            ? reply({ skill: { ...system, ...entry } })
            : reply({ error: "Skill version not found." }, 404);
        }
        return reply({ error: "Skill not found." }, 404);
      }
      if (id) {
        const skill =
          systemSkills.find((candidate) => candidate.id === id) ?? readSkill(file, scope, id);
        return skill ? reply({ skill }) : reply({ error: "Skill not found." }, 404);
      }
      return reply({ skills: [...listSkills(file, scope), ...systemSkills] });
    }
    const input = await body(request);
    if (request.method === "PATCH") {
      if (typeof input.id !== "string" || !/^[a-f0-9-]{36}$/.test(input.id))
        return reply({ error: "Select a skill." }, 400);
      if (typeof input.enabled === "boolean")
        return setSkillEnabled(file, scope, input.id, input.enabled)
          ? reply({ ok: true })
          : reply({ error: "Skill not found." }, 404);
      if (Number.isInteger(input.rollbackTo) && (input.rollbackTo as number) > 0) {
        const version = rollbackSkill(file, scope, input.id, input.rollbackTo as number);
        return version !== undefined
          ? reply({ ok: true, version })
          : reply({ error: "Skill version not found." }, 404);
      }
      return reply({ error: "Select a skill and its enabled state." }, 400);
    }
    if (request.method === "DELETE") {
      if (typeof input.id !== "string" || !/^[a-f0-9-]{36}$/.test(input.id))
        return reply({ error: "Select a skill." }, 400);
      return deleteSkill(file, scope, input.id)
        ? reply({ ok: true })
        : reply({ error: "Skill not found." }, 404);
    }
    if (request.method === "PUT") {
      if (
        typeof input.id !== "string" ||
        !/^[a-f0-9-]{36}$/.test(input.id) ||
        typeof input.markdown !== "string" ||
        (input.source !== "upload" && input.source !== "editor")
      )
        return reply({ error: "Provide a skill and its Markdown." }, 400);
      const skill =
        typeof input.name === "string" && typeof input.description === "string"
          ? convertSkill(input.name, input.description, input.markdown)
          : parseSkill(input.markdown);
      const version = updateSkill(file, scope, input.id, skill, input.source);
      return version !== undefined
        ? reply({ id: input.id, version })
        : reply({ error: "Skill not found." }, 404);
    }
    if (
      typeof input.markdown !== "string" ||
      (input.source !== "upload" && input.source !== "editor")
    )
      return reply({ error: "Provide skill Markdown." }, 400);
    const skill =
      typeof input.name === "string" && typeof input.description === "string"
        ? convertSkill(input.name, input.description, input.markdown)
        : parseSkill(input.markdown);
    const id = installSkill(file, scope, skill, input.source);
    return id
      ? reply({ id }, 201)
      : reply({ error: "A personal skill with this name is already installed." }, 409);
  } catch (error) {
    if (error instanceof InvalidSkill) return reply({ error: error.message }, 422);
    return reply({ error: "The skills registry is temporarily unavailable." }, 503);
  }
}

export { skills as GET, skills as POST, skills as PATCH, skills as PUT, skills as DELETE };

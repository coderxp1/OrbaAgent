import { createHash } from "node:crypto";
import type { CallerIdentity, ChatMessage } from "@orbaagent/shared";
import { enabledSkillMetadata, readSkill, skillsDatabasePath } from "./personal-skills";
import { selectRegisteredSkills } from "./registered-skill-selection";
import { systemSkills } from "./system-skills";

export function loadChatSkills(identity: CallerIdentity, messages: readonly ChatMessage[]) {
  const file = skillsDatabasePath();
  if (!file || !identity.authenticated || process.env.ORBA_PROJECT_WORKER_ENABLED !== "true" ||
      identity.userId !== process.env.ORBA_PROJECT_WORKER_USER ||
      identity.tenantId !== process.env.ORBA_PROJECT_WORKER_TENANT) return [];
  const scope = {tenant:identity.tenantId,user:identity.userId};
  const latest = [...messages].reverse().find(({role}) => role==="user")?.content;
  const text = typeof latest === "string" ? latest : latest?.map(part => part.type==="text" ? part.text : "").join(" ") ?? "";
  return selectRegisteredSkills(text,[...enabledSkillMetadata(file,scope), ...systemSkills]).flatMap(metadata => {
    const row = metadata.ownership==="personal" ? readSkill(file,scope,metadata.id) : systemSkills.find(skill => skill.id===metadata.id);
    if (!row?.enabled || row.version!==metadata.version || typeof row.markdown!=="string" || typeof row.sha256!=="string" ||
        createHash("sha256").update(row.markdown).digest("hex")!==row.sha256) return [];
    return [{ ...metadata, sha256:row.sha256, instructions:row.markdown.slice(0,4200) }];
  });
}

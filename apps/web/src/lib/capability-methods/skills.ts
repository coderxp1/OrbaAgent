import {
  enabledSkillMetadata,
  getCapabilityGap,
  getSkillEnablement,
  listSkills,
  parseSkill,
  readSkill,
  readSkillGapId,
  skillsDatabasePath,
} from "../personal-skills";
import type { MethodCandidate, MethodSource, RouteRequest } from "./method-source";

/**
 * Rung 6 — validated personal skills (SKILLS-ENGINE-DESIGN §5,
 * CORE-ENGINE-DESIGN §1.3): the reuse rung. Enabled skills in the
 * caller's own registry are candidate methods for the capability
 * they serve; everything below this rung having failed is what
 * opens a creation gap instead (the router's `unavailable`
 * outcome, bound to the creation pipeline in skill-creation.ts).
 *
 * Enumeration is live registry state only — never model text and
 * never a static list. A skill is a candidate only when the intent
 * names what it serves: the skill's own name, a `skill:<name>`
 * tool reference, or the capability recorded on the gap the skill
 * was created to fill. The candidate's declared scope can only
 * narrow: an executable skill that declares `requires` is offered
 * for a concrete tool intent only when that tool is among its
 * declarations, and its bridge tool (the first declared
 * requirement, `project_run_command` by default — the dispatch
 * every executable invocation compiles to, design §1.2) is the
 * candidate's tool, so the router's standing-deny and task-grant
 * filters apply to it exactly as to any other method. A disabled
 * skill still enumerates, as `unavailable` with the enablement
 * reason, so the journal records that the rung was considered;
 * the router's filters and ranking do the rest. Nothing here
 * authorizes: enablement is the §3.2 validation gate's state,
 * read live, and execution-time gates stay where they are.
 */
export class PersonalSkillsMethodSource implements MethodSource {
  readonly rung = 6 as const;

  constructor(private readonly file?: string) {}

  async enumerate(req: RouteRequest): Promise<MethodCandidate[]> {
    const file = this.file ?? skillsDatabasePath();
    if (!file) return [];
    const scope = { tenant: req.identity.tenantId, user: req.identity.userId };
    const wanted = new Set(
      [req.intent.capability, req.intent.tool]
        .filter((value): value is string => Boolean(value))
        .flatMap((value) => [value, value.replace(/^skill:/, "")]),
    );
    if (!wanted.size) return [];
    const candidates: MethodCandidate[] = [];
    for (const meta of enabledSkillMetadata(file, scope)) {
      const skill = readSkill(file, scope, meta.id) as
        | { version: number; sha256: string; markdown: string }
        | undefined;
      if (!skill) continue;
      const manifest = parseSkill(skill.markdown).manifest;
      // The capability this skill was created to fill, when it is
      // an agent-authored skill: its gap record is part of what
      // the skill serves, alongside its name. The gap is the
      // skill's creation lineage (readSkillGapId): later versions
      // do not restamp it, so resolving it from the current
      // version's provenance row alone would unbind the skill
      // from its capability at the first improvement or rollback.
      let gapCapability: string | undefined;
      const gapId = readSkillGapId(file, scope, meta.id);
      if (gapId) {
        gapCapability = getCapabilityGap(file, scope, gapId)?.capability;
      }
      if (!wanted.has(meta.name) && !(gapCapability && wanted.has(gapCapability))) continue;
      // Declared scope narrows, never widens (§1.4 of the skills
      // design): a concrete tool intent outside an executable
      // skill's declared requirements is not this skill's method.
      if (
        manifest.executables.length &&
        manifest.requires.length &&
        req.intent.tool &&
        !manifest.requires.some((requirement) => requirement.tool === req.intent.tool)
      ) {
        continue;
      }
      candidates.push({
        rung: 6,
        provider: "skill",
        methodId: `skill:${meta.name}`,
        label: `Skill: ${meta.name} (v${skill.version})`,
        status: "available",
        tool: manifest.executables.length
          ? (manifest.requires[0]?.tool ?? "project_run_command")
          : undefined,
        toolDigest: skill.sha256,
      });
    }
    // Disabled skills are considered, not offered: they enumerate
    // as unavailable with the recorded reason (validation pending,
    // disabled, missing dependencies) so a route that ends here
    // journals why the rung could not serve. They match on the
    // same terms as enabled skills — the name, or the capability
    // the skill was created to fill: matching the name only would
    // make a registered-but-disabled skill invisible to exactly
    // the capability-shaped routes its gap lineage describes.
    for (const row of listSkills(file, scope) as Array<{
      id: string;
      name: string;
      version: number;
      sha256: string;
      enabled: number;
    }>) {
      if (row.enabled) continue;
      if (candidates.some((candidate) => candidate.methodId === `skill:${row.name}`)) continue;
      let gapCapability: string | undefined;
      const gapId = readSkillGapId(file, scope, row.id);
      if (gapId) {
        gapCapability = getCapabilityGap(file, scope, gapId)?.capability;
      }
      if (!wanted.has(row.name) && !(gapCapability && wanted.has(gapCapability))) continue;
      const enablement = getSkillEnablement(file, scope, row.id);
      candidates.push({
        rung: 6,
        provider: "skill",
        methodId: `skill:${row.name}`,
        label: `Skill: ${row.name} (v${row.version})`,
        status: "unavailable",
        statusReason: enablement?.reasons[0] ?? "the skill is registered but not enabled",
        toolDigest: row.sha256,
      });
    }
    return candidates;
  }
}

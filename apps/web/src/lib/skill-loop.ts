import {
  InvalidSkill,
  type SkillFileInput,
  type SkillImprovementDraftRecord,
  type SkillTaskResumptionRecord,
  applySkillImprovementDraft,
  createSkillImprovementDraft,
  getCapabilityGap,
  getSkillDraft,
  getSkillImprovementDraft,
  getSkillTaskResumption,
  listSkillImprovementDrafts,
  parseSkill,
  readSkill,
  recordSkillTaskResumption,
  rejectSkillImprovementDraft,
  setSkillEnabled,
} from "./personal-skills";
import type { WorkerCapabilities } from "./project-worker-capabilities";
import { type SkillValidationOutcome, validateSkillVersion } from "./skill-validation";
import type { SkillSandboxExecutor } from "./skill-validation";

/**
 * The remaining loop machinery (SKILLS-ENGINE-DESIGN §5 steps 6–8),
 * on top of the slice-3 creation pipeline:
 *
 *  6. Task resumption. A run interrupted by the registration card
 *     resumes after the decision: the gap record carries the
 *     resumption context (conversation, run, task reference), and
 *     `resumeTaskAfterSkillRegistration` settles the newly
 *     registered skill's enablement — running the §3 validation
 *     for an executable skill — and reports whether the SAME task
 *     resumes with the skill available or without it. A validation
 *     failure is stated in the resumption note, the skill stays
 *     disabled, and the resumption is recorded once: a repeated
 *     call returns the recorded outcome and never silently
 *     re-runs validation.
 *  7. Reuse is the router's rung 6 (capability-methods/skills.ts)
 *     plus the registry: a later conversation selects the skill
 *     through routeOperation with no re-registration, and the
 *     selection is journaled in router_decisions while the load
 *     and its measured outcome land in skill_activations /
 *     skill_execution_outcomes — the audit trail F3 projects.
 *  8. Improvement proposals. Measured execution outcomes can
 *     generate a DRAFT improvement (proposeSkillImprovement): a
 *     separate record that changes nothing in the registry.
 *     Applying one requires the same decision + gate as creation
 *     (decideSkillImprovement → applySkillImprovementDraft): a new
 *     version through the lifecycle, executable content disabled
 *     until re-validated, rollback untouched and available.
 *
 * Nothing in this module writes to the permission store, and no
 * function here can enable a skill except through the §3.2 gate
 * (setSkillEnabled after a passing validation record).
 */

type Scope = { tenant: string; user: string };

// ---------------------------------------------------------------------------
// Step 6 — task resumption after registration.
// ---------------------------------------------------------------------------

export interface SkillResumptionResult extends SkillTaskResumptionRecord {
  /** The resumption context the gap record carried: the task the
   *  run layer continues, in the conversation it was interrupted
   *  in. */
  context: {
    conversationId: string;
    runId: string | null;
    taskRef: string;
    capability: string;
  } | null;
  skillName: string | null;
  /** True when this call returned the previously recorded
   *  resumption instead of settling anything new. */
  replayed: boolean;
}

export async function resumeTaskAfterSkillRegistration(
  file: string,
  scope: Scope,
  draftId: string,
  ports: {
    fetchCapabilities: () => Promise<WorkerCapabilities>;
    execute: SkillSandboxExecutor;
  },
): Promise<SkillResumptionResult | undefined> {
  const draft = getSkillDraft(file, scope, draftId);
  if (!draft || draft.status !== "approved" || !draft.registeredSkillId) return undefined;
  const gap = draft.gapId ? getCapabilityGap(file, scope, draft.gapId) : undefined;
  const context = gap
    ? {
        conversationId: gap.conversationId,
        runId: gap.runId,
        taskRef: gap.taskRef,
        capability: gap.capability,
      }
    : null;

  const recorded = getSkillTaskResumption(file, scope, draftId);
  if (recorded) {
    const skill = readSkill(file, scope, recorded.skillId) as { name: string } | undefined;
    return { ...recorded, context, skillName: skill?.name ?? null, replayed: true };
  }

  const skillId = draft.registeredSkillId;
  const skill = readSkill(file, scope, skillId) as
    | { name: string; version: number; sha256: string; markdown: string; enabled: number }
    | undefined;
  if (!skill) return undefined;
  const executable = parseSkill(skill.markdown).manifest.executables.length > 0;

  let status: SkillTaskResumptionRecord["status"];
  let note: string;
  if (!executable) {
    status = "resumed_with_skill";
    note = `The task resumes with the newly registered skill "${skill.name}" available.`;
  } else if (skill.enabled) {
    // Already enabled (validation passed between registration and
    // resumption): nothing to settle.
    status = "resumed_with_skill";
    note = `The task resumes with the newly registered skill "${skill.name}" available.`;
  } else {
    const outcome: SkillValidationOutcome | undefined = await validateSkillVersion(
      file,
      scope,
      skillId,
      { ...ports, actor: "agent-pipeline" },
    );
    if (
      outcome?.kind === "recorded" &&
      outcome.status === "passed" &&
      setSkillEnabled(file, scope, skillId, true)
    ) {
      status = "resumed_with_skill";
      note = `The task resumes with the newly registered skill "${skill.name}" available (sandbox validation passed).`;
    } else {
      const detail =
        outcome?.kind === "recorded"
          ? outcome.missingDependencies.length
            ? `missing worker executables: ${outcome.missingDependencies.join(", ")}`
            : `sandbox validation ${outcome.status}`
          : "sandbox validation unavailable";
      status = "resumed_without_skill";
      note = `The task resumes without the newly registered skill "${skill.name}": ${detail}. The skill stays disabled; the failure is recorded with the skill's validation history.`;
    }
  }
  const record = recordSkillTaskResumption(file, scope, {
    draftId,
    gapId: draft.gapId,
    skillId,
    status,
    note,
  });
  return { ...record, context, skillName: skill.name, replayed: false };
}

// ---------------------------------------------------------------------------
// Step 8 — improvement proposals: generation, card view, decision.
// ---------------------------------------------------------------------------

export function proposeSkillImprovement(
  file: string,
  scope: Scope,
  input: {
    skillId: string;
    proposingRun: string;
    conversationId?: string;
    markdown: string;
    files?: readonly SkillFileInput[];
    rationale: string;
  },
): SkillImprovementDraftRecord | undefined {
  const skill = parseSkill(input.markdown);
  return createSkillImprovementDraft(file, scope, {
    skillId: input.skillId,
    proposingRun: input.proposingRun,
    conversationId: input.conversationId,
    skill,
    files: input.files,
    rationale: input.rationale,
  });
}

export interface SkillImprovementCardView {
  id: string;
  status: SkillImprovementDraftRecord["status"];
  skillId: string;
  baseVersion: number;
  name: string;
  description: string;
  markdown: string;
  sha256: string;
  files: { path: string; sha256: string; size: number }[];
  manifest: ReturnType<typeof parseSkill>["manifest"];
  rationale: string;
  evidence: SkillImprovementDraftRecord["evidence"];
  provenance: { proposingRun: string; conversationId: string | null; parent: string };
  createdAt: number;
  decidedAt: number | null;
  appliedVersion: number | null;
}

export function skillImprovementCardView(
  draft: SkillImprovementDraftRecord,
): SkillImprovementCardView {
  return {
    id: draft.id,
    status: draft.status,
    skillId: draft.skillId,
    baseVersion: draft.baseVersion,
    name: draft.name,
    description: draft.description,
    markdown: draft.markdown,
    sha256: draft.sha256,
    files: draft.files.map(({ path, sha256, size }) => ({ path, sha256, size })),
    manifest: parseSkill(draft.markdown).manifest,
    rationale: draft.rationale,
    evidence: draft.evidence,
    provenance: {
      proposingRun: draft.proposingRun,
      conversationId: draft.conversationId,
      parent: `${draft.name}@${draft.baseVersion}`,
    },
    createdAt: draft.createdAt,
    decidedAt: draft.decidedAt,
    appliedVersion: draft.appliedVersion,
  };
}

export function getSkillImprovementCard(file: string, scope: Scope, draftId: string) {
  const draft = getSkillImprovementDraft(file, scope, draftId);
  return draft ? skillImprovementCardView(draft) : undefined;
}

export function listSkillImprovementCards(file: string, scope: Scope, skillId: string) {
  const drafts = listSkillImprovementDrafts(file, scope, skillId);
  return drafts?.map(skillImprovementCardView);
}

/**
 * The card's decision — the ONLY way an improvement reaches the
 * registry. Approval applies the draft as a new version through
 * the lifecycle; rejection discards it. Deciding an
 * already-decided, foreign, or missing draft changes nothing.
 */
export function decideSkillImprovement(
  file: string,
  scope: Scope,
  draftId: string,
  decision: "approve" | "reject",
): { skillId: string; version: number } | { rejected: true } | undefined {
  if (decision === "approve") return applySkillImprovementDraft(file, scope, draftId);
  return rejectSkillImprovementDraft(file, scope, draftId) ? { rejected: true } : undefined;
}

export { InvalidSkill };

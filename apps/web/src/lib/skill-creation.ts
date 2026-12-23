import type { OperationIntent } from "./capability-methods/method-source";
import type { RouteOutcome } from "./capability-router";
import {
  type CapabilityGapRecord,
  InvalidSkill,
  type SkillDraftRecord,
  type SkillFileInput,
  approveSkillDraft,
  createSkillDraft,
  getCapabilityGap,
  getSkillDraft,
  listSkillDrafts,
  parseSkill,
  recordCapabilityGap,
  rejectSkillDraft,
} from "./personal-skills";

/**
 * The agent-authored creation pipeline (SKILLS-ENGINE-DESIGN §5):
 * the eight-step loop's branch-local machinery. Steps, as realized
 * here:
 *
 *  1. A capability the platform cannot serve becomes a durable
 *     gap record (recordCapabilityGap, via the router touchpoint
 *     below) — not a model aside.
 *  2. The pipeline establishes the execution method while drafting:
 *     the draft's manifest declares the bridge operations and
 *     inventory executables it needs (§1.3/§1.4), and those
 *     declarations are what the registration card shows.
 *  3. An authoring run assembles a draft (assembleSkillDraft). A
 *     draft is NOT installed, NOT enabled, and invisible to skill
 *     selection, which reads the registry only.
 *  4./5. Registration happens only on the user's decision on the
 *     registration card (decideSkillDraft → approveSkillDraft),
 *     which installs through the ordinary registry path with
 *     source "agent" and platform-stamped provenance. The §3.2
 *     validation gate is untouched by approval: an approved
 *     executable draft still cannot be enabled without a passing
 *     sandbox validation record.
 *  6. Resumption of the original task belongs to the run layer
 *     (the permission-resumption pattern); the gap record carries
 *     the task reference it resumes from.
 *  7./8. Reuse is the registry itself; activations of an
 *     agent-authored skill record their gap/task lineage in the
 *     registry (recordSkillActivation), which is the input later
 *     improvement proposals are generated from. Nothing in this
 *     module updates a registered skill.
 *
 * Self-granting stays impossible (§5.1): this module writes only
 * to the skills registry's own tables. It has no import of, and no
 * path to, the permission store.
 */

type Scope = { tenant: string; user: string };

// ---------------------------------------------------------------------------
// Router touchpoint (F1 seam). The capability router lives on
// feat/core-router (capability-router.ts, commit 3607a86) and is
// NOT merged into this branch, so the shapes it produces are
// mirrored here as local types — deliberately, with no cross-branch
// import. The coordinated landing binds routeOperation's
// "unavailable" outcome (rung 6: skill creation) to
// reportRouteOutcome below; the field names follow the router's
// own OperationIntent / RouteOutcome / MethodCandidate vocabulary.
// ---------------------------------------------------------------------------

export interface SkillRouteIntent {
  tool?: string;
  capability?: string;
  operationClass: string;
  summary: string;
  summaryHash: string;
  coreKey?: string | null;
}

export interface SkillRouteConsidered {
  methodId: string;
  rung: number;
  provider: string;
  status: string;
  statusReason?: string;
}

export interface SkillRouteOutcomeReport {
  outcome: "routed" | "needs_authorization" | "denied" | "unavailable";
  decisionId: string;
  reason?: string;
  considered?: SkillRouteConsidered[];
  filters?: string[];
}

/** The request the pipeline hands the authoring step for one gap. */
export interface SkillSelectionRequest {
  gapId: string;
  capability: string;
  description: string;
  taskRef: string;
  conversationId: string;
  runId: string | null;
}

export interface SkillCreationPort {
  reportRouteOutcome(
    scope: Scope,
    context: { conversationId: string; runId?: string; taskRef: string },
    intent: SkillRouteIntent,
    outcome: SkillRouteOutcomeReport,
  ): SkillSelectionRequest | undefined;
  selectionRequestForGap(scope: Scope, gapId: string): SkillSelectionRequest | undefined;
}

function selectionRequest(gap: CapabilityGapRecord): SkillSelectionRequest {
  return {
    gapId: gap.id,
    capability: gap.capability,
    description: gap.description,
    taskRef: gap.taskRef,
    conversationId: gap.conversationId,
    runId: gap.runId,
  };
}

/**
 * Records the gap behind a route outcome and returns the skill
 * selection request the creation loop continues with. Only an
 * "unavailable" outcome — every rung exhausted — opens a gap.
 * A "denied" outcome records NOTHING: a skill must never be
 * created to perform an operation the user denied (denied means
 * denied, CORE-ENGINE-DESIGN §1.4), and "routed" /
 * "needs_authorization" outcomes have a live method or a pending
 * card, so there is no gap to fill.
 */
export function reportRouteOutcome(
  file: string,
  scope: Scope,
  context: { conversationId: string; runId?: string; taskRef: string },
  intent: SkillRouteIntent,
  outcome: SkillRouteOutcomeReport,
): SkillSelectionRequest | undefined {
  if (outcome.outcome !== "unavailable") return undefined;
  const gap = recordCapabilityGap(file, scope, {
    conversationId: context.conversationId,
    runId: context.runId,
    taskRef: context.taskRef,
    capability: intent.capability ?? intent.tool ?? intent.operationClass,
    description: intent.summary,
    routerDecisionId: outcome.decisionId,
    considered: outcome.considered ?? [],
    filters: outcome.filters ?? [],
  });
  return selectionRequest(gap);
}

export function selectionRequestForGap(
  file: string,
  scope: Scope,
  gapId: string,
): SkillSelectionRequest | undefined {
  const gap = getCapabilityGap(file, scope, gapId);
  return gap && gap.status !== "registered" ? selectionRequest(gap) : undefined;
}

/** The branch-local SkillCreationPort, backed by the registry store. */
export function registrySkillCreationPort(file: string): SkillCreationPort {
  return {
    reportRouteOutcome: (scope, context, intent, outcome) =>
      reportRouteOutcome(file, scope, context, intent, outcome),
    selectionRequestForGap: (scope, gapId) => selectionRequestForGap(file, scope, gapId),
  };
}

// ---------------------------------------------------------------------------
// Router binding (slice 4). The capability router (capability-router.ts)
// is merged into this lineage now, so the rung-6 binding is a real
// adapter, not a mirrored shape: the router's own RouteOutcome and
// OperationIntent convert directly into the port's report. Only an
// "unavailable" outcome — every rung exhausted, the skills rung
// included — opens a gap; a "denied" outcome records nothing, so a
// skill can never be created to circumvent a denial.
// ---------------------------------------------------------------------------

export function recordRouteOutcomeGap(
  file: string,
  scope: Scope,
  context: { conversationId: string; runId?: string; taskRef: string },
  intent: OperationIntent,
  outcome: RouteOutcome,
): SkillSelectionRequest | undefined {
  return reportRouteOutcome(file, scope, context, intent, {
    outcome: outcome.outcome,
    decisionId: outcome.decisionId,
    reason:
      outcome.outcome === "denied" || outcome.outcome === "unavailable"
        ? outcome.reason
        : undefined,
    considered:
      outcome.outcome === "unavailable"
        ? outcome.considered.map((candidate) => ({
            methodId: candidate.methodId,
            rung: candidate.rung,
            provider: candidate.provider,
            status: candidate.status,
            statusReason: candidate.statusReason,
          }))
        : undefined,
    filters: outcome.filters,
  });
}

// ---------------------------------------------------------------------------
// Draft assembly (loop step 3). The authoring run's draft document
// is validated by parseSkill exactly as a user upload is; invalid
// content never becomes a draft. Provenance is stamped by the
// platform from the authoring context passed here — the document's
// own provenance claims are parsed for display on the card, never
// trusted as the record.
// ---------------------------------------------------------------------------

export function assembleSkillDraft(
  file: string,
  scope: Scope,
  input: {
    gapId: string;
    conversationId: string;
    authoringRun: string;
    markdown: string;
    files?: readonly SkillFileInput[];
  },
): SkillDraftRecord {
  const skill = parseSkill(input.markdown);
  return createSkillDraft(file, scope, {
    gapId: input.gapId,
    conversationId: input.conversationId,
    authoringRun: input.authoringRun,
    skill,
    files: input.files,
  });
}

// ---------------------------------------------------------------------------
// The registration card. The view carries everything the user
// decides on: the manifest (executables, declared requires,
// dependencies, declared tests), the platform-stamped provenance
// (authoring run, the gap the draft answers), and the full content
// for inspection. Approval registers; rejection discards.
// ---------------------------------------------------------------------------

export interface SkillDraftCardView {
  id: string;
  status: SkillDraftRecord["status"];
  name: string;
  description: string;
  markdown: string;
  sha256: string;
  files: { path: string; sha256: string; size: number }[];
  manifest: ReturnType<typeof parseSkill>["manifest"];
  provenance: {
    authoringRun: string;
    conversationId: string;
    gap: { id: string; capability: string; description: string; taskRef: string } | null;
    parentClaim: string | null;
  };
  createdAt: number;
  decidedAt: number | null;
  registeredSkillId: string | null;
}

export function skillDraftCardView(
  file: string,
  scope: Scope,
  draft: SkillDraftRecord,
): SkillDraftCardView {
  const gap = draft.gapId ? getCapabilityGap(file, scope, draft.gapId) : undefined;
  return {
    id: draft.id,
    status: draft.status,
    name: draft.name,
    description: draft.description,
    markdown: draft.markdown,
    sha256: draft.sha256,
    files: draft.files.map(({ path, sha256, size }) => ({ path, sha256, size })),
    manifest: parseSkill(draft.markdown).manifest,
    provenance: {
      authoringRun: draft.authoringRun,
      conversationId: draft.conversationId,
      gap: gap
        ? {
            id: gap.id,
            capability: gap.capability,
            description: gap.description,
            taskRef: gap.taskRef,
          }
        : null,
      parentClaim: parseSkill(draft.markdown).manifest.provenance?.parent ?? null,
    },
    createdAt: draft.createdAt,
    decidedAt: draft.decidedAt,
    registeredSkillId: draft.registeredSkillId,
  };
}

export function getSkillDraftCard(file: string, scope: Scope, draftId: string) {
  const draft = getSkillDraft(file, scope, draftId);
  return draft ? skillDraftCardView(file, scope, draft) : undefined;
}

export function listSkillDraftCards(
  file: string,
  scope: Scope,
  filter: { conversationId?: string } = {},
) {
  return listSkillDrafts(file, scope, filter).map((draft) =>
    skillDraftCardView(file, scope, draft),
  );
}

/**
 * The card's decision. Approval is the registration act (see
 * approveSkillDraft); rejection discards the draft. Deciding an
 * already-decided or foreign draft changes nothing.
 */
export function decideSkillDraft(
  file: string,
  scope: Scope,
  draftId: string,
  decision: "approve" | "reject",
): { skillId: string; version: number } | { rejected: true } | undefined {
  if (decision === "approve") return approveSkillDraft(file, scope, draftId);
  return rejectSkillDraft(file, scope, draftId) ? { rejected: true } : undefined;
}

export { InvalidSkill };

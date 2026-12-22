import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  InvalidSkill,
  enabledSkillMetadata,
  getSkillEnablement,
  installSkill,
  listSkills,
  parseSkill,
  readSkill,
  readSkillProvenance,
  recordSkillActivation,
  setSkillEnabled,
} from "./personal-skills";
import {
  getCapabilityGap,
  listCapabilityGaps,
  listSkillActivationLineage,
} from "./personal-skills";
import type { WorkerCapabilities } from "./project-worker-capabilities";
import { selectRegisteredSkills } from "./registered-skill-selection";
import {
  assembleSkillDraft,
  decideSkillDraft,
  getSkillDraftCard,
  listSkillDraftCards,
  registrySkillCreationPort,
  reportRouteOutcome,
  selectionRequestForGap,
} from "./skill-creation";
import { validateSkillVersion } from "./skill-validation";

const owner = { tenant: "tenant", user: "owner" };
const otherUser = { ...owner, user: "member" };
const otherTenant = { ...owner, tenant: "other" };

function tempDb() {
  const temp = mkdtempSync(join(tmpdir(), "orba-skill-creation-"));
  return { temp, file: join(temp, "skills.sqlite") };
}

const unavailableOutcome = {
  outcome: "unavailable" as const,
  decisionId: "decision-1",
  reason: "no method could serve this operation",
  considered: [
    {
      methodId: "connector:calendar:read",
      rung: 1,
      provider: "connector",
      status: "not_connected",
    },
  ],
  filters: ["rung_1:not_connected"],
};

function openGap(file: string, capability = "tide-table-reading") {
  return reportRouteOutcome(
    file,
    owner,
    { conversationId: "conv-1", runId: "run-author-1", taskRef: "task-42" },
    {
      capability,
      operationClass: "read",
      summary: "Read a tide table for Lisbon",
      summaryHash: "hash-1",
    },
    unavailableOutcome,
  )!;
}

const instructionDraft = [
  "---",
  "name: tide-table-reader",
  "description: Reads tide tables for surf planning.",
  "provenance:",
  "  author: agent",
  "  run: run_claimed_by_the_document",
  "---",
  "Read the tide table and report the next low tide.",
].join("\n");

const executableDraft = [
  "---",
  "name: invoice-reconciler",
  "description: Reconciles invoices against orders.",
  "executables:",
  "  - name: reconcile",
  "    entry: reconcile.py",
  "requires:",
  "  - tool: project_run_command",
  "    scope: workspace",
  "dependencies:",
  "  executables: [python3]",
  "tests:",
  "  - name: dry-run",
  "    entry: reconcile.py",
  '    args: ["--dry-run"]',
  "    expect_exit: 0",
  "---",
  "Run reconcile.py for the requested month.",
].join("\n");

it("records durable capability gaps from exhausted routes, isolated by tenant and user", () => {
  const { temp, file } = tempDb();
  try {
    const request = openGap(file);
    expect(request.capability).toBe("tide-table-reading");
    expect(request.taskRef).toBe("task-42");
    const gap = getCapabilityGap(file, owner, request.gapId)!;
    expect(gap).toMatchObject({
      status: "open",
      runId: "run-author-1",
      routerDecisionId: "decision-1",
    });
    expect(gap.considered).toHaveLength(1);
    // A re-report of the same unserved capability in the same run joins the gap.
    expect(openGap(file).gapId).toBe(request.gapId);
    expect(listCapabilityGaps(file, owner)).toHaveLength(1);
    for (const scope of [otherUser, otherTenant]) {
      expect(listCapabilityGaps(file, scope)).toEqual([]);
      expect(getCapabilityGap(file, scope, request.gapId)).toBeUndefined();
      expect(selectionRequestForGap(file, scope, request.gapId)).toBeUndefined();
    }
    expect(selectionRequestForGap(file, owner, request.gapId)?.gapId).toBe(request.gapId);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("records no gap for denied, routed, or authorization-pending route outcomes", () => {
  const { temp, file } = tempDb();
  try {
    const port = registrySkillCreationPort(file);
    const context = { conversationId: "conv-1", runId: "run-1", taskRef: "task-1" };
    const intent = {
      capability: "send-email",
      operationClass: "write",
      summary: "Send an email",
      summaryHash: "h",
    };
    // Denied means denied: no skill may be created to perform it.
    expect(
      port.reportRouteOutcome(owner, context, intent, {
        outcome: "denied",
        decisionId: "d-denied",
        reason: "standing deny",
      }),
    ).toBeUndefined();
    expect(
      port.reportRouteOutcome(owner, context, intent, {
        outcome: "routed",
        decisionId: "d-routed",
      }),
    ).toBeUndefined();
    expect(
      port.reportRouteOutcome(owner, context, intent, {
        outcome: "needs_authorization",
        decisionId: "d-card",
      }),
    ).toBeUndefined();
    expect(listCapabilityGaps(file, owner)).toEqual([]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("keeps a draft uninstalled, unenabled, and invisible to skill selection until approval", () => {
  const { temp, file } = tempDb();
  try {
    const { gapId } = openGap(file);
    const draft = assembleSkillDraft(file, owner, {
      gapId,
      conversationId: "conv-1",
      authoringRun: "run-author-1",
      markdown: instructionDraft,
    });
    expect(draft.status).toBe("pending");
    expect(getCapabilityGap(file, owner, gapId)?.status).toBe("drafted");
    // The registry does not contain the draft, selection cannot see
    // it, and the enable path does not know its id.
    expect(listSkills(file, owner)).toEqual([]);
    expect(readSkill(file, owner, draft.id)).toBeUndefined();
    expect(enabledSkillMetadata(file, owner)).toEqual([]);
    expect(
      selectRegisteredSkills(
        "use $tide-table-reader for the surf report",
        enabledSkillMetadata(file, owner),
      ),
    ).toEqual([]);
    expect(setSkillEnabled(file, owner, draft.id, true)).toBe(false);
    // Foreign scopes cannot see or decide the draft either.
    for (const scope of [otherUser, otherTenant]) {
      expect(listSkillDraftCards(file, scope)).toEqual([]);
      expect(getSkillDraftCard(file, scope, draft.id)).toBeUndefined();
      expect(decideSkillDraft(file, scope, draft.id, "approve")).toBeUndefined();
    }
    expect(listSkillDraftCards(file, owner, { conversationId: "conv-1" })).toHaveLength(1);
    expect(listSkillDraftCards(file, owner, { conversationId: "conv-other" })).toEqual([]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("registers an approved draft with source=agent and platform-stamped provenance", () => {
  const { temp, file } = tempDb();
  try {
    const { gapId } = openGap(file);
    const draft = assembleSkillDraft(file, owner, {
      gapId,
      conversationId: "conv-1",
      authoringRun: "run-author-1",
      markdown: instructionDraft,
    });
    // The card shows the manifest, the gap, and the provenance the user decides on.
    const card = getSkillDraftCard(file, owner, draft.id)!;
    expect(card.provenance.authoringRun).toBe("run-author-1");
    expect(card.provenance.gap).toMatchObject({ id: gapId, capability: "tide-table-reading" });
    expect(card.markdown).toBe(instructionDraft);

    const outcome = decideSkillDraft(file, owner, draft.id, "approve")!;
    expect("skillId" in outcome && outcome.skillId).toBeTruthy();
    const skillId = "skillId" in outcome ? outcome.skillId : "";
    const installed = listSkills(file, owner);
    expect(installed).toHaveLength(1);
    expect(installed[0]).toMatchObject({ id: skillId, source: "agent", enabled: 1, version: 1 });
    // The stamped provenance comes from the authoring context, not
    // from the run id the document claimed for itself.
    expect(readSkillProvenance(file, owner, skillId)).toMatchObject({
      authoringRun: "run-author-1",
      conversationId: "conv-1",
      gapId,
    });
    expect(getCapabilityGap(file, owner, gapId)?.status).toBe("registered");
    expect(selectionRequestForGap(file, owner, gapId)).toBeUndefined();
    // A decided draft cannot be decided again.
    expect(decideSkillDraft(file, owner, draft.id, "approve")).toBeUndefined();
    expect(decideSkillDraft(file, owner, draft.id, "reject")).toBeUndefined();
    expect(listSkills(file, owner)).toHaveLength(1);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("discards a rejected draft, writes no registry row, and reopens the gap", () => {
  const { temp, file } = tempDb();
  try {
    const { gapId } = openGap(file);
    const draft = assembleSkillDraft(file, owner, {
      gapId,
      conversationId: "conv-1",
      authoringRun: "run-author-1",
      markdown: instructionDraft,
    });
    expect(decideSkillDraft(file, owner, draft.id, "reject")).toEqual({ rejected: true });
    expect(getSkillDraftCard(file, owner, draft.id)).toBeUndefined();
    expect(listSkills(file, owner)).toEqual([]);
    expect(getCapabilityGap(file, owner, gapId)?.status).toBe("open");
    expect(decideSkillDraft(file, owner, draft.id, "reject")).toBeUndefined();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("subjects an approved executable draft to the unchanged sandbox validation gate", async () => {
  const { temp, file } = tempDb();
  try {
    const { gapId } = openGap(file, "invoice-reconciliation");
    const draft = assembleSkillDraft(file, owner, {
      gapId,
      conversationId: "conv-1",
      authoringRun: "run-author-1",
      markdown: executableDraft,
      files: [{ path: "reconcile.py", content: "print('ok')\n" }],
    });
    const card = getSkillDraftCard(file, owner, draft.id)!;
    expect(card.manifest.executables).toHaveLength(1);
    expect(card.manifest.requires).toEqual([{ tool: "project_run_command", scope: "workspace" }]);
    expect(card.manifest.dependencies.executables).toEqual(["python3"]);
    expect(card.manifest.tests.map((test) => test.name)).toEqual(["dry-run"]);
    expect(card.files).toEqual([{ path: "reconcile.py", sha256: expect.any(String), size: 12 }]);

    const outcome = decideSkillDraft(file, owner, draft.id, "approve")!;
    const skillId = "skillId" in outcome ? outcome.skillId : "";
    // Approval registers; it does not enable. The gate is the same
    // one user uploads face.
    expect(getSkillEnablement(file, owner, skillId)).toMatchObject({
      enabled: false,
      enableable: false,
    });
    expect(setSkillEnabled(file, owner, skillId, true)).toBe(false);
    const validation = await validateSkillVersion(file, owner, skillId, {
      fetchCapabilities: async () => ({ executables: ["python3"] }) as WorkerCapabilities,
      execute: async () => ({ code: 0, stdout: "ok", stderr: "" }),
      actor: "agent-pipeline",
    });
    expect(validation).toMatchObject({ kind: "recorded", status: "passed" });
    expect(setSkillEnabled(file, owner, skillId, true)).toBe(true);
    expect(getSkillEnablement(file, owner, skillId)).toMatchObject({
      enabled: true,
      enableable: true,
    });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("records gap and task lineage when an agent-authored skill is reused", () => {
  const { temp, file } = tempDb();
  try {
    const { gapId } = openGap(file);
    const draft = assembleSkillDraft(file, owner, {
      gapId,
      conversationId: "conv-1",
      authoringRun: "run-author-1",
      markdown: instructionDraft,
    });
    const outcome = decideSkillDraft(file, owner, draft.id, "approve")!;
    const skillId = "skillId" in outcome ? outcome.skillId : "";
    const installed = readSkill(file, owner, skillId) as { sha256: string };
    recordSkillActivation(file, owner, {
      id: skillId,
      name: "tide-table-reader",
      version: 1,
      ownership: "personal",
      sha256: installed.sha256,
      traceId: "trace-1",
      runId: "run-later-9",
      phase: "load",
    });
    expect(listSkillActivationLineage(file, owner, skillId)).toEqual([
      expect.objectContaining({
        gapId,
        taskRef: "task-42",
        authoringRun: "run-author-1",
        run: "run-later-9",
      }),
    ]);
    // A user-uploaded skill's activations carry no lineage.
    const plain = parseSkill(
      "---\nname: plain-notes\ndescription: Plain notes helper.\n---\nTake notes.",
    );
    const plainId = installSkill(file, owner, plain, "upload")!;
    recordSkillActivation(file, owner, {
      id: plainId,
      name: "plain-notes",
      version: 1,
      ownership: "personal",
      sha256: plain.sha256,
      traceId: "trace-2",
      runId: "run-later-9",
      phase: "load",
    });
    expect(listSkillActivationLineage(file, owner, plainId)).toEqual([]);
    expect(listSkillActivationLineage(file, otherUser, skillId)).toBeUndefined();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("refuses drafts for foreign or missing gaps and invalid draft content", () => {
  const { temp, file } = tempDb();
  try {
    const { gapId } = openGap(file);
    expect(() =>
      assembleSkillDraft(file, otherUser, {
        gapId,
        conversationId: "conv-1",
        authoringRun: "run-x",
        markdown: instructionDraft,
      }),
    ).toThrow(InvalidSkill);
    expect(() =>
      assembleSkillDraft(file, owner, {
        gapId: "00000000-0000-0000-0000-000000000000",
        conversationId: "conv-1",
        authoringRun: "run-x",
        markdown: instructionDraft,
      }),
    ).toThrow(InvalidSkill);
    expect(() =>
      assembleSkillDraft(file, owner, {
        gapId,
        conversationId: "conv-1",
        authoringRun: "run-x",
        markdown: "# no front matter",
      }),
    ).toThrow(InvalidSkill);
    // Failed assemblies leave the gap open and create no draft.
    expect(getCapabilityGap(file, owner, gapId)?.status).toBe("open");
    expect(listSkillDraftCards(file, owner)).toEqual([]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("keeps the draft pending when approval collides with an installed skill name", () => {
  const { temp, file } = tempDb();
  try {
    const existing = parseSkill(instructionDraft);
    installSkill(file, owner, existing, "upload");
    const { gapId } = openGap(file);
    const draft = assembleSkillDraft(file, owner, {
      gapId,
      conversationId: "conv-1",
      authoringRun: "run-author-1",
      markdown: instructionDraft,
    });
    expect(() => decideSkillDraft(file, owner, draft.id, "approve")).toThrow(InvalidSkill);
    expect(getSkillDraftCard(file, owner, draft.id)?.status).toBe("pending");
    expect(listSkills(file, owner)).toHaveLength(1);
    expect(listSkills(file, owner)[0]).toMatchObject({ source: "upload" });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

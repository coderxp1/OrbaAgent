import { describe, expect, it } from "vitest";
import {
  type Approval,
  type ApprovalBinding,
  type Artifact,
  type DurableRecord,
  DurableRecordSchema,
  type Execution,
  type Project,
  type Task,
  assertApprovalUsable,
  assertIdempotentReplay,
  assertRevision,
  filesystemStorageKey,
  validateProjectGraph,
} from "./durable-contracts.js";
const scope = { tenantId: "tenant", userId: "owner" };
const digest = "a".repeat(64);
const base = { ...scope, schemaVersion: 1 as const, version: 1, createdAt: 10, updatedAt: 100 };
const project: Project = {
  ...base,
  kind: "project",
  id: "project",
  title: "Verified image",
  status: "completed",
  taskIds: ["task"],
  requiredTaskIds: ["task"],
};
const task: Task = {
  ...base,
  kind: "task",
  id: "task",
  projectId: "project",
  specVersion: 1,
  status: "completed",
  criteria: [
    { id: "image", description: "Deliver a verified PNG", required: true, kind: "artifact" },
  ],
  evidence: [
    {
      criterionId: "image",
      artifactId: "artifact",
      artifactSha256: digest,
      verificationExecutionId: "verify",
    },
  ],
};
const producer: Execution = {
  ...base,
  kind: "execution",
  id: "produce",
  projectId: "project",
  taskId: "task",
  taskSpecVersion: 1,
  operation: "execute",
  status: "succeeded",
  idempotencyKey: "create-image",
  requestSha256: digest,
  attempt: 1,
  startedAt: 11,
  endedAt: 20,
  resultSha256: digest,
  verifiedArtifactIds: [],
};
const verifier: Execution = {
  ...producer,
  id: "verify",
  operation: "verify",
  criterionId: "image",
  idempotencyKey: "verify-image",
  startedAt: 31,
  endedAt: 40,
  subjectSha256: digest,
  verifiedArtifactIds: ["artifact"],
};
const artifact: Artifact = {
  ...base,
  kind: "artifact",
  id: "artifact",
  projectId: "project",
  taskId: "task",
  producerExecutionId: "produce",
  sha256: digest,
  bytes: 68,
  mediaType: "image/png",
  storageKey: "opaque-object",
  access: "owner",
  status: "verified",
  verificationExecutionId: "verify",
  createdAt: 30,
};
const binding: ApprovalBinding = {
  ...scope,
  projectId: "project",
  taskId: "task",
  executionId: "produce",
  tool: "github",
  action: "create_pr",
  targetId: "repo",
  targetVersion: 1,
  argumentsSha256: digest,
  policyVersion: "policy-1",
};
const approval: Approval = {
  ...base,
  kind: "approval",
  id: "approval",
  binding,
  status: "approved",
  requestedBy: "owner",
  decidedBy: "reviewer",
  decidedAt: 30,
  expiresAt: 200,
};
const graph = (): DurableRecord[] =>
  structuredClone([project, task, producer, verifier, artifact, approval]);
describe("durable domain contracts (no persistence adapter)", () => {
  it("round trips a fully bound verified project without losing provenance", () => {
    expect(validateProjectGraph(scope, JSON.parse(JSON.stringify(graph())))).toEqual(graph());
  });
  it.each(["project", "task", "execution", "artifact", "approval"])(
    "strictly rejects unknown fields for %s",
    (kind) => {
      const record = graph().find((r) => r.kind === kind);
      expect(() => DurableRecordSchema.parse({ ...record, isPreApproved: true })).toThrow();
    },
  );
  it.each(["tenantId", "userId"] as const)(
    "denies foreign %s even with matching record IDs",
    (field) => {
      const records = graph();
      records[4][field] = "foreign";
      expect(() => validateProjectGraph(scope, records)).toThrow("NOT_FOUND");
    },
  );
  it.each(["project", "task", "produce", "verify", "artifact"])(
    "rejects missing %s from a completion snapshot",
    (id) => {
      expect(() =>
        validateProjectGraph(
          scope,
          graph().filter((r) => r.id !== id),
        ),
      ).toThrow();
    },
  );
  it("requires all mandatory acceptance criteria", () => {
    const records = graph();
    (records[1] as Task).criteria.push({
      id: "second",
      description: "Second deliverable",
      required: true,
      kind: "check",
    });
    expect(() => validateProjectGraph(scope, records)).toThrow("MANDATORY_EVIDENCE_MISSING");
  });
  it("does not complete with zero evidence even if criteria are optional", () => {
    const records = graph();
    const t = records[1] as Task;
    t.evidence = [];
    t.criteria[0].required = false;
    expect(() => validateProjectGraph(scope, records)).toThrow("MANDATORY_EVIDENCE_MISSING");
  });
  it("rejects stale verification after a task specification revision", () => {
    const records = graph();
    (records[1] as Task).specVersion = 2;
    expect(() => validateProjectGraph(scope, records)).toThrow("INVALID_VERIFICATION");
  });
  it.each(["failed", "cancelled", "unknown", "cancel_requested"] as const)(
    "does not accept %s as successful verification",
    (status) => {
      const records = graph();
      const v = records[3] as Execution;
      v.status = status;
      if (status === "failed") v.errorCode = "FAILED_CHECK";
      if (status === "unknown" || status === "cancel_requested") v.endedAt = undefined;
      expect(() => validateProjectGraph(scope, records)).toThrow("INVALID_VERIFICATION");
    },
  );
  it("rejects substituted bytes and wrong verifier target", () => {
    const records = graph();
    (records[4] as Artifact).sha256 = "b".repeat(64);
    expect(() => validateProjectGraph(scope, records)).toThrow();
    const other = graph();
    (other[3] as Execution).verifiedArtifactIds = ["other"];
    expect(() => validateProjectGraph(scope, other)).toThrow("ARTIFACT_PROOF_MISMATCH");
  });
  it("rejects duplicate identities, criteria and evidence", () => {
    expect(() => validateProjectGraph(scope, [...graph(), project])).toThrow();
    const records = graph();
    const t = records[1] as Task;
    t.criteria.push(t.criteria[0]);
    expect(() => validateProjectGraph(scope, records)).toThrow();
    t.criteria.pop();
    t.evidence.push(t.evidence[0]);
    expect(() => validateProjectGraph(scope, records)).toThrow();
  });
  it("does not bind proof to another project or task", () => {
    const records = graph();
    (records[3] as Execution).projectId = "other";
    expect(() => validateProjectGraph(scope, records)).toThrow();
  });
  it("requires result evidence for succeeded executions", () => {
    expect(() => DurableRecordSchema.parse({ ...producer, resultSha256: undefined })).toThrow();
  });
  it("rejects mutable timestamps, invalid hashes and signed storage URLs", () => {
    expect(() =>
      DurableRecordSchema.parse({ ...artifact, storageKey: "https://x/?token=secret" }),
    ).toThrow();
    expect(() => DurableRecordSchema.parse({ ...artifact, sha256: "bad" })).toThrow();
    expect(() => DurableRecordSchema.parse({ ...producer, endedAt: 1 })).toThrow();
  });
  it("checks CAS and immutable artifact provenance", () => {
    const before: Artifact = {
      ...artifact,
      status: "quarantined",
      verificationExecutionId: undefined,
    };
    const after: Artifact = { ...artifact, version: 2 };
    expect(() => assertRevision(scope, before, after, 1)).not.toThrow();
    expect(() => assertRevision(scope, before, after, 2)).toThrow("VERSION_CONFLICT");
    expect(() => assertRevision(scope, before, { ...after, sha256: "b".repeat(64) }, 1)).toThrow(
      "IMMUTABLE_BINDING",
    );
    expect(() =>
      assertRevision(
        scope,
        after,
        { ...after, version: 3, status: "quarantined", verificationExecutionId: undefined },
        2,
      ),
    ).toThrow("ILLEGAL_TRANSITION");
  });
  it("keeps cancellation requested distinct from confirmed termination", () => {
    const running: Execution = {
      ...producer,
      status: "running",
      endedAt: undefined,
      resultSha256: undefined,
    };
    expect(() =>
      assertRevision(scope, running, { ...running, version: 2, status: "cancel_requested" }, 1),
    ).not.toThrow();
    expect(() => DurableRecordSchema.parse({ ...running, status: "cancelled" })).toThrow();
    expect(() =>
      DurableRecordSchema.parse({ ...running, status: "cancelled", endedAt: 80 }),
    ).not.toThrow();
  });
  it("allows queued cancellation without inventing an execution start", () => {
    const queued = {
      ...producer,
      status: "queued",
      startedAt: undefined,
      endedAt: undefined,
      resultSha256: undefined,
    };
    expect(() =>
      assertRevision(scope, queued, { ...queued, status: "cancelled", version: 2, endedAt: 80 }, 1),
    ).not.toThrow();
  });
  it("unknown outcome cannot transition to queued for blind resubmission", () => {
    const unknown = { ...producer, status: "unknown", endedAt: undefined, resultSha256: undefined };
    expect(() =>
      assertRevision(scope, unknown, { ...unknown, status: "queued", version: 2 }, 1),
    ).toThrow("ILLEGAL_TRANSITION");
  });
  it("rejects overwritten provider receipts", () => {
    const running = {
      ...producer,
      status: "running",
      endedAt: undefined,
      providerJobId: "receipt",
    };
    expect(() =>
      assertRevision(scope, running, { ...producer, version: 2, providerJobId: "other" }, 1),
    ).toThrow("IMMUTABLE_EXECUTION_RECEIPT");
  });
});
describe("approval bindings and command receipts (pure preconditions)", () => {
  it("accepts only exact, unexpired server-loaded approval", () => {
    expect(() => assertApprovalUsable(scope, approval, binding, 100)).not.toThrow();
    expect(() => assertApprovalUsable(scope, approval, binding, 29)).toThrow();
    expect(() => assertApprovalUsable(scope, approval, binding, 200)).toThrow();
  });
  it.each([
    "tenantId",
    "userId",
    "projectId",
    "taskId",
    "executionId",
    "tool",
    "action",
    "targetId",
    "targetVersion",
    "argumentsSha256",
    "policyVersion",
  ] as const)("binds approval to %s", (key) => {
    const changed = {
      ...binding,
      [key]: key === "targetVersion" ? 2 : key === "argumentsSha256" ? "b".repeat(64) : "other",
    };
    expect(() => assertApprovalUsable(scope, approval, changed, 100)).toThrow();
  });
  it.each(["pending", "rejected", "revoked", "consumed"])(
    "does not authorize a %s record",
    (status) => {
      expect(() => assertApprovalUsable(scope, { ...approval, status }, binding, 100)).toThrow();
    },
  );
  it("binds consumption to one execution and rejects replay", () => {
    const used: Approval = {
      ...approval,
      status: "consumed",
      version: 2,
      consumedByExecutionId: "produce",
      consumedAt: 99,
    };
    expect(() => assertRevision(scope, approval, used, 1)).not.toThrow();
    expect(() => assertApprovalUsable(scope, used, binding, 100)).toThrow();
    expect(() => DurableRecordSchema.parse({ ...used, consumedByExecutionId: "other" })).toThrow();
    expect(() => DurableRecordSchema.parse({ ...used, consumedAt: 200 })).toThrow();
  });
  it("does not grant authority to an approval boolean or changed decision identity", () => {
    expect(() => assertApprovalUsable(scope, true, binding, 100)).toThrow();
    const revoked = { ...approval, version: 2, status: "revoked", decidedBy: "attacker" };
    expect(() => assertRevision(scope, approval, revoked, 1)).toThrow("IMMUTABLE_DECISION");
  });
  it("requires same scope, project, key and payload for idempotent replay", () => {
    const command = {
      ...scope,
      projectId: "project",
      idempotencyKey: "once",
      requestSha256: digest,
    };
    expect(() => assertIdempotentReplay(command, { ...command })).not.toThrow();
    for (const key of ["tenantId", "userId", "projectId", "idempotencyKey", "requestSha256"]) {
      expect(() =>
        assertIdempotentReplay(command, {
          ...command,
          [key]: key === "requestSha256" ? "b".repeat(64) : "other",
        }),
      ).toThrow();
    }
  });
});

describe("current criterion proof and outstanding work", () => {
  it("cannot reuse an unrelated criterion's verifier", () => {
    const records = graph();
    (records[3] as Execution).criterionId = "unrelated";
    expect(() => validateProjectGraph(scope, records)).toThrow("INVALID_VERIFICATION");
  });
  it("a newer failed verifier invalidates older success", () => {
    const records = graph();
    records.push({
      ...verifier,
      id: "verify-new",
      attempt: 2,
      status: "failed",
      errorCode: "CHECK_FAILED",
      startedAt: 50,
      endedAt: 60,
    });
    expect(() => validateProjectGraph(scope, records)).toThrow("STALE_VERIFICATION_ATTEMPT");
  });
  it("duplicate verification attempts are ambiguous, not acceptable proof", () => {
    expect(() =>
      validateProjectGraph(scope, [...graph(), { ...verifier, id: "duplicate" }]),
    ).toThrow("STALE_VERIFICATION_ATTEMPT");
  });
  it.each(["queued", "running", "cancel_requested", "unknown"] as const)(
    "cannot complete while an execution remains %s",
    (status) => {
      const outstanding: Execution = {
        ...producer,
        id: "outstanding",
        status,
        endedAt: undefined,
        resultSha256: undefined,
      };
      expect(() => validateProjectGraph(scope, [...graph(), outstanding])).toThrow(
        "EXECUTION_OUTCOME_UNRESOLVED",
      );
    },
  );
});

describe("persistent artifact locator integrity", () => {
  it("binds the filesystem locator to tenant and storage identity", () => {
    const records = graph();
    const a = records.find((r) => r.kind === "artifact") as Artifact;
    a.locator = { workspace: scope.tenantId, bundle: "bundle", relativePath: "image.png" };
    a.storageKey = filesystemStorageKey(scope.tenantId, "bundle", ["image.png"]);
    expect(() => validateProjectGraph(scope, records)).not.toThrow();
    a.locator.workspace = "foreign";
    expect(() => validateProjectGraph(scope, records)).toThrow("ARTIFACT_LOCATOR_MISMATCH");
  });
  it.each(["../private.png", "/absolute.png", "a/../secret", "a%2fsecret", "a\\secret"])(
    "rejects unsafe locator %s",
    (relativePath) => {
      expect(() =>
        DurableRecordSchema.parse({
          ...artifact,
          locator: { workspace: scope.tenantId, bundle: "bundle", relativePath },
        }),
      ).toThrow();
    },
  );
});

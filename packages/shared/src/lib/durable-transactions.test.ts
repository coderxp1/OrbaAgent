import {
  assertInitialRecord,
  prepareApprovalConsumption,
  prepareProjectCommit,
} from "@orbaagent/shared/durable-transactions";
import { describe, expect, it } from "vitest";
import type { Approval, ApprovalBinding, Execution, Project, Task } from "./durable-contracts.js";
const scope = { tenantId: "tenant", userId: "owner" };
const base = { ...scope, schemaVersion: 1 as const, version: 1, createdAt: 100, updatedAt: 100 };
const project: Project = {
  ...base,
  id: "project",
  kind: "project",
  title: "Deliver outcome",
  status: "draft",
  taskIds: ["task"],
  requiredTaskIds: ["task"],
};
const task: Task = {
  ...base,
  id: "task",
  kind: "task",
  projectId: "project",
  status: "pending",
  specVersion: 1,
  criteria: [{ id: "test", kind: "check", required: true, description: "Run acceptance check" }],
  evidence: [],
};
const command = {
  ...scope,
  projectId: "project",
  idempotencyKey: "create",
  requestSha256: "a".repeat(64),
};
const fresh = () => structuredClone([project, task]);
const create = () => fresh().map((record) => ({ record, expectedVersion: null }));
const activate = () => [
  { record: { ...project, version: 2, updatedAt: 101, status: "active" }, expectedVersion: 1 },
];
const queued: Execution = {
  ...base,
  kind: "execution",
  id: "execution",
  projectId: "project",
  taskId: "task",
  taskSpecVersion: 1,
  operation: "execute",
  status: "queued",
  idempotencyKey: "once",
  requestSha256: "a".repeat(64),
  attempt: 1,
  verifiedArtifactIds: [],
};
const binding: ApprovalBinding = {
  ...scope,
  projectId: "project",
  taskId: "task",
  executionId: "execution",
  tool: "github",
  action: "write",
  targetId: "repo",
  targetVersion: 1,
  argumentsSha256: "a".repeat(64),
  policyVersion: "policy-1",
};
const approved: Approval = {
  ...base,
  kind: "approval",
  id: "approval",
  binding,
  status: "approved",
  requestedBy: "owner",
  decidedBy: "reviewer",
  decidedAt: 120,
  updatedAt: 130,
  expiresAt: 200,
};
describe("pure Project/Task transaction preconditions, not storage", () => {
  it("validates an all-or-nothing project and task creation batch", () => {
    expect(prepareProjectCommit(scope, command, [], create())).toEqual(fresh());
  });
  it("does not expose partial state if a later mutation fails", () => {
    const before = fresh();
    const copy = structuredClone(before);
    expect(() =>
      prepareProjectCommit(scope, command, before, [
        ...activate(),
        { record: { ...task, version: 4, status: "running" }, expectedVersion: 1 },
      ]),
    ).toThrow("VERSION_CONFLICT");
    expect(before).toEqual(copy);
  });
  it("returns detached records without mutating caller input", () => {
    const before = fresh();
    const after = prepareProjectCommit(scope, command, before, activate());
    expect(after[0].status).toBe("active");
    expect(before[0].status).toBe("draft");
    (after[1] as Task).criteria[0].description = "mutated output";
    expect((before[1] as Task).criteria[0].description).toBe("Run acceptance check");
  });
  it("rejects stale updates after another revision", () => {
    const next = prepareProjectCommit(scope, command, fresh(), activate());
    expect(() => prepareProjectCommit(scope, command, next, activate())).toThrow(
      "VERSION_CONFLICT",
    );
  });
  it("rejects existing IDs on create and missing IDs on update", () => {
    expect(() => prepareProjectCommit(scope, command, fresh(), create())).toThrow(
      "CREATE_CONFLICT",
    );
    expect(() => prepareProjectCommit(scope, command, [], activate())).toThrow("UPDATE_NOT_FOUND");
  });
  it("rejects two mutations for the same identity", () => {
    expect(() =>
      prepareProjectCommit(scope, command, fresh(), [...activate(), ...activate()]),
    ).toThrow("DUPLICATE_MUTATION");
  });
  it("rejects incomplete project creation and foreign projects", () => {
    expect(() =>
      prepareProjectCommit(scope, command, [], [{ record: project, expectedVersion: null }]),
    ).toThrow("INCOMPLETE_SNAPSHOT");
    expect(() =>
      prepareProjectCommit(scope, { ...command, projectId: "other" }, [], create()),
    ).toThrow("COMMAND_PROJECT_MISMATCH");
  });
  it.each(["tenantId", "userId"])(
    "checks server scope against command and every record: %s",
    (field) => {
      expect(() =>
        prepareProjectCommit(scope, { ...command, [field]: "foreign" }, [], create()),
      ).toThrow("NOT_FOUND");
      const mutations = create();
      mutations[1].record = { ...task, [field]: "foreign" };
      expect(() => prepareProjectCommit(scope, command, [], mutations)).toThrow("NOT_FOUND");
    },
  );
  it("cannot strip required tasks to fake completion", () => {
    expect(() =>
      prepareProjectCommit(scope, command, fresh(), [
        {
          record: { ...project, status: "active", version: 2, requiredTaskIds: [] },
          expectedVersion: 1,
        },
      ]),
    ).toThrow("IMMUTABLE_BINDING");
  });
  it("rejects empty mutations, extra fields and boolean CAS", () => {
    expect(() => prepareProjectCommit(scope, command, fresh(), [])).toThrow();
    expect(() =>
      prepareProjectCommit(scope, command, fresh(), [{ ...activate()[0], approved: true }]),
    ).toThrow();
    expect(() =>
      prepareProjectCommit(scope, command, fresh(), [{ ...activate()[0], expectedVersion: true }]),
    ).toThrow();
  });
  it.each([0, 2, 1.5, Number.NaN])("requires version one on create, not %s", (version) => {
    expect(() => assertInitialRecord({ ...task, version })).toThrow();
  });
  it("cannot import a precompleted task or approved grant via ordinary create", () => {
    expect(() => assertInitialRecord({ ...task, status: "completed" })).toThrow(
      "INVALID_INITIAL_STATE",
    );
    expect(() => assertInitialRecord({ ...approved, updatedAt: 100, decidedAt: 100 })).toThrow(
      "INVALID_INITIAL_STATE",
    );
  });
  it.each(["providerJobId", "startedAt", "resultSha256", "subjectSha256", "errorCode"])(
    "queued creation cannot carry prior outcome %s",
    (field) => {
      const value =
        field === "startedAt" ? 100 : field.endsWith("Sha256") ? "b".repeat(64) : "receipt";
      expect(() => assertInitialRecord({ ...queued, [field]: value })).toThrow(
        "INITIAL_EXECUTION_HAS_OUTCOME",
      );
    },
  );
  it("permits a clean queued execution without pretending it ran", () => {
    expect(assertInitialRecord(queued)).toEqual(queued);
    expect(
      prepareProjectCommit(scope, command, fresh(), [{ record: queued, expectedVersion: null }]),
    ).toHaveLength(3);
  });
  it("prepares exact expiry-bound approval consumption without changing input", () => {
    const before = structuredClone(approved);
    const result = prepareApprovalConsumption(scope, approved, 1, binding, 150);
    expect(result.record.status).toBe("consumed");
    expect(result.record.version).toBe(2);
    expect(result.record.consumedByExecutionId).toBe("execution");
    expect(approved).toEqual(before);
  });
  it("cannot consume after expiry, revocation, changed binding or stale version", () => {
    expect(() => prepareApprovalConsumption(scope, approved, 1, binding, 200)).toThrow();
    expect(() =>
      prepareApprovalConsumption(scope, { ...approved, status: "revoked" }, 1, binding, 150),
    ).toThrow();
    expect(() =>
      prepareApprovalConsumption(scope, approved, 1, { ...binding, action: "other" }, 150),
    ).toThrow();
    expect(() => prepareApprovalConsumption(scope, approved, 2, binding, 150)).toThrow(
      "VERSION_CONFLICT",
    );
  });
  it("cannot reuse the consumed record as a second approval", () => {
    const used = prepareApprovalConsumption(scope, approved, 1, binding, 150).record;
    expect(() => prepareApprovalConsumption(scope, used, 2, binding, 151)).toThrow(
      "APPROVAL_UNUSABLE",
    );
  });
});

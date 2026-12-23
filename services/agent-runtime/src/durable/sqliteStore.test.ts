import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type {
  ApprovalBinding,
  DurableRecord,
  Execution,
  Task,
} from "@orbaagent/shared/durable-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteProjectStore } from "./sqliteStore.js";
const scope = { tenantId: "tenant-a", userId: "alice" };
const hash = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
let root: string;
let file: string;
let epoch: number;
let now: number;
let store: SqliteProjectStore;
const command = (id: string, principal = scope) => ({
  ...principal,
  projectId: "project",
  idempotencyKey: id,
  requestSha256: hash(id),
});
const binding = (): ApprovalBinding => ({
  ...scope,
  projectId: "project",
  taskId: "task",
  executionId: "execute",
  tool: "github",
  action: "create_pr",
  targetId: "repo",
  targetVersion: 1,
  argumentsSha256: hash("args"),
  policyVersion: "policy-1",
});
const records = (): DurableRecord[] => {
  const base = {
    ...scope,
    schemaVersion: 1 as const,
    version: 1,
    createdAt: epoch,
    updatedAt: epoch,
  };
  return [
    {
      ...base,
      kind: "project",
      id: "project",
      title: "Persistent outcome",
      status: "draft",
      taskIds: ["task"],
      requiredTaskIds: ["task"],
    },
    {
      ...base,
      kind: "task",
      id: "task",
      projectId: "project",
      specVersion: 1,
      status: "pending",
      criteria: [{ id: "verify", description: "Acceptance check", kind: "check", required: true }],
      evidence: [],
    },
    {
      ...base,
      kind: "execution",
      id: "execute",
      projectId: "project",
      taskId: "task",
      taskSpecVersion: 1,
      operation: "execute",
      status: "queued",
      idempotencyKey: "execute-once",
      requestSha256: hash("args"),
      attempt: 1,
      verifiedArtifactIds: [],
    },
    {
      ...base,
      kind: "approval",
      id: "approval",
      binding: binding(),
      status: "pending",
      requestedBy: "alice",
      expiresAt: epoch + 100000,
    },
  ];
};
const options = () => ({ scope, authorize: () => true, clock: () => now });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orba-durable-"));
  file = join(root, "projects.sqlite");
  epoch = Date.now() - 10000;
  now = epoch + 1000;
  store = SqliteProjectStore.createIsolated(file, options());
});
afterEach(async () => {
  try {
    store.close();
  } catch {}
  await rm(root, { recursive: true, force: true });
});
async function seed() {
  await store.commit(
    command("create"),
    records().map((record) => ({ record, expectedVersion: null })),
  );
}
async function active() {
  await seed();
  const old = (await store.load(scope, "project"))!;
  const updates = old
    .filter((r) => r.kind === "project" || r.kind === "task")
    .map((record) => ({
      record: {
        ...record,
        status: record.kind === "project" ? "active" : "running",
        version: 2,
        updatedAt: now,
      } as DurableRecord,
      expectedVersion: 1,
    }));
  await store.commit(command("activate"), updates);
  await store.decideApproval(command("approve"), "approval", 1, "approved");
}
function child(action: string, extra: object = {}) {
  const url = pathToFileURL(
    join(process.cwd(), "services/agent-runtime/dist/durable/sqliteStore.js"),
  ).href;
  const script = `import {SqliteProjectStore} from ${JSON.stringify(url)};
 const input=JSON.parse(await new Promise(resolve=>{let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>resolve(s));}));
 const store=SqliteProjectStore.openExisting(input.file,{scope:input.scope,authorize:()=>true,clock:input.action==='crash-write'?()=>{process.kill(process.pid,'SIGKILL');return Date.now();}:Date.now});
 try {let result;
 if(input.action==='load')result=await store.load(input.scope,'project');
 if(input.action==='consume')result=await store.consumeApproval(input.command,'approval',2,input.binding);
 if(input.action==='update'||input.action==='crash-write')result=await store.commit(input.command,input.mutations);
 if(input.action==='claim'||input.action==='crash-claim')result=await store.claimNextDispatch(input.scope,'project',input.worker,20);
 if(input.action==='crash-claim'){process.stdout.write(JSON.stringify({ok:true,result}),()=>process.kill(process.pid,'SIGKILL'));}
 else{store.close();console.log(JSON.stringify({ok:true,result}));}
 }catch(e){console.log(JSON.stringify({ok:false,error:e.message}));store.close();}`;
  return new Promise<{ ok?: boolean; result?: any; error?: string; signal: string | null }>(
    (resolve, reject) => {
      const proc = spawn(process.execPath, ["--input-type=module", "-e", script], {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      proc.stdout.on("data", (c) => {
        out += c;
      });
      proc.stderr.on("data", (c) => {
        err += c;
      });
      proc.on("error", reject);
      proc.on("close", (code, signal) => {
        if (!out && signal === "SIGKILL") resolve({ signal });
        else if (code !== 0 && !out) reject(new Error(err));
        else resolve({ ...JSON.parse(out), signal });
      });
      proc.stdin.end(JSON.stringify({ file, scope, action, ...extra }));
    },
  );
}
describe("real isolated SQLite persistence and transactions", () => {
  it("persists the complete project across close, reopen and a separate process", async () => {
    await seed();
    const first = await store.load(scope, "project");
    store.close();
    store = SqliteProjectStore.openExisting(file, options());
    expect(await store.load(scope, "project")).toEqual(first);
    const result = await child("load");
    expect(result.ok).toBe(true);
    expect(result.result).toEqual(first);
  });
  it("atomically records idempotent receipts and rejects payload substitution", async () => {
    const mutations = records().map((record) => ({ record, expectedVersion: null }));
    const first = await store.commit(command("once"), mutations);
    store.close();
    store = SqliteProjectStore.openExisting(file, options());
    expect(await store.commit(command("once"), mutations)).toEqual({ ...first, replayed: true });
    const changed = structuredClone(mutations);
    (changed[1].record as Task).criteria[0].description = "substitute";
    await expect(store.commit(command("once"), changed)).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    expect(await store.auditLog(scope, "project")).toHaveLength(1);
  });
  it("rolls back records, project envelope, audit and receipt when a real SQL trigger aborts", async () => {
    const db = new DatabaseSync(file);
    db.exec(
      "CREATE TRIGGER reject_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'injected SQL failure'); END;",
    );
    await expect(seed()).rejects.toThrow("injected SQL failure");
    for (const table of ["projects", "records", "receipts", "audit"])
      expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n).toBe(0);
    db.exec("DROP TRIGGER reject_audit");
    db.close();
    await seed();
    expect(await store.load(scope, "project")).toHaveLength(4);
  });
  it("recovers uncommitted writes after an actual process kill", async () => {
    await active();
    const task = (await store.load(scope, "project"))!.find((r) => r.id === "task")!;
    const mutations = [
      {
        record: { ...task, status: "blocked", version: 3, updatedAt: Date.now() },
        expectedVersion: 2,
      },
    ];
    const result = await child("crash-write", { command: command("crash"), mutations });
    expect(result.signal).toBe("SIGKILL");
    expect((await store.load(scope, "project"))!.find((r) => r.id === "task")?.version).toBe(2);
    await expect(store.commit(command("crash"), mutations as any)).resolves.toMatchObject({
      replayed: false,
    });
  });
  it("allows only one concurrent CAS writer in separate processes", async () => {
    await active();
    const task = (await store.load(scope, "project"))!.find((r) => r.id === "task")!;
    const mutations = [
      {
        record: { ...task, status: "blocked", version: 3, updatedAt: Date.now() },
        expectedVersion: 2,
      },
    ];
    const results = await Promise.all([
      child("update", { command: command("writer-1"), mutations }),
      child("update", { command: command("writer-2"), mutations }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)?.error).toContain("VERSION_CONFLICT");
  });
  it.each([
    { tenantId: "tenant-b", userId: "alice" },
    { tenantId: "tenant-a", userId: "bob" },
  ])("isolates colliding IDs for %j", async (other) => {
    await seed();
    const foreign = SqliteProjectStore.openExisting(file, { scope: other, authorize: () => true });
    try {
      expect(await foreign.load(other, "project")).toBeNull();
      await expect(store.load(other, "project")).rejects.toThrow("NOT_FOUND");
      await expect(store.commit(command("forged", other), [])).rejects.toThrow("NOT_FOUND");
      const foreignRecords = records().map((r) => ({
        ...r,
        ...other,
        ...(r.kind === "approval"
          ? { requestedBy: other.userId, binding: { ...r.binding, ...other } }
          : {}),
      }));
      await foreign.commit(
        command("create", other),
        foreignRecords.map((record) => ({ record, expectedVersion: null })),
      );
      expect(await foreign.load(other, "project")).toHaveLength(4);
      expect(
        (await store.load(scope, "project"))!.every(
          (r) => r.tenantId === scope.tenantId && r.userId === scope.userId,
        ),
      ).toBe(true);
    } finally {
      foreign.close();
    }
  });
  it("enforces scoped foreign keys and JSON identity constraints at SQL level", () => {
    const db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys=ON");
    expect(() =>
      db
        .prepare("INSERT INTO records VALUES(?,?,?,?,?,?,?)")
        .run("t", "u", "missing", "x", "task", 1, "{}"),
    ).toThrow();
    db.exec("INSERT INTO projects VALUES('t','u','p')");
    expect(() =>
      db
        .prepare("INSERT INTO records VALUES(?,?,?,?,?,?,?)")
        .run("t", "u", "p", "x", "task", 1, "{}"),
    ).toThrow();
    db.close();
  });
  it("does not initialize over an existing file or migrate an unrelated database", async () => {
    await expect(writeFile(join(root, "existing"), "keep")).resolves.toBeUndefined();
    const path = join(root, "existing");
    expect(() => SqliteProjectStore.createIsolated(path, options())).toThrow();
    expect((await readFile(path)).toString()).toBe("keep");
    const unrelated = join(root, "unrelated.sqlite");
    const db = new DatabaseSync(unrelated);
    db.exec("CREATE TABLE original(value TEXT)");
    db.close();
    const before = await readFile(unrelated);
    expect(() => SqliteProjectStore.openExisting(unrelated, options())).toThrow(
      "UNSUPPORTED_DATABASE",
    );
    expect(await readFile(unrelated)).toEqual(before);
  });
  it("rejects a database symlink", async () => {
    await symlink(file, join(root, "link.sqlite"));
    expect(() => SqliteProjectStore.openExisting(join(root, "link.sqlite"), options())).toThrow(
      "REGULAR_DATABASE",
    );
  });
  it("fails closed when live policy denies or returns a promise", async () => {
    await seed();
    const denied = SqliteProjectStore.openExisting(file, { scope, authorize: () => false });
    try {
      await expect(denied.load(scope, "project")).rejects.toThrow("POLICY_DENIED");
    } finally {
      denied.close();
    }
    const invalid = SqliteProjectStore.openExisting(file, {
      scope,
      authorize: (() => Promise.resolve(true)) as any,
    });
    try {
      await expect(invalid.commit(command("bad"), [])).rejects.toThrow("POLICY_DENIED");
    } finally {
      invalid.close();
    }
  });
  it("does not allow the generic commit path to grant approval", async () => {
    await seed();
    const before = (await store.load(scope, "project"))!.find((r) => r.kind === "approval")!;
    await expect(
      store.commit(command("bypass"), [
        {
          record: {
            ...before,
            status: "approved",
            version: 2,
            updatedAt: now,
            decidedAt: now,
            decidedBy: "forged",
          } as any,
          expectedVersion: 1,
        },
      ]),
    ).rejects.toThrow("USE_SERVER_APPROVAL_METHOD");
  });
});
describe("atomic approval and durable dispatch recovery", () => {
  it("consumes once and persists one dispatch intent across restart and exact replay", async () => {
    await active();
    const result = await store.consumeApproval(command("consume"), "approval", 2, binding());
    store.close();
    store = SqliteProjectStore.openExisting(file, options());
    expect(await store.consumeApproval(command("consume"), "approval", 2, binding())).toEqual({
      ...result,
      replayed: true,
    });
    expect(await store.listDispatches(scope, "project")).toHaveLength(1);
    await expect(
      store.consumeApproval(command("second"), "approval", 2, binding()),
    ).rejects.toThrow("APPROVAL_UNUSABLE");
  });
  it("has only one successful concurrent consumer", async () => {
    await active();
    const results = await Promise.all([
      child("consume", { command: command("c1"), binding: binding() }),
      child("consume", { command: command("c2"), binding: binding() }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await store.listDispatches(scope, "project")).toHaveLength(1);
  });
  it("rolls back approval and outbox together on SQL failure", async () => {
    await active();
    const db = new DatabaseSync(file);
    db.exec(
      "CREATE TRIGGER reject_consume BEFORE INSERT ON audit WHEN NEW.operation='consume_approval' BEGIN SELECT RAISE(ABORT,'reject consume'); END;",
    );
    await expect(
      store.consumeApproval(command("consume"), "approval", 2, binding()),
    ).rejects.toThrow("reject consume");
    expect((await store.load(scope, "project"))!.find((r) => r.id === "approval")?.status).toBe(
      "approved",
    );
    expect(await store.listDispatches(scope, "project")).toHaveLength(0);
    db.exec("DROP TRIGGER reject_consume");
    db.close();
    await store.consumeApproval(command("consume"), "approval", 2, binding());
  });
  it("checks expiry, live policy and exact bindings before consumption", async () => {
    await active();
    await expect(
      store.consumeApproval(command("bad-binding"), "approval", 2, {
        ...binding(),
        argumentsSha256: hash("changed"),
      }),
    ).rejects.toThrow("BINDING_MISMATCH");
    now = epoch + 100001;
    await expect(
      store.consumeApproval(command("expired"), "approval", 2, binding()),
    ).rejects.toThrow("APPROVAL_UNUSABLE");
    expect(await store.listDispatches(scope, "project")).toHaveLength(0);
  });
  it("atomically claims once across two worker processes", async () => {
    await active();
    await store.consumeApproval(command("consume"), "approval", 2, binding());
    const results = await Promise.all([
      child("claim", { worker: "one" }),
      child("claim", { worker: "two" }),
    ]);
    expect(results.filter((r) => r.result)).toHaveLength(1);
    expect((await store.listDispatches(scope, "project"))[0].leaseToken).toBeNull();
  });
  it("recovers killed claimant as unknown without blind replay", async () => {
    await active();
    await store.consumeApproval(command("consume"), "approval", 2, binding());
    const result = await child("crash-claim", { worker: "crashed" });
    expect(result.signal).toBe("SIGKILL");
    now = epoch + 90000;
    store.close();
    store = SqliteProjectStore.openExisting(file, options());
    expect(await store.recoverExpiredClaims(scope, "project")).toBe(1);
    expect((await store.listDispatches(scope, "project"))[0].status).toBe("unknown");
    expect((await store.load(scope, "project"))!.find((r) => r.id === "execute")?.status).toBe(
      "unknown",
    );
    expect(await store.claimNextDispatch(scope, "project", "replacement")).toBeNull();
    await expect(
      store.acknowledgeDispatch(scope, result.result.id, result.result.leaseToken, "late-receipt"),
    ).rejects.toThrow("UNCERTAIN");
  });
  it("binds provider receipt to a live fenced claim and rejects substitution", async () => {
    await active();
    await store.consumeApproval(command("consume"), "approval", 2, binding());
    const claim = (await store.claimNextDispatch(scope, "project", "worker"))!;
    await expect(store.acknowledgeDispatch(scope, claim.id, "wrong", "provider-1")).rejects.toThrow(
      "LEASE_MISMATCH",
    );
    const result = await store.acknowledgeDispatch(
      scope,
      claim.id,
      claim.leaseToken!,
      "provider-1",
    );
    expect(result.status).toBe("submitted");
    expect(
      await store.acknowledgeDispatch(scope, claim.id, claim.leaseToken!, "provider-1"),
    ).toEqual(result);
    await expect(
      store.acknowledgeDispatch(scope, claim.id, claim.leaseToken!, "provider-2"),
    ).rejects.toThrow("RECEIPT_CONFLICT");
    const execution = (await store.load(scope, "project"))!.find(
      (r) => r.id === "execute",
    ) as Execution;
    expect(execution.providerJobId).toBe("provider-1");
    expect(execution.status).toBe("running");
  });
});

describe("dispatch preconditions remain live after approval", () => {
  it("denies dispatch after a task was cancelled", async () => {
    await active();
    await store.consumeApproval(command("consume"), "approval", 2, binding());
    const task = (await store.load(scope, "project"))!.find((r) => r.id === "task")!;
    await store.commit(command("cancel-task"), [
      {
        record: { ...task, version: 3, status: "cancelled", updatedAt: now } as DurableRecord,
        expectedVersion: 2,
      },
    ]);
    await expect(store.claimNextDispatch(scope, "project", "worker")).rejects.toThrow(
      "DISPATCH_STATE_NOT_ACTIVE",
    );
    expect((await store.listDispatches(scope, "project"))[0].status).toBe("pending");
  });
  it("rechecks server policy at dispatch instead of trusting consumed approval", async () => {
    await active();
    await store.consumeApproval(command("consume"), "approval", 2, binding());
    const denied = SqliteProjectStore.openExisting(file, {
      scope,
      authorize: (request) => request.operation !== "dispatch",
      clock: () => now,
    });
    try {
      await expect(denied.claimNextDispatch(scope, "project", "worker")).rejects.toThrow(
        "POLICY_DENIED",
      );
    } finally {
      denied.close();
    }
    expect((await store.listDispatches(scope, "project"))[0].status).toBe("pending");
  });
  it("does not expose or acknowledge another principal's dispatch intent", async () => {
    await active();
    const intent = await store.consumeApproval(command("consume"), "approval", 2, binding());
    const other = { tenantId: "tenant-a", userId: "bob" };
    const foreign = SqliteProjectStore.openExisting(file, { scope: other, authorize: () => true });
    try {
      expect(await foreign.listDispatches(other, "project")).toEqual([]);
      await expect(
        foreign.acknowledgeDispatch(other, intent.dispatchIntentId, "fake", "receipt"),
      ).rejects.toThrow("NOT_FOUND");
    } finally {
      foreign.close();
    }
  });
});

describe("receipt-bound provider reconciliation on real SQLite", () => {
  const observe = (status: "running" | "succeeded" | "failed" | "cancelled" | "unknown") => ({
    providerJobId: "provider-1",
    requestSha256: hash("args"),
    status,
    evidenceSha256: hash({ status }),
  });
  async function submitted() {
    await active();
    const intent = await store.consumeApproval(command("consume"), "approval", 2, binding());
    const claim = (await store.claimNextDispatch(scope, "project", "worker"))!;
    await store.acknowledgeDispatch(scope, claim.id, claim.leaseToken!, "provider-1");
    return intent.dispatchIntentId;
  }
  async function version() {
    return (await store.load(scope, "project"))!.find((r) => r.id === "execute")!.version;
  }
  it("recovers a known provider job after restart without creating another intent", async () => {
    const id = await submitted();
    await store.reconcileProvider(command("uncertain"), id, await version(), observe("unknown"));
    store.close();
    store = SqliteProjectStore.openExisting(file, options());
    await store.reconcileProvider(command("found"), id, await version(), observe("succeeded"));
    const graph = (await store.load(scope, "project"))!;
    expect(graph.find((r) => r.id === "execute")?.status).toBe("succeeded");
    expect(graph.find((r) => r.id === "task")?.status).toBe("running");
    expect(graph.find((r) => r.kind === "project")?.status).toBe("active");
    expect(await store.listDispatches(scope, "project")).toHaveLength(1);
    expect(await store.claimNextDispatch(scope, "project", "retry")).toBeNull();
  });
  it("fences stale polls after a fresh same-state observation", async () => {
    const id = await submitted();
    const v = await version();
    await store.reconcileProvider(command("fresh-running"), id, v, observe("running"));
    expect(await version()).toBe(v + 1);
    await expect(
      store.reconcileProvider(command("old-unknown"), id, v, observe("unknown")),
    ).rejects.toThrow("VERSION_CONFLICT");
  });
  it("retains the original execution start when a known job resumes", async () => {
    const id = await submitted();
    const started = (
      (await store.load(scope, "project"))!.find((r) => r.id === "execute") as Execution
    ).startedAt;
    await store.reconcileProvider(command("unknown"), id, await version(), observe("unknown"));
    now += 100;
    await store.reconcileProvider(command("running"), id, await version(), observe("running"));
    expect(
      ((await store.load(scope, "project"))!.find((r) => r.id === "execute") as Execution)
        .startedAt,
    ).toBe(started);
  });
  it("makes observations idempotent and rejects changed replay payloads", async () => {
    const id = await submitted();
    const v = await version();
    const first = await store.reconcileProvider(command("done"), id, v, observe("succeeded"));
    store.close();
    store = SqliteProjectStore.openExisting(file, options());
    expect(await store.reconcileProvider(command("done"), id, v, observe("succeeded"))).toEqual({
      ...first,
      replayed: true,
    });
    await expect(
      store.reconcileProvider(command("done"), id, v, observe("failed")),
    ).rejects.toThrow("IDEMPOTENCY_CONFLICT");
  });
  it("rejects wrong receipts, input hashes and stale revisions", async () => {
    const id = await submitted();
    const v = await version();
    await expect(
      store.reconcileProvider(command("bad-id"), id, v, {
        ...observe("succeeded"),
        providerJobId: "foreign",
      }),
    ).rejects.toThrow("PROVIDER_RECEIPT");
    await expect(
      store.reconcileProvider(command("bad-input"), id, v, {
        ...observe("succeeded"),
        requestSha256: hash("different"),
      }),
    ).rejects.toThrow("RECEIPT_MISMATCH");
    await store.reconcileProvider(command("done"), id, v, observe("succeeded"));
    await expect(
      store.reconcileProvider(command("stale"), id, v, observe("running")),
    ).rejects.toThrow("VERSION_CONFLICT");
    await expect(
      store.reconcileProvider(command("downgrade"), id, await version(), observe("running")),
    ).rejects.toThrow("TERMINAL_PROVIDER_CONFLICT");
  });
  it("does not adopt a guessed provider receipt for an uncertain submission", async () => {
    await active();
    const intent = await store.consumeApproval(command("consume"), "approval", 2, binding());
    await store.claimNextDispatch(scope, "project", "lost", 1);
    now += 10;
    await store.recoverExpiredClaims(scope, "project");
    await expect(
      store.reconcileProvider(
        command("guess"),
        intent.dispatchIntentId,
        await version(),
        observe("succeeded"),
      ),
    ).rejects.toThrow("UNBOUND_OR_WRONG_PROVIDER_RECEIPT");
  });
  it("rolls back execution, intent, audit and observation receipt together", async () => {
    const id = await submitted();
    const v = await version();
    const db = new DatabaseSync(file);
    db.exec(
      "CREATE TRIGGER reject_observation BEFORE INSERT ON audit WHEN NEW.operation='provider_observation_succeeded' BEGIN SELECT RAISE(ABORT,'reconcile fault'); END;",
    );
    await expect(
      store.reconcileProvider(command("finish"), id, v, observe("succeeded")),
    ).rejects.toThrow("reconcile fault");
    expect(await version()).toBe(v);
    db.exec("DROP TRIGGER reject_observation");
    db.close();
    await expect(
      store.reconcileProvider(command("finish"), id, v, observe("succeeded")),
    ).resolves.toMatchObject({ replayed: false });
  });
  it("preserves cancellation request until termination is actually confirmed", async () => {
    const id = await submitted();
    const before = (await store.load(scope, "project"))!.find((r) => r.id === "execute")!;
    await store.commit(command("cancel-request"), [
      {
        record: {
          ...before,
          status: "cancel_requested",
          version: before.version + 1,
          updatedAt: now,
        } as Execution,
        expectedVersion: before.version,
      },
    ]);
    await expect(
      store.reconcileProvider(command("cancel-uncertain"), id, await version(), observe("unknown")),
    ).resolves.toMatchObject({ executionStatus: "cancel_requested" });
    await expect(
      store.reconcileProvider(command("still-running"), id, await version(), observe("running")),
    ).resolves.toMatchObject({ executionStatus: "cancel_requested" });
    await store.reconcileProvider(
      command("cancel-confirmed"),
      id,
      await version(),
      observe("cancelled"),
    );
    expect((await store.load(scope, "project"))!.find((r) => r.id === "execute")?.status).toBe(
      "cancelled",
    );
  });
  it("requires a separate server reconciliation policy and ownership", async () => {
    const id = await submitted();
    const denied = SqliteProjectStore.openExisting(file, {
      scope,
      authorize: (r) => r.operation !== "reconcile",
    });
    try {
      await expect(
        denied.reconcileProvider(command("denied"), id, await version(), observe("succeeded")),
      ).rejects.toThrow("POLICY_DENIED");
    } finally {
      denied.close();
    }
    const other = { tenantId: scope.tenantId, userId: "bob" };
    const foreign = SqliteProjectStore.openExisting(file, { scope: other, authorize: () => true });
    try {
      await expect(
        foreign.reconcileProvider(command("foreign", other), id, 1, observe("succeeded")),
      ).rejects.toThrow("NOT_FOUND");
    } finally {
      foreign.close();
    }
  });
});

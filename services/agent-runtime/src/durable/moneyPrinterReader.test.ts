import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DurableRecord } from "@orbaagent/shared/durable-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MoneyPrinterReader, reconcileMoneyPrinterJob } from "./moneyPrinterReader.js";
import { SqliteProjectStore } from "./sqliteStore.js";
const job = "11111111-2222-4333-8444-555555555555";
const make = () =>
  new MoneyPrinterReader({ baseUrl: "https://mpt.example", apiKey: "test-only-key" });
const response = (
  state: number,
  videos: unknown = [`/tasks/${job}/final-1.mp4`],
  extra: object = {},
) => Response.json({ status: 200, data: { task_id: job, state, progress: 100, videos, ...extra } });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe("reference-protocol MPT reader, no live installation or generation", () => {
  it("does not serialize the provider credential", () => {
    expect(JSON.stringify(make())).not.toContain("test-only-key");
  });
  it("uses only GET and the reviewed x-api-key header", async () => {
    const fetcher = vi.fn(async () => response(4));
    vi.stubGlobal("fetch", fetcher);
    expect((await make().inspectJob(job)).status).toBe("running");
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://mpt.example/api/v1/tasks/${job}`);
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("manual");
    expect(new Headers(init.headers).get("x-api-key")).toBe("test-only-key");
    expect(url).not.toContain("test-only-key");
  });
  it("recognizes provider completion without claiming artifact verification", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(1)),
    );
    const result = await make().inspectJob(job);
    expect(result.status).toBe("succeeded");
    expect(result.artifactPaths).toEqual([`/tasks/${job}/final-1.mp4`]);
    expect(result).not.toHaveProperty("verified");
  });
  it("ignores unrelated publishing metadata when hashing terminal output identity", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(1, undefined, { cross_post_state: "pending" })),
    );
    const first = await make().inspectJob(job);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(1, undefined, { cross_post_state: "complete" })),
    );
    expect((await make().inspectJob(job)).evidenceSha256).toBe(first.evidenceSha256);
  });
  it("does not log or return provider error text or credentials", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(-1, [], { error: "sensitive provider text" })),
    );
    const result = await make().inspectJob(job);
    expect(result.status).toBe("failed");
    expect(JSON.stringify(result)).not.toContain("sensitive");
  });
  it.each([0, 2, 99])("treats unrecognized state %s as unknown", async (state) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(state)),
    );
    expect((await make().inspectJob(job)).status).toBe("unknown");
  });
  it.each([302, 401, 403, 404, 429, 500])(
    "does not treat HTTP %s as terminal job failure or follow redirects",
    async (status) => {
      const f = vi.fn(
        async () =>
          new Response("provider text", { status, headers: { location: "https://evil.example" } }),
      );
      vi.stubGlobal("fetch", f);
      expect((await make().inspectJob(job)).status).toBe("unknown");
      expect(f).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    [],
    null,
    ["/tasks/another/final.mp4"],
    ["https://evil.example/video.mp4"],
    [`/tasks/${job}/../secret.mp4`],
    [`/tasks/${job}/%252e%252e`],
    [`/tasks/${job}/final.mp4?key=secret`],
  ])("rejects missing or unsafe artifacts %j", async (videos) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(1, videos)),
    );
    expect((await make().inspectJob(job)).status).toBe("unknown");
  });
  it("requires the exact job identity and numeric state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(1, undefined, { task_id: "other" })),
    );
    expect((await make().inspectJob(job)).status).toBe("unknown");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(1, undefined, { state: "1" })),
    );
    expect((await make().inspectJob(job)).status).toBe("unknown");
  });
  it("bounds response bytes and rejects malformed JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("x".repeat(66000))),
    );
    expect((await make().inspectJob(job)).reason).toBe("RESPONSE_TOO_LARGE");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not json")),
    );
    expect((await make().inspectJob(job)).reason).toBe("INVALID_JSON");
  });
  it("treats transport uncertainty as unknown, without retry", async () => {
    const f = vi.fn(async () => {
      throw new Error("network timeout");
    });
    vi.stubGlobal("fetch", f);
    expect((await make().inspectJob(job)).status).toBe("unknown");
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("rejects unsafe transport, URL credentials and malformed IDs before requests", async () => {
    for (const baseUrl of [
      "http://public.example",
      "https://user:pass@mpt.example",
      "https://mpt.example/?token=secret",
    ])
      expect(() => new MoneyPrinterReader({ baseUrl })).toThrow();
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    await expect(make().inspectJob("../other")).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();
  });
});
describe("MPT reader linked to actual receipt-bound SQLite", () => {
  it("reconciles a fixture response after restart, with ownership/policy checks before network", async () => {
    const root = await mkdtemp(join(tmpdir(), "orba-mpt-reader-"));
    const file = join(root, "project.sqlite");
    const scope = { tenantId: "tenant", userId: "alice" };
    const reader = make();
    const hash = (v: string) => createHash("sha256").update(v).digest("hex");
    const epoch = Date.now() - 1000;
    const base = {
      ...scope,
      schemaVersion: 1 as const,
      version: 1,
      createdAt: epoch,
      updatedAt: epoch,
    };
    const binding = {
      ...scope,
      projectId: "p",
      taskId: "t",
      executionId: "e",
      tool: "moneyprinterturbo",
      action: "render",
      targetId: reader.instanceKey,
      targetVersion: 1,
      argumentsSha256: hash("args"),
      policyVersion: "p1",
    };
    const cmd = (id: string) => ({
      ...scope,
      projectId: "p",
      idempotencyKey: id,
      requestSha256: hash(id),
    });
    const records: DurableRecord[] = [
      {
        ...base,
        kind: "project",
        id: "p",
        title: "Controlled test fixture",
        status: "draft",
        taskIds: ["t"],
        requiredTaskIds: ["t"],
      },
      {
        ...base,
        kind: "task",
        id: "t",
        projectId: "p",
        specVersion: 1,
        status: "pending",
        criteria: [
          { id: "video", description: "Verified video required", kind: "artifact", required: true },
        ],
        evidence: [],
      },
      {
        ...base,
        kind: "execution",
        id: "e",
        projectId: "p",
        taskId: "t",
        taskSpecVersion: 1,
        operation: "execute",
        status: "queued",
        idempotencyKey: "job",
        requestSha256: hash("args"),
        attempt: 1,
        verifiedArtifactIds: [],
      },
      {
        ...base,
        kind: "approval",
        id: "a",
        binding,
        status: "pending",
        requestedBy: "alice",
        expiresAt: Date.now() + 60000,
      },
    ];
    let store = SqliteProjectStore.createIsolated(file, { scope, authorize: () => true });
    try {
      await store.commit(
        cmd("create"),
        records.map((record) => ({ record, expectedVersion: null })),
      );
      await store.commit(
        cmd("activate"),
        records
          .filter((r) => r.kind === "project" || r.kind === "task")
          .map((record) => ({
            record: {
              ...record,
              version: 2,
              updatedAt: Date.now(),
              status: record.kind === "project" ? "active" : "running",
            } as DurableRecord,
            expectedVersion: 1,
          })),
      );
      await store.decideApproval(cmd("approve"), "a", 1, "approved");
      const intent = await store.consumeApproval(cmd("consume"), "a", 2, binding);
      const claim = (await store.claimNextDispatch(scope, "p", "test-worker"))!;
      await store.acknowledgeDispatch(scope, claim.id, claim.leaseToken!, job);
      store.close();
      store = SqliteProjectStore.openExisting(file, { scope, authorize: () => true });
      const f = vi.fn(async () => response(1));
      vi.stubGlobal("fetch", f);
      const result = await reconcileMoneyPrinterJob(
        store,
        scope,
        cmd("observe"),
        intent.dispatchIntentId,
        reader,
      );
      expect(result.artifactVerificationRequired).toBe(true);
      expect((await store.load(scope, "p"))!.find((r) => r.id === "e")?.status).toBe("succeeded");
      expect((await store.load(scope, "p"))!.find((r) => r.id === "t")?.status).toBe("running");
      expect(
        (
          await reconcileMoneyPrinterJob(
            store,
            scope,
            cmd("observe"),
            intent.dispatchIntentId,
            reader,
          )
        ).replayed,
      ).toBe(true);
      const denied = SqliteProjectStore.openExisting(file, {
        scope,
        authorize: (r) => r.operation !== "reconcile",
      });
      try {
        const count = f.mock.calls.length;
        await expect(
          reconcileMoneyPrinterJob(denied, scope, cmd("denied"), intent.dispatchIntentId, reader),
        ).rejects.toThrow("POLICY_DENIED");
        expect(f).toHaveBeenCalledTimes(count);
      } finally {
        denied.close();
      }
      const count = f.mock.calls.length;
      await expect(
        reconcileMoneyPrinterJob(
          store,
          { ...scope, userId: "bob" },
          { ...cmd("foreign"), userId: "bob" },
          intent.dispatchIntentId,
          reader,
        ),
      ).rejects.toThrow("NOT_FOUND");
      expect(f).toHaveBeenCalledTimes(count);
      expect(
        f.mock.calls.every(
          (args) => (args as unknown as [unknown, RequestInit])[1].method === "GET",
        ),
      ).toBe(true);
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

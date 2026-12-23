import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpToken } from "@/lib/auth/mcp-token";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import type { DurableRecord, PrincipalScope } from "@orbaagent/shared/durable-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
import { POST as mcp } from "../mcp/route";
import { GET as detail } from "./[projectId]/route";
import { GET } from "./route";
let root: string;
let file: string;
const owner = { tenantId: "tenant-a", userId: "alice" };
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const request = (key = "alice", query = "") =>
  new Request(`https://orbaagent.dev/api/projects${query}`, {
    headers: { authorization: `Bearer ${key}` },
  });
async function seed(scope: PrincipalScope, id: string, title: string) {
  const store = SqliteProjectStore.openExisting(file, { scope, authorize: () => true });
  try {
    await store.commit(
      { ...scope, projectId: id, idempotencyKey: "create", requestSha256: hash(id) },
      [
        {
          record: {
            ...scope,
            schemaVersion: 1,
            version: 1,
            createdAt: 10,
            updatedAt: 10,
            kind: "project",
            id,
            title,
            status: "draft",
            taskIds: [],
            requiredTaskIds: [],
          },
          expectedVersion: null,
        },
      ],
    );
  } finally {
    store.close();
  }
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orba-project-api-"));
  file = join(root, "projects.sqlite");
  SqliteProjectStore.createIsolated(file, { scope: owner, authorize: () => true }).close();
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
  vi.stubEnv("ORBA_PROJECT_DB_FILE", file);
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({
      [hash("alice")]: owner,
      [hash("bob")]: { tenantId: "tenant-a", userId: "bob" },
      [hash("other")]: { tenantId: "tenant-b", userId: "alice" },
    }),
  );
  await seed(owner, "alice-project", "Private Alice outcome");
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
describe("durable Projects HTTP reads", () => {
  it.each([false, true])(
    "keeps project reads owner-only with a chat credential set to %s",
    async (chat) => {
      vi.stubEnv("ORBA_SESSION_SECRET", "fixture-signing-key-with-at-least-thirty-two-characters");
      const token = createMcpToken(owner, chat)?.token;
      expect(token).toBeTruthy();
      await seed({ tenantId: "tenant-a", userId: "bob" }, "bob-project", "Bob outcome");
      const send = (method: string, params?: object, bearer = token) =>
        mcp(
          new Request("https://orbaagent.dev/api/mcp", {
            method: "POST",
            headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          }),
        );
      expect((await (await send("tools/list")).json()).result.tools[0].name).toBe("list_projects");
      const response = await send("tools/call", { name: "list_projects", arguments: { limit: 5 } });
      const payload = JSON.parse((await response.json()).result.content[0].text);
      expect(payload.projects.map((p: { id: string }) => p.id)).toEqual(["alice-project"]);
      expect((await send("tools/list", undefined, "orba_mcp_forged")).status).toBe(401);
      expect((await GET(request(token))).status).toBe(401);
      const spoof = await send("tools/call", {
        name: "list_projects",
        arguments: { userId: "bob" },
      });
      expect((await spoof.json()).error.code).toBe(-32602);
    },
  );
  it("lists only the authenticated principal's projects", async () => {
    await seed({ tenantId: "tenant-a", userId: "bob" }, "bob-project", "Bob outcome");
    expect((await (await GET(request())).json()).projects.map((p: { id: string }) => p.id)).toEqual(
      ["alice-project"],
    );
    expect(
      (await (await GET(request("bob"))).json()).projects.map((p: { id: string }) => p.id),
    ).toEqual(["bob-project"]);
    expect((await (await GET(request("other"))).json()).projects).toEqual([]);
  });
  it("uses no-store and survives independent connection reopen", async () => {
    const response = await GET(request());
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const read = await detail(request(), {
      params: Promise.resolve({ projectId: "alice-project" }),
    });
    expect((await read.json()).project.title).toBe("Private Alice outcome");
  });
  it.each(["bob", "other"])(
    "conceals another principal's known project ID from %s",
    async (key) => {
      const response = await detail(request(key), {
        params: Promise.resolve({ projectId: "alice-project" }),
      });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("Private Alice");
    },
  );
  it("does not take owner identity from query or headers", async () => {
    const req = request("bob", "?tenantId=tenant-a&userId=alice");
    req.headers.set("x-user-id", "alice");
    expect((await (await GET(req)).json()).projects).toEqual([]);
  });
  it.each(["?limit=0", "?limit=101", "?limit=1.5", "?offset=-1", "?offset=10001", "?limit=bad"])(
    "bounds pagination %s",
    async (query) => {
      expect((await GET(request("alice", query))).status).toBe(400);
    },
  );
  it("requires authentication before database access", async () => {
    vi.stubEnv("ORBA_PROJECT_DB_FILE", join(root, "absent.sqlite"));
    expect((await GET(request("bad"))).status).toBe(401);
    expect(
      (await detail(request("bad"), { params: Promise.resolve({ projectId: "alice-project" }) }))
        .status,
    ).toBe(401);
  });
  it("returns unavailable rather than fake empty success when disabled", async () => {
    vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "false");
    expect((await GET(request())).status).toBe(503);
  });
  it("does not create a missing configured database", async () => {
    vi.stubEnv("ORBA_PROJECT_DB_FILE", join(root, "absent.sqlite"));
    expect((await GET(request())).status).toBe(503);
  });
  it("redacts private execution receipts and request digests", async () => {
    const store = SqliteProjectStore.openExisting(file, { scope: owner, authorize: () => true });
    try {
      const base = {
        ...owner,
        schemaVersion: 1 as const,
        version: 1,
        createdAt: 10,
        updatedAt: 10,
      };
      const projectId = "execution-project";
      const records: DurableRecord[] = [
        {
          ...base,
          kind: "project",
          id: projectId,
          title: "Execution outcome",
          status: "draft",
          taskIds: ["task"],
          requiredTaskIds: ["task"],
        },
        {
          ...base,
          kind: "task",
          id: "task",
          projectId,
          status: "pending",
          specVersion: 1,
          criteria: [{ id: "check", kind: "check", required: true, description: "Verify" }],
          evidence: [],
        },
        {
          ...base,
          kind: "execution",
          id: "execution",
          projectId,
          taskId: "task",
          taskSpecVersion: 1,
          operation: "execute",
          status: "queued",
          idempotencyKey: "once",
          requestSha256: hash("private-input"),
          attempt: 1,
          verifiedArtifactIds: [],
        },
      ];
      await store.commit(
        { ...owner, projectId, idempotencyKey: "create", requestSha256: hash("create") },
        records.map((record) => ({ record, expectedVersion: null })),
      );
      await store.commit(
        { ...owner, projectId, idempotencyKey: "run", requestSha256: hash("run") },
        [
          {
            record: {
              ...records[2],
              version: 2,
              status: "running",
              updatedAt: 20,
              startedAt: 20,
              providerJobId: "private-provider-receipt",
            } as DurableRecord,
            expectedVersion: 1,
          },
        ],
      );
      const response = await detail(request(), { params: Promise.resolve({ projectId }) });
      const text = await response.text();
      expect(text).toContain('"status":"running"');
      expect(text).not.toContain("private-provider-receipt");
      expect(text).not.toContain("requestSha256");
      expect(text).not.toContain("leaseToken");
    } finally {
      store.close();
    }
  });
});

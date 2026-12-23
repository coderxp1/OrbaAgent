import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueConnectorJob } from "./connector-jobs";
import {
  getConnectorJobRunLink,
  listConnectorJobRunLinks,
  recordConnectorJobRunLink,
} from "./connector-run-links";
import { managedApps } from "./managed-apps";
import { connectorDataClient } from "./supabase/server";

vi.mock("./managed-apps", async (original) => ({
  ...(await original<typeof import("./managed-apps")>()),
  managedApps: vi.fn(),
}));
vi.mock("./supabase/server", () => ({
  connectorDataClient: vi.fn(),
  supabaseAdminClient: vi.fn(() => {
    throw new Error("The isolated staging worker must not use a live service-role key.");
  }),
}));

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-conn-links-"));
  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", join(dir, "worker-state.sqlite"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const identityA = { tenantId: "tenant-a", userId: "user-a" };
const identityB = { tenantId: "tenant-b", userId: "user-b" };

describe("connector run links", () => {
  it("records, reads back and lists links scoped to the owner", () => {
    expect(
      recordConnectorJobRunLink({
        jobId: "job-1",
        ...identityA,
        conversationId: "conv-1",
        runId: "run-1",
      }),
    ).toBe(true);
    expect(getConnectorJobRunLink("job-1")).toMatchObject({
      jobId: "job-1",
      tenantId: "tenant-a",
      conversationId: "conv-1",
      runId: "run-1",
    });
    expect(listConnectorJobRunLinks(identityA, ["job-1"]).get("job-1")?.runId).toBe("run-1");
    // Another owner's listing never sees the link.
    expect(listConnectorJobRunLinks(identityB, ["job-1"]).size).toBe(0);
  });

  it("records nothing when the caller knows neither run nor conversation", () => {
    expect(recordConnectorJobRunLink({ jobId: "job-2", ...identityA })).toBe(false);
    expect(recordConnectorJobRunLink({ jobId: "job-2", ...identityA, runId: "  " })).toBe(false);
    expect(getConnectorJobRunLink("job-2")).toBeNull();
  });

  it("keeps the first record for a job id (a job is enqueued once)", () => {
    recordConnectorJobRunLink({ jobId: "job-3", ...identityA, runId: "run-first" });
    recordConnectorJobRunLink({ jobId: "job-3", ...identityA, runId: "run-second" });
    expect(getConnectorJobRunLink("job-3")?.runId).toBe("run-first");
  });

  it("bootstraps its table into a worker state database that predates it", () => {
    // The beforeEach env points at a file that does not exist yet;
    // recording creates it with exactly the links table discipline
    // the other worker-state stores use (CREATE TABLE IF NOT EXISTS).
    expect(recordConnectorJobRunLink({ jobId: "job-4", ...identityB, conversationId: "c" })).toBe(
      true,
    );
    expect(getConnectorJobRunLink("job-4")?.tenantId).toBe("tenant-b");
  });
});

describe("enqueue run-context wiring", () => {
  const userId = "eb9da3af-5b34-4c4e-b77c-daebe6f2d89b";
  // Only `entitlements.plan` is consulted by the job gate; the
  // full Entitlements record is resolved server-side in real
  // requests, so the fixture carries the one field under test.
  const identity = {
    tenantId: userId,
    userId,
    source: "supabase" as const,
    entitlements: { plan: "pro" },
  } as unknown as Parameters<typeof enqueueConnectorJob>[0];

  function stubEnqueue(jobId: string) {
    vi.stubEnv("ORBA_CONNECTOR_JOB_WORKER", "true");
    vi.mocked(managedApps).mockReturnValue({
      authorizedRead: async () => ({ operation: "GITHUB_READ", connectionId: "ca_1" }),
    } as unknown as ReturnType<typeof managedApps>);
    vi.mocked(connectorDataClient).mockReturnValue({
      rpc: vi.fn(async () => ({ data: jobId, error: null })),
    } as unknown as ReturnType<typeof connectorDataClient>);
  }

  it("records the run-join key when the enqueueing caller knows the run", async () => {
    stubEnqueue("job-with-context");
    const result = await enqueueConnectorJob(
      identity,
      "github",
      {},
      {
        conversationId: "conv-9",
        runId: "run-9",
      },
    );
    expect(result).toEqual({ id: "job-with-context", status: "queued" });
    expect(getConnectorJobRunLink("job-with-context")).toMatchObject({
      tenantId: userId,
      userId,
      conversationId: "conv-9",
      runId: "run-9",
    });
  });

  it("enqueues exactly as before, with no link, when no context is known", async () => {
    stubEnqueue("job-without-context");
    const result = await enqueueConnectorJob(identity, "github", {});
    expect(result).toEqual({ id: "job-without-context", status: "queued" });
    expect(getConnectorJobRunLink("job-without-context")).toBeNull();
  });
});

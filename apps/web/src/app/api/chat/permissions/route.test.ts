import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRequestIdentity } from "@/lib/auth/guard";
import {
  createPermissionRequest,
  expirePendingPermissionRequests,
  getPermissionRequest,
} from "@/lib/permissions-store";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET, POST } from "./route";

vi.mock("@/lib/auth/guard", () => ({
  authorize: () => null,
  resolveRequestIdentity: vi.fn(),
}));

/**
 * Cycle 115: the decision endpoint must refuse to record a
 * decision against a request that is no longer pending — above
 * all an expired one (its run ended). Before the fix, POST
 * returned 200 and logged "decided" for exactly the click that
 * could no longer take effect (incident perm_b684cd82).
 */

const account = {
  authenticated: true,
  source: "supabase",
  tenantId: "tenant-a",
  userId: "user-a",
  role: "user",
} as const;
const identity = { tenantId: "tenant-a", userId: "user-a" };
const conversationId = "session_1796876932738";

let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-perm-route-"));
  previousDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
  vi.mocked(resolveRequestIdentity).mockResolvedValue({ identity: account, mode: "required" });
});

afterAll(() => {
  if (previousDb === undefined) delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousDb;
  rmSync(dir, { recursive: true, force: true });
});

function decideRequest(requestId: string, decision: string): Request {
  return new Request("https://example.test/api/chat/permissions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId, decision }),
  });
}

function makePending(id: string, summary: string): void {
  createPermissionRequest({
    id,
    identity,
    conversationId,
    tool: "project_run_command",
    summary,
  });
}

describe("POST /api/chat/permissions", () => {
  it("records a decision on a pending request", async () => {
    makePending("perm_route_live", "rm -rf build");
    const res = await POST(decideRequest("perm_route_live", "allow_once"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { request: { status: string; decision: string } };
    expect(body.request.status).toBe("allowed");
    expect(body.request.decision).toBe("allow_once");
  });

  it("rejects a decision on an expired request and records nothing", async () => {
    makePending("perm_route_expired", "rm -rf cache");
    expirePendingPermissionRequests(identity, conversationId);
    const res = await POST(decideRequest("perm_route_expired", "allow_once"));
    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      error: string;
      request: { status: string; decision: string | null };
    };
    expect(body.error).toContain("expired");
    expect(body.request.status).toBe("expired");
    expect(body.request.decision).toBeNull();
    const stored = getPermissionRequest(identity, "perm_route_expired");
    expect(stored?.status).toBe("expired");
    expect(stored?.decision).toBeNull();
  });

  it("rejects a second decision on an already-decided request", async () => {
    makePending("perm_route_decided", "rm -rf dist");
    const first = await POST(decideRequest("perm_route_decided", "deny_once"));
    expect(first.status).toBe(200);
    const second = await POST(decideRequest("perm_route_decided", "allow_once"));
    expect(second.status).toBe(409);
    expect(getPermissionRequest(identity, "perm_route_decided")?.decision).toBe("deny_once");
  });

  it("returns 404 for an unknown request", async () => {
    const res = await POST(decideRequest("perm_route_missing", "allow_once"));
    expect(res.status).toBe(404);
  });
});

describe("GET /api/chat/permissions", () => {
  it("carries the expired state the card renders after a reload", async () => {
    const res = await GET(
      new Request(`https://example.test/api/chat/permissions?c=${conversationId}`),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      requests: Array<{ id: string; status: string }>;
    };
    expect(body.requests.find((r) => r.id === "perm_route_expired")?.status).toBe("expired");
    expect(body.requests.find((r) => r.id === "perm_route_live")?.status).toBe("allowed");
  });
});

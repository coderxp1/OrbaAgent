import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChangeReviewManager } from "@orbaagent/agent-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
import { GET, POST } from "./route";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
afterEach(() => vi.unstubAllEnvs());
const request = (key: string, body?: object) =>
  new Request("https://orbaagent.dev/api/changes/review", {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
describe("M0 authenticated review routes", () => {
  it("does not expose or mutate another user's run in the same tenant", async () => {
    const root = await mkdtemp(join(tmpdir(), "m0-route-review-"));
    const id = `owned-${Date.now()}`;
    vi.stubEnv("ORBA_AUTH_MODE", "required");
    vi.stubEnv(
      "ORBA_API_KEYS",
      JSON.stringify({
        [digest("alice")]: { tenantId: "a", userId: "alice" },
        [digest("bob")]: { tenantId: "a", userId: "bob" },
      }),
    );
    const manager = ChangeReviewManager.getInstance();
    try {
      manager.registerRun(id, "a", "alice", root);
      await writeFile(join(root, "file.txt"), "before");
      await manager.captureBaseline(id, root, ["file.txt"]);
      await writeFile(join(root, "file.txt"), "after");
      const [change] = await manager.detectChanges(id, root, "a");
      const own = await GET(request("alice"));
      expect(
        (await own.json()).changes.some((c: { agentRunId: string }) => c.agentRunId === id),
      ).toBe(true);
      const foreign = await GET(request("bob"));
      expect((await foreign.json()).changes).toEqual([]);
      expect(
        (
          await POST(
            request("bob", { action: "reject", agentRunId: id, changeId: change.changeId }),
          )
        ).status,
      ).toBe(404);
      expect((await POST(request("alice", { action: "accept_all" }))).status).toBe(400);
      expect(
        (
          await POST(
            request("alice", { action: "accept", agentRunId: id, changeId: change.changeId }),
          )
        ).status,
      ).toBe(200);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

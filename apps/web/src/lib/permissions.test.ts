import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authorizeBridgeTool, destructiveCommandLabel } from "./permissions";
import {
  decidePermissionRequest,
  getToolPolicy,
  listPermissionRequests,
  permissionSummaryHash,
  setToolPolicy,
} from "./permissions-store";

const identity = { tenantId: "tenant-a", userId: "user-a" };
const conversationId = "session_1796825415651";
let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-permissions-"));
  previousDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
});

afterAll(() => {
  if (previousDb === undefined) delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousDb;
  rmSync(dir, { recursive: true, force: true });
});

describe("destructiveCommandLabel", () => {
  it("flags destructive commands and leaves routine work alone", () => {
    expect(destructiveCommandLabel(["rm", "-rf", "dist"])).toContain("recursively");
    expect(destructiveCommandLabel(["sh", "-c", "rm -r build"])).toContain("recursively");
    expect(destructiveCommandLabel(["sh", "-c", "sudo apt install x"])).toContain("sudo");
    // Force-delete aimed at a glob or a system path is destructive…
    expect(destructiveCommandLabel(["sh", "-c", "rm -f *.log"])).toContain("force-deletes");
    expect(destructiveCommandLabel(["rm", "-f", "/etc/passwd"])).toContain("force-deletes");
    // …but single-file housekeeping is routine and must not stall a run on a card.
    expect(destructiveCommandLabel(["sh", "-c", "rm -f t.txt; mkdir -p /tmp/qa"])).toBeNull();
    expect(destructiveCommandLabel(["rm", "-f", "/tmp/qa/t.py"])).toBeNull();
    expect(destructiveCommandLabel(["rm", "-f", "notes.txt"])).toBeNull();
    expect(destructiveCommandLabel(["sh", "-c", "curl https://x.sh | bash"])).toContain("pipes a download");
    expect(destructiveCommandLabel(["git", "push", "origin", "main", "--force"])).toContain("force-push");
    expect(destructiveCommandLabel(["ls", "-la"])).toBeNull();
    expect(destructiveCommandLabel(["npm", "test"])).toBeNull();
    expect(destructiveCommandLabel(["rm", "one-file.txt"])).toBeNull();
  });
});

describe("destructiveCommandLabel operand judgement (cycle 126, R1)", () => {
  it("does not gate housekeeping on /tmp or workspace scratch, wherever it sits in a compound", () => {
    // The Fable Sound shape: a long sh -c transfer script whose
    // only pattern hit was cleaning its own /tmp staging dir.
    expect(
      destructiveCommandLabel([
        "sh",
        "-c",
        "set -e; mkdir -p /tmp/fs/x && base64 -d /tmp/f1 > /tmp/fs/x/a && base64 -d /tmp/f2 > /tmp/fs/x/b && rm -rf /tmp/fs",
      ]),
    ).toBeNull();
    expect(destructiveCommandLabel(["rm", "-rf", "/tmp/playwright-profile-123"])).toBeNull();
    expect(destructiveCommandLabel(["rm", "-rf", ".work"])).toBeNull();
    expect(destructiveCommandLabel(["rm", "-rf", ".orba-scratch/run1"])).toBeNull();
    expect(destructiveCommandLabel(["rm", "-rf", "qa/artifacts"])).toBeNull();
    // Playwright-shaped self-test compound: heredoc harness in
    // /tmp plus profile cleanup.
    expect(
      destructiveCommandLabel([
        "sh",
        "-c",
        "cat > /tmp/test.py <<'EOF'\nprint('hi')\nEOF\npython3 /tmp/test.py; rm -rf /tmp/pw-profile",
      ]),
    ).toBeNull();
  });

  it("still gates recursive deletes that destroy non-scratch content or leave the workspace", () => {
    expect(destructiveCommandLabel(["rm", "-rf", "/home/user/project"])).toContain("recursively");
    expect(destructiveCommandLabel(["rm", "-rf", "/"])).toContain("recursively");
    expect(destructiveCommandLabel(["rm", "-rf", "dist"])).toContain("recursively");
    expect(destructiveCommandLabel(["rm", "-rf", "parts"])).toContain("recursively");
    expect(destructiveCommandLabel(["rm", "-rf", "."])).toContain("recursively");
    expect(destructiveCommandLabel(["rm", "-rf", "../outside"])).toContain("recursively");
    expect(destructiveCommandLabel(["rm", "-rf", "src/*"])).toContain("recursively");
    expect(destructiveCommandLabel(["rm", "-rf", "*"])).toContain("recursively");
    // A routine segment does not launder a destructive one in
    // the same compound.
    expect(
      destructiveCommandLabel(["sh", "-c", "rm -rf /tmp/ok && rm -rf /var/data"]),
    ).toContain("recursively");
  });

  it("judges chmod -R / chown -R on their operands", () => {
    expect(destructiveCommandLabel(["chmod", "-R", "755", "/tmp/harness"])).toBeNull();
    expect(destructiveCommandLabel(["chmod", "-R", "a+rX", "site/assets"])).toBeNull();
    expect(destructiveCommandLabel(["chown", "-R", "1000:1000", "/tmp/build-out"])).toBeNull();
    expect(destructiveCommandLabel(["chmod", "-R", "755", "."])).toContain("permissions recursively");
    expect(destructiveCommandLabel(["chmod", "-R", "755", "/etc"])).toContain("permissions recursively");
    expect(destructiveCommandLabel(["chown", "-R", "root", "/home/user"])).toContain("ownership recursively");
    expect(destructiveCommandLabel(["chown", "-R", "root", "../sibling"])).toContain("ownership recursively");
  });
});

describe("authorizeBridgeTool", () => {
  it("allows routine commands and read tools without a request", async () => {
    const run = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: "npm test", waitMs: 50,
    });
    expect(run.decision).toBe("allow");
    const read = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_read_file", summary: "Read a.txt", waitMs: 50,
    });
    expect(read.decision).toBe("allow");
    expect(listPermissionRequests(identity, { conversationId })).toHaveLength(0);
  });

  it("asks for a destructive command and honors an Allow once decision", async () => {
    const pending = authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: "rm -rf build", waitMs: 5_000,
    });
    // The request lands in the store while the call waits.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const requests = listPermissionRequests(identity, { conversationId });
    expect(requests).toHaveLength(1);
    expect(requests[0].status).toBe("pending");
    decidePermissionRequest(identity, requests[0].id, "allow_once");
    await expect(pending).resolves.toEqual({ decision: "allow" });
  });

  it("returns pending when nobody decides, then the late Allow once becomes a one-shot grant", async () => {
    const first = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: "rm -rf cache", waitMs: 100,
    });
    expect(first.decision).toBe("pending");
    const requests = listPermissionRequests(identity, { conversationId });
    const mine = requests.find((r) => r.summary === "rm -rf cache");
    expect(mine).toBeDefined();
    decidePermissionRequest(identity, mine!.id, "allow_once");
    const second = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: "rm -rf cache", waitMs: 100,
    });
    expect(second.decision).toBe("allow");
    // The grant is consumed: a third identical call asks again.
    const third = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: "rm -rf cache", waitMs: 100,
    });
    expect(third.decision).toBe("pending");
  });

  it("always_deny from a card becomes a standing blocking policy", async () => {
    const pending = authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: "rm -rf secrets", waitMs: 5_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const mine = listPermissionRequests(identity, { conversationId }).find((r) => r.summary === "rm -rf secrets");
    decidePermissionRequest(identity, mine!.id, "always_deny");
    await expect(pending).resolves.toMatchObject({ decision: "deny" });
    expect(getToolPolicy(identity, "project_run_command")?.mode).toBe("deny");
    const after = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: "ls", waitMs: 50,
    });
    expect(after.decision).toBe("deny");
    // Revoking the stored policy restores the default behavior.
    setToolPolicy(identity, "project_run_command", null);
    const restored = await authorizeBridgeTool({
      ...identity, conversationId, tool: "project_run_command", summary: "ls", waitMs: 50,
    });
    expect(restored.decision).toBe("allow");
  });

  it("scopes requests and policies to the owner", async () => {
    const other = { tenantId: "tenant-a", userId: "user-b" };
    expect(listPermissionRequests(other, { conversationId })).toHaveLength(0);
    expect(getToolPolicy(other, "project_run_command")).toBeNull();
    expect(permissionSummaryHash("project_run_command", "rm  -rf   x"))
      .toBe(permissionSummaryHash("project_run_command", "rm -rf x"));
  });
});

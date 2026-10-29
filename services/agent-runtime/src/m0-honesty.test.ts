import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GitHubServiceTool,
  GoogleWorkspaceServiceTool,
  Microsoft365ServiceTool,
  NotionServiceTool,
  SlackServiceTool,
} from "./connectors/services.js";
import { JobManager } from "./jobs/manager.js";
import { CITool } from "./tools/ci.js";
import { DeploymentTool } from "./tools/deployment.js";
import { BackgroundJobTool } from "./tools/jobManager.js";
const context = { tenantId: "a", userId: "u", agentRunId: "run", workspaceDir: "/tmp/fixture" };
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("M0 honest external results", () => {
  it.each([
    new SlackServiceTool(),
    new NotionServiceTool(),
    new GoogleWorkspaceServiceTool(),
    new Microsoft365ServiceTool(),
    new DeploymentTool(),
    new BackgroundJobTool(),
  ])("fails unavailable operations without invented outcomes", async (tool) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const res = await tool.execute({ action: "create", _toolCallId: "call" }, context);
    expect(res.success).toBe(false);
    expect(res.output).toBe("");
    expect(res.error).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("does not create PRs with a boolean approval", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const res = await new GitHubServiceTool().execute(
      { action: "create_pull_request", repo: "owner/repo" },
      { ...context, githubToken: "synthetic", isPreApproved: true },
    );
    expect(res.success).toBe(false);
    expect(res.error).toContain("APPROVAL_UNAVAILABLE");
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([401, 403, 429, 500, 503])(
    "does not turn GitHub HTTP %s into success",
    async (status) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("failed", { status })),
      );
      const res = await new GitHubServiceTool().execute(
        { action: "list_issues", repo: "owner/repo" },
        { ...context, githubToken: "synthetic" },
      );
      expect(res.success).toBe(false);
      expect(res.error).toContain(String(status));
      expect(res.output).toBe("");
    },
  );
  it("does not inherit a process-global credential", async () => {
    vi.stubEnv("GITHUB_TOKEN", "another-users-token");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(
      (await new CITool().execute({ action: "status", repo: "owner/repo" }, context)).success,
    ).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("preserves exact provider CI evidence", async () => {
    const sha = "a".repeat(40);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ workflow_runs: [{ id: 7, head_sha: sha, conclusion: "failure" }] }),
      ),
    );
    const res = await new CITool().execute(
      { action: "status", repo: "owner/test-project" },
      { ...context, githubToken: "synthetic" },
    );
    expect(res.success).toBe(true);
    expect(JSON.parse(res.output).workflow_runs[0].head_sha).toBe(sha);
    expect(res.output).toContain("failure");
  });
  it("cannot mark an unexecuted scheduled job complete", () => {
    const manager = JobManager.getInstance();
    const before = manager.listJobs().length;
    expect(() => manager.scheduleJob("job", 1)).toThrow("EXECUTOR_UNAVAILABLE");
    expect(manager.listJobs()).toHaveLength(before);
  });
});

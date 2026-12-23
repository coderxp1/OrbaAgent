import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import type { ITool, ToolExecutionContext } from "@orbaagent/agent-runtime";
import type { CallerIdentity } from "@orbaagent/shared";
import { afterEach, expect, it, vi } from "vitest";
import { managedProjectTools } from "./managed-project-task";
import { readProjectArchive } from "./project-worker-artifacts";
import { startProjectDispatch } from "./project-worker-state";

// The snapshot transport is the only piece replaced: fetchProjectSnapshot
// returns the file set the test stages as the worker's current workspace.
// snapshotDigest and publishProjectSnapshot run for real, so the digest
// binding and the publish gate are exercised end to end.
const snapshotState = vi.hoisted(() => ({ files: new Map<string, Uint8Array>() }));
vi.mock("./project-worker-snapshot", async (importOriginal) => {
  const original = await importOriginal<typeof import("./project-worker-snapshot")>();
  return { ...original, fetchProjectSnapshot: async () => ({ files: snapshotState.files, captures: undefined }) };
});

const digest = "d".repeat(64);
const imagePath = `assets/orba-image-${digest}.webp`;
const document = (body: string) =>
  Buffer.from(`<!doctype html>\n<html><head><title>t</title></head><body>${body}</body></html>`);
const identity: CallerIdentity = { tenantId: "tenant", userId: "owner", authenticated: true, source: "session" };
const conversation = "session_1760000000000";
const run = "run-1";
const context: ToolExecutionContext = { workspaceDir: "/unused", tenantId: "tenant", userId: "owner", agentRunId: run };

const commandState = { dispatchId: "" };
const command: ITool = {
  definition: { name: "project_run_command", description: "stub command",
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false } },
  metadata: { name: "project_run_command", description: "stub command",
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    category: "process", provider: "native", riskTier: "TIER_2_EXEC", keywords: [] },
  async execute(args) {
    return { name: "project_run_command", toolCallId: String(args._toolCallId ?? ""), success: true,
      output: "{}", metadata: { dispatchId: commandState.dispatchId } };
  },
};

function setup() {
  const root = mkdtempSync(join(tmpdir(), "orba-managed-"));
  const dbPath = join(root, "state.sqlite");
  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", dbPath);
  const tools = managedProjectTools(command, identity, conversation, run,
    new AbortController().signal, { required: false, photography: false });
  const byName = (name: string) => tools.find((tool) => tool.definition.name === name)!;
  const completeDispatch = (id: string) => {
    const dispatch = startProjectDispatch(dbPath, { tenant: "tenant", owner: "owner", conversation, run, request: id });
    dispatch.running();
    dispatch.finish("completed", 0);
    commandState.dispatchId = id;
    return dispatch.project;
  };
  return { root, dbPath, byName, completeDispatch };
}

afterEach(() => {
  vi.unstubAllEnvs();
  snapshotState.files = new Map();
});

it("publishes the exact snapshot that passed server-side validation", async () => {
  const { root, byName, completeDispatch } = setup();
  try {
    snapshotState.files = new Map([["index.html", document("<h1>Home</h1>")]]);
    const project = completeDispatch("dispatch-1");
    const validate = await byName("project_validate").execute({ argv: ["check"], _toolCallId: "v1" }, context);
    expect(validate.success).toBe(true);
    const publish = await byName("project_publish").execute({ _toolCallId: "p1" }, context);
    expect(publish.success).toBe(true);
    const { artifact } = JSON.parse(publish.output) as { artifact: string };
    const archive = unzipSync(readProjectArchive(join(root, "state.sqlite"),
      { tenant: "tenant", owner: "owner", project }, artifact)!);
    expect(Object.keys(archive)).toEqual(["index.html"]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("refuses to publish files changed after validation, then publishes a generated image after revalidation", async () => {
  const { root, dbPath, byName, completeDispatch } = setup();
  try {
    snapshotState.files = new Map([["index.html", document("<h1>Home</h1>")]]);
    const project = completeDispatch("dispatch-1");
    expect((await byName("project_validate").execute({ argv: ["check"], _toolCallId: "v1" }, context)).success).toBe(true);

    // An image is generated and the page is edited to reference it: the
    // workspace no longer matches the validated snapshot.
    snapshotState.files = new Map([
      ["index.html", document(`<img src="${imagePath}" alt="Hero">`)],
      [imagePath, Buffer.from("webp-bytes")],
    ]);
    const stale = await byName("project_publish").execute({ _toolCallId: "p1" }, context);
    expect(stale.success).toBe(false);
    expect(stale.error).toContain("changed after validation");

    completeDispatch("dispatch-2");
    expect((await byName("project_validate").execute({ argv: ["check"], _toolCallId: "v2" }, context)).success).toBe(true);
    const publish = await byName("project_publish").execute({ _toolCallId: "p2" }, context);
    expect(publish.success).toBe(true);
    const { artifact } = JSON.parse(publish.output) as { artifact: string };
    const archive = unzipSync(readProjectArchive(dbPath, { tenant: "tenant", owner: "owner", project }, artifact)!);
    expect(Object.keys(archive).sort()).toEqual([imagePath, "index.html"].sort());
    expect(Buffer.from(archive[imagePath]!).toString()).toBe("webp-bytes");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("itemizes unresolved references at validation and blocks publication", async () => {
  const { root, byName, completeDispatch } = setup();
  try {
    snapshotState.files = new Map([
      ["index.html", document(`<img src="/orba-image-${digest}.webp">`)],
      ["pages/about.html", document(`<img src="../assets/missing.webp">`)],
    ]);
    completeDispatch("dispatch-1");
    const validate = await byName("project_validate").execute({ argv: ["check"], _toolCallId: "v1" }, context);
    expect(validate.success).toBe(false);
    expect(validate.error).toContain("Server-side deliverable validation failed");
    expect(validate.error).toContain(`/orba-image-${digest}.webp`);
    expect(validate.error).toContain("../assets/missing.webp");
    const publish = await byName("project_publish").execute({ _toolCallId: "p1" }, context);
    expect(publish.success).toBe(false);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLangdockSpecialistExecution, HubError, type ITool, type ToolExecutionContext } from "@orbaagent/agent-runtime";
import type { HubStore } from "@orbaagent/agent-runtime";
import type { CallerIdentity } from "@orbaagent/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { managedProjectTools } from "./managed-project-task";
import { projectDelivery, readProjectArchive, recordArtifactReview } from "./project-worker-artifacts";
import { placeholderPhotographyReferences, snapshotHasVerifiedPhotography, technicalFindingsForLayout } from "./project-visual-review";
import { startProjectDispatch } from "./project-worker-state";
import { specialistExecutionTools } from "./mcp-hub/specialist-execution";

// The hub runtime is replaced with one carrying a REAL execution service
// over an in-memory store and a mocked agent-API transport, so reservation,
// contract validation and never-resubmit semantics run for real.
const hubState = vi.hoisted(() => ({ execution: undefined as unknown }));
vi.mock("./mcp-hub/runtime", () => ({
  getWebHubRuntime: () => ({
    specialistExecution: hubState.execution,
    principal: (tenantId: string, userId: string) => ({ tenantId, userId, administrator: false }),
  }),
}));

// The snapshot transport is replaced exactly as in managed-project-task.test:
// validateProjectReferences, snapshotDigest and publishProjectSnapshot run
// for real against the staged file set.
const snapshotState = vi.hoisted(() => ({ files: new Map<string, Uint8Array>() }));
vi.mock("./project-worker-snapshot", async (importOriginal) => {
  const original = await importOriginal<typeof import("./project-worker-snapshot")>();
  return { ...original, fetchProjectSnapshot: async () => ({ files: snapshotState.files, captures: undefined }) };
});

// The signed worker import is replaced at its boundary: the fake verifies
// the digest of the transferred bytes and returns the canonical receipt the
// real worker would return for assets/orba-image-<sha256>.webp.
const importState = vi.hoisted(() => ({ calls: [] as Array<{ action: string; digest: string; total: number }> }));
vi.mock("./project-worker-import", async (importOriginal) => {
  const original = await importOriginal<typeof import("./project-worker-import")>();
  return {
    ...original,
    forwardImport: async (
      _scope: unknown, transfer: { digest: string; total: number }, action: string,
      _offset: number, data: Buffer,
    ) => {
      const digest = createHash("sha256").update(data).digest("hex");
      importState.calls.push({ action, digest, total: transfer.total });
      if (digest !== transfer.digest || data.length !== transfer.total)
        throw new Error("digest mismatch");
      return { offset: data.length, complete: true, sha256: digest, path: `assets/orba-image-${digest}.webp` };
    },
  };
});

// A real 8x8 PNG (generated with sharp), so the production decode/verify
// path in installProjectImageBytes accepts it.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWM4oWGDFTEMLQkAcXtLAWEVmYkAAAAASUVORK5CYII=",
  "base64",
);
const identity: CallerIdentity = { tenantId: "tenant", userId: "owner", authenticated: true, source: "session" };
const conversation = "session_1760000000000";
const run = "run-1";
const context: ToolExecutionContext = { workspaceDir: "/unused", tenantId: "tenant", userId: "owner", agentRunId: run };
const owner = { tenantId: "tenant", userId: "owner" };

function fakeStore() {
  const rows = new Map<string, unknown>();
  return {
    get<T>(namespace: string, id: string) { return rows.get(namespace + "/" + id) as T | undefined; },
    put(namespace: string, id: string, value: unknown) { rows.set(namespace + "/" + id, value); },
    transaction<T>(operation: () => T) { return operation(); },
  } as Pick<HubStore, "get" | "put" | "transaction">;
}

const commandState = { dispatchId: "" };

function setup(deliveries: { run: (call: { agentId: string }) => Promise<unknown> }, options: { photographyRequired?: boolean; reviewRequired?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "orba-specialist-"));
  const dbPath = join(root, "state.sqlite");
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", dbPath);
  vi.stubEnv("ORBA_LANGDOCK_SPECIALIST_EXECUTION", "on");

  const client = { run: vi.fn(deliveries.run), runText: vi.fn(async () => ({ text: "" })) };
  hubState.execution = createLangdockSpecialistExecution(
    {
      owner,
      agents: {
        elite: "bfda6b37-4f0a-4deb-86a8-c549c86fc09f",
        principal: "2e292496-a974-45ff-8809-15ef31aeefa9",
        fullstack: "e1460e64-9782-410c-b827-4f655018f680",
        visual: "c1cf2b9e-cad7-4092-aef8-7dfd9110e719",
      },
      dailyTaskLimit: 10, monthlyBudgetEuroCents: 1000, reservationEuroCents: 25,
    },
    fakeStore(),
    client,
  );

  // The command stub executes the managed write script with the local node
  // binary inside a temp workspace, so project_write_file writes real files
  // through the real managed-project path.
  const command: ITool = {
    definition: { name: "project_run_command", description: "stub command",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false } },
    metadata: { name: "project_run_command", description: "stub command",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      category: "process", provider: "native", riskTier: "TIER_2_EXEC", keywords: [] },
    async execute(args) {
      const argv = args.argv as string[];
      if (argv?.[1] === "-e") {
        execFileSync("node", argv.slice(1), { cwd: workspace });
      }
      return { name: "project_run_command", toolCallId: String(args._toolCallId ?? ""), success: true,
        output: "{}", metadata: { dispatchId: commandState.dispatchId } };
    },
  };
  const tools = managedProjectTools(command, identity, conversation, run,
    new AbortController().signal, { required: options.reviewRequired ?? false, photography: false });
  const writeFile = tools.find((tool) => tool.definition.name === "project_write_file")!;
  const byName = (name: string) => tools.find((tool) => tool.definition.name === name)!;
  const specialist = specialistExecutionTools({
    identity, conversation, run, signal: new AbortController().signal,
    writeFile, dbPath, photographyRequired: options.photographyRequired ?? false,
  });
  const specialistByName = (name: string) => specialist.find((tool) => tool.definition.name === name);
  const completeDispatch = (id: string) => {
    const dispatch = startProjectDispatch(dbPath, { tenant: "tenant", owner: "owner", conversation, run, request: id });
    dispatch.running();
    dispatch.finish("completed", 0);
    commandState.dispatchId = id;
    return dispatch.project;
  };
  return { root, dbPath, workspace, client, byName, specialistByName, completeDispatch };
}

beforeEach(() => {
  importState.calls = [];
  snapshotState.files = new Map();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  hubState.execution = undefined;
});

const goodDelivery = {
  summary: "Built the Form & Fold landing page.",
  files: [
    // The entry page links its stylesheet: since the cycle-126
    // deliverable model (f5d69f2), publication stores the entry
    // page's reference closure only, so an unreferenced style.css
    // would be a working file and would not be published.
    { path: "index.html", content: "<!doctype html>\n<html><head><title>Form &amp; Fold</title><link rel=\"stylesheet\" href=\"style.css\"></head><body><img src=\"assets/hero.jpg\" alt=\"Editorial fashion photograph\"></body></html>" },
    { path: "style.css", content: "body { margin: 0; }" },
  ],
  assets: [{ name: "hero.jpg", sourceUrl: "https://cdn.example.com/hero.jpg" }],
  notes: "",
};

it("applies a specialist delivery through the real managed-project path and publishes it", async () => {
  const fetchMock = vi.fn(async () => new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }));
  vi.stubGlobal("fetch", fetchMock);
  const { root, workspace, byName, specialistByName, completeDispatch } = setup(
    { run: async () => goodDelivery }, { photographyRequired: true });
  try {
    const project = completeDispatch("dispatch-1");
    const build = specialistByName("project_specialist_build")!;
    const result = await build.execute({ agent: "fullstack", task: "Build the landing page", _toolCallId: "b1" }, context);
    expect(result.success).toBe(true);
    const report = JSON.parse(result.output) as {
      filesApplied: string[];
      assets: Array<{ name: string; status: string; path?: string }>;
    };
    expect(report.filesApplied.sort()).toEqual(["index.html", "style.css"]);
    expect(report.assets).toEqual([expect.objectContaining({ name: "hero.jpg", status: "installed" })]);
    const installedPath = report.assets[0]!.path!;
    expect(installedPath).toMatch(/^assets\/orba-image-[a-f0-9]{64}\.webp$/);
    // The file on disk references the verified installed path, not the
    // specialist's declared asset name.
    const html = readFileSync(join(workspace, "index.html"), "utf8");
    expect(html).toContain(installedPath);
    expect(html).not.toContain("assets/hero.jpg");
    expect(importState.calls).toEqual([expect.objectContaining({ action: "asset" })]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // f02e855 binds server-side validation to the run's LATEST
    // dispatch. The build's asset install journaled its own
    // dispatch through the real managed write path, so the canned
    // pre-build dispatch ("dispatch-1") is stale by now and the
    // stub's canned id no longer binds. In production the validate
    // call runs through the real command tool, which journals a
    // fresh dispatch for the call itself and reports that id;
    // complete the equivalent fresh dispatch here so the stub
    // reports the id the binding check expects.
    completeDispatch("dispatch-2");
    // The existing gates accept the specialist delivery unchanged.
    snapshotState.files = new Map([
      ["index.html", Buffer.from(html)],
      ["style.css", Buffer.from("body { margin: 0; }")],
      [installedPath, Buffer.from("webp-bytes")],
    ]);
    expect((await byName("project_validate").execute({ argv: ["check"], _toolCallId: "v1" }, context)).success).toBe(true);
    const publish = await byName("project_publish").execute({ _toolCallId: "p1" }, context);
    expect(publish.success).toBe(true);
    const { artifact } = JSON.parse(publish.output) as { artifact: string };
    const { unzipSync } = await import("fflate");
    const archive = unzipSync(readProjectArchive(join(root, "state.sqlite"),
      { tenant: "tenant", owner: "owner", project }, artifact)!);
    expect(Object.keys(archive).sort()).toEqual(["index.html", "style.css", installedPath].sort());
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("rejects a path-escaping delivery whole: nothing is written or downloaded", async () => {
  const fetchMock = vi.fn(async () => new Response(PNG, { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const { root, workspace, specialistByName, completeDispatch } = setup({
    run: async () => ({
      ...goodDelivery,
      files: [{ path: "../escape.html", content: "x" }],
    }),
  });
  try {
    completeDispatch("dispatch-1");
    const build = specialistByName("project_specialist_build")!;
    const result = await build.execute({ agent: "elite", task: "Build", _toolCallId: "b1" }, context);
    expect(result.success).toBe(false);
    expect(result.error).toContain("LANGDOCK_DELIVERY_INVALID_PATH");
    expect(existsSync(join(workspace, "index.html"))).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(importState.calls).toEqual([]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("transmits exactly once on an ambiguous failure and never resubmits the same tool call", async () => {
  const { root, client, specialistByName, completeDispatch } = setup({
    run: async () => { throw new HubError("LANGDOCK_AGENT_API_UNAVAILABLE"); },
  });
  try {
    completeDispatch("dispatch-1");
    const build = specialistByName("project_specialist_build")!;
    const first = await build.execute({ agent: "elite", task: "Build", _toolCallId: "b1" }, context);
    expect(first.success).toBe(false);
    expect(first.error).toContain("LANGDOCK_AGENT_API_UNAVAILABLE");
    const second = await build.execute({ agent: "elite", task: "Build", _toolCallId: "b1" }, context);
    expect(second.success).toBe(false);
    expect(second.error).toContain("ALREADY_DISPATCHED");
    expect(client.run).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("rejects placeholder photography before download and reports it undelivered", async () => {
  const fetchMock = vi.fn(async () => new Response(PNG, { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const { root, workspace, specialistByName, completeDispatch } = setup(
    {
      run: async () => ({
        ...goodDelivery,
        assets: [{ name: "hero.jpg", sourceUrl: "https://via.placeholder.com/600x800" }],
      }),
    },
    { photographyRequired: true });
  try {
    completeDispatch("dispatch-1");
    const build = specialistByName("project_specialist_build")!;
    const result = await build.execute({ agent: "fullstack", task: "Build", _toolCallId: "b1" }, context);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Photography undelivered");
    const report = JSON.parse(result.output) as { assets: Array<{ status: string; reason?: string }> };
    expect(report.assets[0]).toMatchObject({ status: "rejected" });
    expect(report.assets[0]!.reason).toContain("Placeholder image services");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(importState.calls).toEqual([]);
    // The files were still applied; only the photography is missing, and the
    // publish gate (not a substituted placeholder) decides what happens next.
    expect(existsSync(join(workspace, "index.html"))).toBe(true);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("reports missing photography instead of substituting anything", async () => {
  const { root, specialistByName, completeDispatch } = setup(
    { run: async () => ({ ...goodDelivery, assets: [] }) },
    { photographyRequired: true });
  try {
    completeDispatch("dispatch-1");
    const build = specialistByName("project_specialist_build")!;
    const result = await build.execute({ agent: "principal", task: "Build", _toolCallId: "b1" }, context);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Photography undelivered");
    expect(result.error).toContain("no photography assets");
    expect(importState.calls).toEqual([]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("installs Visual Image Creator photography through the same verified asset path", async () => {
  const fetchMock = vi.fn(async () => new Response(PNG, { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const { root, specialistByName, completeDispatch } = setup({
    run: async () => ({
      summary: "One editorial photograph.",
      files: [],
      assets: [{ name: "atelier.jpg", sourceUrl: "https://cdn.example.com/atelier.jpg" }],
      notes: "",
    }),
  });
  try {
    completeDispatch("dispatch-1");
    const photography = specialistByName("project_specialist_photography")!;
    const result = await photography.execute({ brief: "One atelier photograph", _toolCallId: "ph1" }, context);
    expect(result.success).toBe(true);
    const report = JSON.parse(result.output) as { assets: Array<{ status: string; path?: string }> };
    expect(report.assets[0]).toMatchObject({ status: "installed" });
    expect(report.assets[0]!.path).toMatch(/^assets\/orba-image-[a-f0-9]{64}\.webp$/);
    expect(importState.calls).toEqual([expect.objectContaining({ action: "asset" })]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("publishes a specialist delivery with inlined placeholder photography but never promotes it", async () => {
  const { root, dbPath, workspace, byName, specialistByName, completeDispatch } = setup({
    run: async () => ({
      summary: "Landing page with placeholder product shots.",
      files: [
        { path: "index.html", content: "<!doctype html>\n<html><head><title>Form &amp; Fold</title></head><body><img src=\"https://via.placeholder.com/600x800?text=Product+1\" alt=\"Model wearing a flowing linen dress\"></body></html>" },
      ],
      assets: [],
      notes: "",
    }),
  }, { reviewRequired: true });
  try {
    const project = completeDispatch("dispatch-1");
    const build = specialistByName("project_specialist_build")!;
    const built = await build.execute({ agent: "fullstack", task: "Build the landing page", _toolCallId: "b1" }, context);
    expect(built.success).toBe(true);

    // The placeholder is inlined in the file content, so there is no asset
    // entry for the install gate to reject; reference validation exempts
    // external URLs, so the delivery validates and publishes like any other.
    const html = readFileSync(join(workspace, "index.html"), "utf8");
    snapshotState.files = new Map([["index.html", Buffer.from(html)]]);
    expect((await byName("project_validate").execute({ argv: ["check"], _toolCallId: "v1" }, context)).success).toBe(true);
    const publish = await byName("project_publish").execute({ _toolCallId: "p1" }, context);
    expect(publish.success).toBe(true);

    // The review and promotion layer is what stands between this artifact
    // and the customer-facing preview. The snapshot's only photography is a
    // placeholder-service reference, which never qualifies as verified
    // generated photography; and in the review renderer, which serves local
    // origins only, the external request fails and the image never decodes,
    // which the technical-findings classification records as failures. A
    // review with technical findings is recorded incomplete, never
    // reviewed, so the promotion marker is never written for it.
    expect(placeholderPhotographyReferences(snapshotState.files))
      .toEqual(["https://via.placeholder.com/600x800?text=Product+1"]);
    expect(snapshotHasVerifiedPhotography(snapshotState.files)).toBe(false);
    const technical = technicalFindingsForLayout({
      brokenImages: 1, horizontalOverflow: false,
      failedRequests: ["https://via.placeholder.com/600x800?text=Product+1"],
    }, 1440);
    expect(technical.length).toBeGreaterThan(0);
    expect(recordArtifactReview(dbPath, { tenant: "tenant", owner: "owner", project },
      "dispatch-1", "incomplete")).toBe(true);

    // The artifact stays published and inspectable for debugging, but it
    // is not the project's current preview.
    const delivery = projectDelivery(dbPath, "tenant", "owner", conversation)!;
    expect(delivery.currentPreview).toBeNull();
    const version = delivery.versions[0]! as { id: string; reviewStatus: string | null; current: boolean };
    expect(version.current).toBe(false);
    expect(version.reviewStatus).toBe("incomplete");
    expect(readProjectArchive(dbPath, { tenant: "tenant", owner: "owner", project }, version.id)).toBeDefined();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("offers no specialist tools while execution is disabled", async () => {
  const { root, specialistByName, completeDispatch } = setup({ run: async () => goodDelivery });
  try {
    completeDispatch("dispatch-1");
    vi.stubEnv("ORBA_LANGDOCK_SPECIALIST_EXECUTION", "off");
    const tools = specialistExecutionTools({
      identity, conversation, run, signal: new AbortController().signal,
      writeFile: { definition: { name: "project_write_file", description: "", parameters: { type: "object", properties: {} } },
        execute: async () => ({ name: "project_write_file", toolCallId: "", success: true, output: "" }) } as ITool,
      dbPath: join(root, "state.sqlite"), photographyRequired: false,
    });
    expect(tools).toEqual([]);
    expect(specialistByName("project_specialist_build")).toBeDefined();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

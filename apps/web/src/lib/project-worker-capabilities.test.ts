import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  projectCapabilitiesEndpoint,
  projectResultSignatureHeader,
  projectWorkerResultSignature,
} from "@orbaagent/shared/project-worker-protocol";
import { expect, it, vi } from "vitest";
import {
  clearWorkerCapabilitiesCache,
  fetchWorkerCapabilities,
  getWorkerCapabilities,
  summarizeWorkerCapabilities,
} from "./project-worker-capabilities.js";
import { projectWorkerTool } from "./project-worker-tool.js";

const inventory = { executables: ["git", "node", "orba-node", "python3"], versions: { node: "v22.11.0" } };

function capabilitiesResponse(key: Buffer, requestId: string, payload: unknown = inventory) {
  const body = JSON.stringify({ requestId, capabilities: payload });
  return new Response(body, { headers: {
    [projectResultSignatureHeader]: projectWorkerResultSignature(key, projectCapabilitiesEndpoint, body).toString("hex"),
  } });
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "orba-capabilities-web-"));
  const key = randomBytes(32);
  const keyFile = join(root, "secret");
  await writeFile(keyFile, key);
  const env = {
    ORBA_PROJECT_WORKER_ENABLED: "true",
    ORBA_PROJECT_WORKER_ORIGIN: "https://worker.example",
    ORBA_PROJECT_WORKER_KEY_FILE: keyFile,
    ORBA_PROJECT_WORKER_STATE_DB: join(root, "state.db"),
    ORBA_PROJECT_WORKER_TENANT: "tenant",
    ORBA_PROJECT_WORKER_USER: "owner",
  };
  return { root, key, env };
}

it("fetches and authenticates the worker inventory, then caches it per worker", async () => {
  const { root, key, env } = await fixture();
  clearWorkerCapabilitiesCache();
  const transport = vi.fn(async (_url: URL, init: RequestInit) =>
    capabilitiesResponse(key, JSON.parse(String(init.body)).requestId));
  vi.stubGlobal("fetch", transport);
  try {
    const signal = new AbortController().signal;
    const first = await fetchWorkerCapabilities(env, "tenant", signal);
    expect(first).toEqual(inventory);
    const cached = await getWorkerCapabilities(env, "tenant", signal);
    const again = await getWorkerCapabilities(env, "tenant", signal);
    expect(cached).toEqual(inventory);
    expect(again).toEqual(inventory);
    // One network fetch for the direct call and one for the first cached
    // call; the second cached call reuses the inventory.
    expect(transport).toHaveBeenCalledTimes(2);
    expect(summarizeWorkerCapabilities(first)).toContain("node (v22.11.0)");
    expect(summarizeWorkerCapabilities(first)).toContain("4 reported by the worker");
  } finally {
    vi.unstubAllGlobals();
    await rm(root, { force: true, recursive: true });
  }
});

it("rejects an unauthenticated or malformed inventory instead of guessing", async () => {
  const { root, key, env } = await fixture();
  clearWorkerCapabilitiesCache();
  const signal = new AbortController().signal;
  vi.stubGlobal("fetch", vi.fn(async (_url: URL, init: RequestInit) => {
    const body = JSON.stringify({ requestId: JSON.parse(String(init.body)).requestId, capabilities: inventory });
    return new Response(body, { headers: { [projectResultSignatureHeader]: "0".repeat(64) } });
  }));
  try {
    await expect(fetchWorkerCapabilities(env, "tenant", signal)).rejects.toThrow("could not be authenticated");
    vi.stubGlobal("fetch", vi.fn(async (_url: URL, init: RequestInit) =>
      capabilitiesResponse(key, JSON.parse(String(init.body)).requestId, { executables: "node", versions: {} })));
    await expect(fetchWorkerCapabilities(env, "tenant", signal)).rejects.toThrow("Invalid worker capabilities");
  } finally {
    vi.unstubAllGlobals();
    await rm(root, { force: true, recursive: true });
  }
});

it("rejects an unavailable executable with the available alternatives and runs nothing", async () => {
  const { root, key, env } = await fixture();
  clearWorkerCapabilitiesCache();
  const transport = vi.fn(async (url: URL, init: RequestInit) => {
    if (String(url).endsWith(projectCapabilitiesEndpoint))
      return capabilitiesResponse(key, JSON.parse(String(init.body)).requestId);
    throw new Error("No command may be dispatched in this test");
  });
  vi.stubGlobal("fetch", transport);
  try {
    const identity = { authenticated: true, tenantId: "tenant", userId: "owner" };
    const signal = new AbortController().signal;
    const tool = projectWorkerTool(identity, "run", "session_1760000000000", signal, env)!;
    expect(tool.definition.description).toContain("rejected before it runs");
    const context = { ...identity, agentRunId: "run", workspaceDir: "/unused" };
    const rejected = await tool.execute({ argv: ["npx", "tsc"], _toolCallId: "call" }, context);
    expect(rejected.success).toBe(false);
    expect(rejected.error).toContain("Executable 'npx' is not available on the project worker");
    expect(rejected.error).toContain("orba-node");
    expect(rejected.error).toContain("python3");
    // The only traffic was the capabilities request; no command dispatch.
    expect(transport.mock.calls.every(([url]) => String(url).endsWith(projectCapabilitiesEndpoint))).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    await rm(root, { force: true, recursive: true });
  }
});

it("fails visibly and runs nothing when the inventory cannot be obtained", async () => {
  const { root, env } = await fixture();
  clearWorkerCapabilitiesCache();
  const transport = vi.fn(async (_url: URL, _init: RequestInit) => new Response("down", { status: 503 }));
  vi.stubGlobal("fetch", transport);
  try {
    const identity = { authenticated: true, tenantId: "tenant", userId: "owner" };
    const signal = new AbortController().signal;
    const tool = projectWorkerTool(identity, "run", "session_1760000000000", signal, env)!;
    const context = { ...identity, agentRunId: "run", workspaceDir: "/unused" };
    const result = await tool.execute({ argv: ["node", "--test"], _toolCallId: "call" }, context);
    expect(result.success).toBe(false);
    expect(result.error).toContain("capabilities could not be determined");
    expect(transport.mock.calls.every(([url]) => String(url).endsWith(projectCapabilitiesEndpoint))).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    await rm(root, { force: true, recursive: true });
  }
});

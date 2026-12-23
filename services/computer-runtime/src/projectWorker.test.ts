import { projectCommandRequest } from "@orbaagent/shared/project-worker-protocol";
import { createHmac, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createProjectWorker, projectWorkspace } from "./projectWorker.js";

it("authenticates scoped requests and rejects replays after worker restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-worker-"));
  const replayRoot = join(root, "replay");
  await mkdir(replayRoot);
  const key = randomBytes(32);
  const execute = vi.fn(async () => ({
    code: 0,
    signal: null,
    interrupted: undefined,
    stdout: { text: "verified", truncated: false },
    stderr: { text: "", truncated: false },
  }));
  const command = {
    tenantId: "tenant-a",
    taskId: "job",
    requestId: "id-1",
    expiresAt: Date.now() + 25000,
    argv: ["printf", "verified"],
  };
  const signed = projectCommandRequest(key, command);
  const inventory = { executables: ["orba-node", "printf"], versions: { "orba-node": "v22.11.0" } };
  async function withWorker(run: (url: string) => Promise<void>) {
    const server = createProjectWorker({
      key, workspaceRoot: root, replayRoot, execute,
      discoverCapabilities: async () => inventory,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await run(
        "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1/project-command",
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }

  try {
    await withWorker(async (url) => {
      const tampered = { ...signed, body: JSON.stringify({ ...command, tenantId: "tenant-b" }) };
      expect((await fetch(url, tampered)).status).toBe(401);
      const expired = projectCommandRequest(key, { ...command, expiresAt: Date.now() - 10 });
      expect((await fetch(url, expired)).status).toBe(403);
      const response = await fetch(url, signed);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ requestId: "id-1", result: { code: 0 } });
      await writeFile(join(projectWorkspace(root, "tenant-a", "job"), "index.html"), "<h1>Actual file</h1>");
      const snapshotBody = JSON.stringify({ ...command, requestId: "snapshot-1", dispatchId: "id-1" });
      const endpoint = "/v1/project-snapshot";
      const signedSnapshot = createHmac("sha256", key).update("POST " + endpoint + "\n").update(snapshotBody).digest("hex");
      const snapshot = await fetch(new URL(endpoint, url), {
        method: "POST", body: snapshotBody, headers: { authorization: "OrbaWorker " + signedSnapshot },
      });
      expect(snapshot.status).toBe(200);
      const rawSnapshot = await snapshot.text();
      expect(snapshot.headers.get("x-orba-worker-result")).toBe(
        createHmac("sha256", key).update("RESULT " + endpoint + "\n").update(rawSnapshot).digest("hex"),
      );
      expect(JSON.parse(rawSnapshot)).toMatchObject({ dispatchId: "id-1", files: [{
        path: "index.html", base64: Buffer.from("<h1>Actual file</h1>").toString("base64"),
      }] });
    });
    await withWorker(async (url) => {
      expect((await fetch(url, signed)).status).toBe(409);
    });
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      projectWorkspace(root, "tenant-a", "job"),
      command.argv,
      expect.any(AbortSignal),
      { env: undefined, deadlineMs: expect.any(Number) },
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

it("reports the replay checkpoint dispatch: settled commands anchor it, interrupted ones clear it", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-worker-checkpoint-"));
  const replayRoot = join(root, "replay");
  await mkdir(replayRoot);
  const key = randomBytes(32);
  const execute = vi.fn(async (_workspace: string, argv: readonly string[]) => ({
    code: argv.includes("fail") ? 1 : 0,
    signal: argv.includes("kill") ? "SIGKILL" as const : null,
    interrupted: argv.includes("interrupt") ? "cancelled" as const : undefined,
    stdout: { text: "ran", truncated: false },
    stderr: { text: "", truncated: false },
  }));
  const inventory = { executables: ["printf"], versions: {} };
  const server = createProjectWorker({
    key, workspaceRoot: root, replayRoot, execute,
    discoverCapabilities: async () => inventory,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const checkpointEndpoint = "/v1/project-checkpoint";
  let queryCount = 0;
  async function queryCheckpoint() {
    queryCount += 1;
    const body = JSON.stringify({
      tenantId: "tenant-a", taskId: "job", requestId: "checkpoint-query-" + queryCount,
      expiresAt: Date.now() + 25000,
    });
    const response = await fetch(base + checkpointEndpoint, {
      method: "POST", body,
      headers: { authorization: "OrbaWorker " +
        createHmac("sha256", key).update("POST " + checkpointEndpoint + "\n").update(body).digest("hex") },
    });
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(response.headers.get("x-orba-worker-result")).toBe(
      createHmac("sha256", key).update("RESULT " + checkpointEndpoint + "\n").update(raw).digest("hex"),
    );
    return JSON.parse(raw) as { dispatchId: string | null };
  }
  try {
    // No command has run: there is no settled state to snapshot.
    expect((await queryCheckpoint()).dispatchId).toBeNull();

    const ran = await fetch(base + "/v1/project-command", projectCommandRequest(key, {
      tenantId: "tenant-a", taskId: "job", requestId: "id-ok",
      expiresAt: Date.now() + 25000, argv: ["printf", "ok"],
    }));
    expect(ran.status).toBe(200);
    expect((await queryCheckpoint()).dispatchId).toBe("id-ok");

    // A FAILED but settled command becomes the checkpoint
    // (cycle 123): it ran to completion, so the workspace is a
    // complete, quiescent state whose provenance is exactly this
    // dispatch. Its exit code is a quality signal for the review
    // gate, not a state-attestation signal — the exit-0 rule let
    // an agent's final `which …` probe (exit 1, tools absent)
    // destroy the checkpoint of a finished site in run_783fc333.
    const failed = await fetch(base + "/v1/project-command", projectCommandRequest(key, {
      tenantId: "tenant-a", taskId: "job", requestId: "id-fail",
      expiresAt: Date.now() + 25000, argv: ["printf", "fail"],
    }));
    expect(failed.status).toBe(200);
    expect((await failed.json()).result.code).toBe(1);
    expect((await queryCheckpoint()).dispatchId).toBe("id-fail");

    // An INTERRUPTED command clears the checkpoint and writes
    // nothing: it may have half-written the workspace, so no
    // settled state exists and the honest checkpoint is "none".
    const interrupted = await fetch(base + "/v1/project-command", projectCommandRequest(key, {
      tenantId: "tenant-a", taskId: "job", requestId: "id-interrupt",
      expiresAt: Date.now() + 25000, argv: ["printf", "interrupt"],
    }));
    expect(interrupted.status).toBe(200);
    expect((await queryCheckpoint()).dispatchId).toBeNull();

    // A signal-killed command likewise leaves no checkpoint.
    const settled = await fetch(base + "/v1/project-command", projectCommandRequest(key, {
      tenantId: "tenant-a", taskId: "job", requestId: "id-ok-2",
      expiresAt: Date.now() + 25000, argv: ["printf", "ok"],
    }));
    expect(settled.status).toBe(200);
    expect((await queryCheckpoint()).dispatchId).toBe("id-ok-2");
    const killed = await fetch(base + "/v1/project-command", projectCommandRequest(key, {
      tenantId: "tenant-a", taskId: "job", requestId: "id-kill",
      expiresAt: Date.now() + 25000, argv: ["printf", "kill"],
    }));
    expect(killed.status).toBe(200);
    expect((await queryCheckpoint()).dispatchId).toBeNull();

    // The query is authenticated like every other worker request.
    const body = JSON.stringify({
      tenantId: "tenant-a", taskId: "job", requestId: "checkpoint-query-bad",
      expiresAt: Date.now() + 25000,
    });
    const unauthenticated = await fetch(base + checkpointEndpoint, {
      method: "POST", body, headers: { authorization: "OrbaWorker " + "0".repeat(64) },
    });
    expect(unauthenticated.status).toBe(401);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { force: true, recursive: true });
  }
});

it("replays run_783fc333: a site whose last settled dispatch exited 1 stays snapshot-able", async () => {
  // Incident shape (cycle 123, Kissa Sora, 2026-12-10): the agent
  // built a complete site, a patch missed, and the run's final
  // verification compound — `node --check …; grep …; which convert
  // rsvg-convert` — exited 1 because the probed tools are absent.
  // Under the exit-0 checkpoint rule both the build pass and the
  // repair pass ended with workerCheckpoint=none and the finished
  // site could never be snapshotted, reviewed or published.
  const root = await mkdtemp(join(tmpdir(), "orba-worker-cycle123-"));
  const replayRoot = join(root, "replay");
  await mkdir(replayRoot);
  const key = randomBytes(32);
  const execute = vi.fn(async (workspace: string, argv: readonly string[]) => {
    if (argv.includes("write")) {
      await writeFile(join(workspace, "index.html"), "<!doctype html><html><body>tea</body></html>");
      await writeFile(join(workspace, "styles.css"), "body{}");
      await writeFile(join(workspace, "script.js"), "void 0;");
      return { code: 0, signal: null, interrupted: undefined,
        stdout: { text: "written", truncated: false }, stderr: { text: "", truncated: false } };
    }
    // "mismatch": the patch applier's validated no-write refusal
    // (exit 3). "probe": the verification compound whose tail
    // `which` exits 1. Both settled, neither writes.
    return { code: argv.includes("mismatch") ? 3 : 1, signal: null, interrupted: undefined,
      stdout: { text: "", truncated: false }, stderr: { text: "", truncated: false } };
  });
  const inventory = { executables: ["printf"], versions: {} };
  const server = createProjectWorker({
    key, workspaceRoot: root, replayRoot, execute,
    discoverCapabilities: async () => inventory,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const command = (requestId: string, marker: string) => fetch(base + "/v1/project-command", projectCommandRequest(key, {
    tenantId: "tenant-a", taskId: "job", requestId,
    expiresAt: Date.now() + 25000, argv: ["printf", marker],
  }));
  const snapshot = (dispatchId: string, requestId: string) => {
    const endpoint = "/v1/project-snapshot";
    const body = JSON.stringify({
      tenantId: "tenant-a", taskId: "job", requestId, dispatchId,
      expiresAt: Date.now() + 25000, argv: ["snapshot"],
    });
    return fetch(base + endpoint, {
      method: "POST", body,
      headers: { authorization: "OrbaWorker " +
        createHmac("sha256", key).update("POST " + endpoint + "\n").update(body).digest("hex") },
    });
  };
  try {
    expect((await command("id-write", "write")).status).toBe(200);
    expect((await command("id-mismatch", "mismatch")).status).toBe(200);
    expect((await command("id-probe", "probe")).status).toBe(200);

    // The snapshot the delivery review needs — anchored on the
    // final, exit-1 dispatch — now succeeds and carries the site.
    const taken = await snapshot("id-probe", "snapshot-final");
    expect(taken.status).toBe(200);
    expect(JSON.parse(await taken.text()).files.map((file: { path: string }) => file.path).sort())
      .toEqual(["index.html", "script.js", "styles.css"]);

    // A stale anchor is still refused: only the newest settled
    // dispatch names the current workspace state.
    const stale = await snapshot("id-write", "snapshot-stale");
    expect(stale.status).toBe(409);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { force: true, recursive: true });
  }
});

it("excludes qa/ scratch from snapshots and answers an over-budget snapshot with a structured 413, not a 503", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-worker-snapshot-"));
  const replayRoot = join(root, "replay");
  await mkdir(replayRoot);
  const key = randomBytes(32);
  const execute = vi.fn(async () => ({
    code: 0,
    signal: null,
    interrupted: undefined,
    stdout: { text: "ran", truncated: false },
    stderr: { text: "", truncated: false },
  }));
  const inventory = { executables: ["printf"], versions: {} };
  const server = createProjectWorker({
    key, workspaceRoot: root, replayRoot, execute,
    discoverCapabilities: async () => inventory,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const endpoint = "/v1/project-snapshot";
  async function snapshot(dispatchId: string, requestId: string) {
    const body = JSON.stringify({
      tenantId: "tenant-a", taskId: "job", requestId, dispatchId,
      expiresAt: Date.now() + 25000, argv: ["snapshot"],
    });
    return fetch(base + endpoint, {
      method: "POST", body,
      headers: { authorization: "OrbaWorker " +
        createHmac("sha256", key).update("POST " + endpoint + "\n").update(body).digest("hex") },
    });
  }
  try {
    const ran = await fetch(base + "/v1/project-command", projectCommandRequest(key, {
      tenantId: "tenant-a", taskId: "job", requestId: "id-1",
      expiresAt: Date.now() + 25000, argv: ["printf", "ok"],
    }));
    expect(ran.status).toBe(200);
    const workspace = projectWorkspace(root, "tenant-a", "job");
    await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
    await mkdir(join(workspace, "qa"));
    // Over the whole snapshot budget in QA screenshots alone: the
    // snapshot still succeeds because qa/ is scratch, not site.
    await writeFile(join(workspace, "qa", "desktop-full.png"), Buffer.alloc(140 * 1024 * 1024));
    const first = await snapshot("id-1", "snapshot-1");
    expect(first.status).toBe(200);
    expect(JSON.parse(await first.text()).files.map((file: { path: string }) => file.path))
      .toEqual(["index.html"]);

    // Included files past the budget: a structured 413 naming the
    // total, the budget and the largest file — never the old
    // catch-all 503 that hid the cause from the web tier.
    await writeFile(join(workspace, "hero.png"), Buffer.alloc(130 * 1024 * 1024));
    const refused = await snapshot("id-1", "snapshot-2");
    expect(refused.status).toBe(413);
    const refusal = JSON.parse(await refused.text());
    expect(refusal.error).toBe("snapshot_too_large");
    expect(refusal.budget).toBe(128 * 1024 * 1024);
    expect(refusal.bytes).toBeGreaterThan(130 * 1024 * 1024);
    expect(refusal.largest[0]).toEqual({ path: "hero.png", bytes: 130 * 1024 * 1024 });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { force: true, recursive: true });
  }
});

it("reports its executable inventory and rejects unavailable executables before running", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-worker-capabilities-"));
  const replayRoot = join(root, "replay");
  await mkdir(replayRoot);
  const key = randomBytes(32);
  const execute = vi.fn(async () => ({
    code: 0,
    signal: null,
    interrupted: undefined,
    stdout: { text: "ran", truncated: false },
    stderr: { text: "", truncated: false },
  }));
  const inventory = { executables: ["orba-node", "printf"], versions: { "orba-node": "v22.11.0" } };
  const server = createProjectWorker({
    key, workspaceRoot: root, replayRoot, execute,
    discoverCapabilities: async () => inventory,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const signedFor = (endpoint: string, body: string) => ({
    method: "POST", body,
    headers: { authorization: "OrbaWorker " +
      createHmac("sha256", key).update("POST " + endpoint + "\n").update(body).digest("hex") },
  });
  try {
    const capabilitiesEndpoint = "/v1/project-capabilities";
    const capabilitiesBody = JSON.stringify({
      tenantId: "tenant-a", taskId: "capabilities", requestId: "caps-1",
      expiresAt: Date.now() + 25000, argv: ["capabilities"],
    });
    const capabilitiesResponse = await fetch(base + capabilitiesEndpoint, signedFor(capabilitiesEndpoint, capabilitiesBody));
    expect(capabilitiesResponse.status).toBe(200);
    const rawCapabilities = await capabilitiesResponse.text();
    expect(capabilitiesResponse.headers.get("x-orba-worker-result")).toBe(
      createHmac("sha256", key).update("RESULT " + capabilitiesEndpoint + "\n").update(rawCapabilities).digest("hex"),
    );
    expect(JSON.parse(rawCapabilities)).toMatchObject({ requestId: "caps-1", capabilities: inventory });

    const rejected = await fetch(base + "/v1/project-command", projectCommandRequest(key, {
      tenantId: "tenant-a", taskId: "job", requestId: "id-npx",
      expiresAt: Date.now() + 25000, argv: ["npx", "tsc"],
    }));
    expect(rejected.status).toBe(200);
    const rejectedBody = await rejected.json();
    expect(rejectedBody.result.code).toBe(127);
    expect(rejectedBody.result.stderr.text).toContain("Executable 'npx' is not available on the project worker");
    expect(rejectedBody.result.stderr.text).toContain("orba-node");
    expect(execute).not.toHaveBeenCalled();

    const allowed = await fetch(base + "/v1/project-command", projectCommandRequest(key, {
      tenantId: "tenant-a", taskId: "job", requestId: "id-node",
      expiresAt: Date.now() + 25000, argv: ["/usr/bin/orba-node", "-e", "1"],
    }));
    expect(allowed.status).toBe(200);
    expect((await allowed.json()).result.code).toBe(0);
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      projectWorkspace(root, "tenant-a", "job"), ["/usr/bin/orba-node", "-e", "1"], expect.any(AbortSignal),
      { env: undefined, deadlineMs: expect.any(Number) },
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { force: true, recursive: true });
  }
});

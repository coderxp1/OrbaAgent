import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { projectCapabilitiesEndpoint, projectCommandSignature, projectResultSignature, projectResultSignatureHeader, projectWorkerResultSignature, projectWorkerSignature } from "@orbaagent/shared/project-worker-protocol";
import { expect, it, vi } from "vitest";
import { projectPatchTool, projectWorkerTool, projectWriteTool } from "./project-worker-tool.js";

it("signs a command from the scoped Chat tool and preserves failed exit status", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-chat-worker-"));
  const key = randomBytes(32);
  const keyFile = join(root, "secret");
  await writeFile(keyFile, key);
  const transport = vi.fn(async (url: URL, init: RequestInit) => {
    const body = String(init.body);
    const command = JSON.parse(body);
    if (String(url) === "https://worker.example" + projectCapabilitiesEndpoint) {
      expect(init.headers).toMatchObject({
        authorization: "OrbaWorker " + projectWorkerSignature(key, projectCapabilitiesEndpoint, body).toString("hex"),
      });
      expect(command).toMatchObject({ tenantId: "tenant", argv: ["capabilities"] });
      const payload = JSON.stringify({
        requestId: command.requestId,
        capabilities: { executables: ["node", "npm", "orba-node", "python3"], versions: { node: "v22.11.0" } },
      });
      return new Response(payload, { headers: {
        [projectResultSignatureHeader]: projectWorkerResultSignature(key, projectCapabilitiesEndpoint, payload).toString("hex"),
      } });
    }
    expect(String(url)).toBe("https://worker.example/v1/project-command");
    expect(init.headers).toMatchObject({
      authorization: "OrbaWorker " + projectCommandSignature(key, body).toString("hex"),
    });
    expect(command).toMatchObject({ tenantId: "tenant", taskId: expect.stringMatching(/^[a-f0-9-]{36}$/), argv: ["node", "--test"] });
    const result = JSON.stringify({
      requestId: command.requestId,
      result: { code: 7, signal: null, stdout: { text: "" }, stderr: { text: "failed test" } },
    });
    return new Response(result, { headers: {
      [projectResultSignatureHeader]: projectResultSignature(key, result).toString("hex"),
    } });
  });
  vi.stubGlobal("fetch", transport);
  try {
    const identity = { authenticated: true, tenantId: "tenant", userId: "owner" };
    const env = {
      ORBA_PROJECT_WORKER_ENABLED: "true",
      ORBA_PROJECT_WORKER_ORIGIN: "https://worker.example",
      ORBA_PROJECT_WORKER_KEY_FILE: keyFile,
      ORBA_PROJECT_WORKER_STATE_DB: join(root, "state.db"),
      ORBA_PROJECT_WORKER_TENANT: "tenant",
      ORBA_PROJECT_WORKER_USER: "owner",
    };
    const signal = new AbortController().signal;
    expect(projectWorkerTool({ ...identity, userId: "other" }, "run", "session_1760000000000", signal, env)).toBeUndefined();
    const tool = projectWorkerTool(identity, "run", "session_1760000000000", signal, env)!;
    const context = { ...identity, agentRunId: "run", workspaceDir: "/unused" };
    const args = { argv: ["node", "--test"], _toolCallId: "call" };
    expect((await tool.execute(args, { ...context, agentRunId: "other" })).success).toBe(false);
    expect(transport).not.toHaveBeenCalled();
    const result = await tool.execute(args, context);
    expect(result).toMatchObject({ success: false, toolCallId: "call" });
    expect(JSON.parse(result.output as string)).toMatchObject({ code: 7 });
    const followup = projectWorkerTool(identity, "followup", "session_1760000000000", signal, env)!;
    await followup.execute(args, { ...context, agentRunId: "followup" });
    const dispatches = transport.mock.calls
      .filter(([url]) => String(url).endsWith("/v1/project-command"))
      .map(([, request]) => JSON.parse(String(request.body)));
    expect(dispatches).toHaveLength(2);
    expect(dispatches[0].taskId).toBe(dispatches[1].taskId);
    expect(dispatches[0].requestId).not.toBe(dispatches[1].requestId);
    expect(projectWorkerTool(identity, "run", "../../other", signal, env)).toBeUndefined();
    transport.mockResolvedValueOnce(Response.json({ result: { code: 0 } }));
    const unverified = await followup.execute(args, { ...context, agentRunId: "followup" });
    expect(unverified.success).toBe(false);
    const db = new DatabaseSync(env.ORBA_PROJECT_WORKER_STATE_DB, { readOnly: true });
    try {
      expect(db.prepare("SELECT id, tenant, owner FROM worker_projects").all())
        .toEqual([{ id: dispatches[0].taskId, tenant: "tenant", owner: "owner" }]);
      expect(db.prepare("SELECT state, exit_code FROM worker_dispatches ORDER BY rowid").all())
        .toEqual([
          { state: "failed", exit_code: 7 }, { state: "failed", exit_code: 7 },
          { state: "interrupted", exit_code: null },
        ]);
    } finally {
      db.close();
    }
  } finally {
    vi.unstubAllGlobals();
    await rm(root, { force: true, recursive: true });
  }
});

// Cycle 131: the patch applier's base-hash check, exercised
// against the real Python applier (the exact script the worker
// runs). The incident shape: two patches composed against the
// same base in parallel; the first lands, and the second —
// validated against content that no longer exists — must refuse
// visibly and write nothing, instead of applying onto unknown
// content and letting the run believe both writes survived.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { PATCH_APPLIER, acquirePatchFileLock, planWriteDispatches } from "./project-worker-tool.js";

const execFileAsync = promisify(execFile);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function runApplier(path: string, base: string, replacements: Array<{ find: string; replace: string }>) {
  const job = Buffer.from(JSON.stringify({ path, replacements, base }), "utf8").toString("base64");
  const chunks: string[] = [];
  for (let i = 0; i < job.length; i += 3800) chunks.push(job.slice(i, i + 3800));
  try {
    const { stdout } = await execFileAsync("python3", ["-c", PATCH_APPLIER, ...chunks]);
    return { code: 0, stdout: stdout.trim() };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string };
    return { code: failure.code ?? -1, stdout: (failure.stdout ?? "").trim() };
  }
}

it("patch applier refuses a stale base and writes nothing (parallel same-file patches cannot silently lose updates)", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-patch-applier-"));
  try {
    const file = join(root, "styles.css");
    const base = "nav { display: flex; }\n.grid { display: grid; }\n";
    await writeFile(file, base);
    // Patch A, composed against the base, lands first.
    const a = await runApplier(file, sha256(base), [
      { find: ".grid { display: grid; }", replace: ".grid { display: grid; gap: 1rem; }" },
    ]);
    expect(a.code).toBe(0);
    expect(a.stdout).toBe(`PATCH_OK ${sha256(await readFile(file, "utf8"))}`);
    // Patch B was composed against the SAME base in parallel.
    // Its find text still occurs exactly once in the new
    // content, so the pre-cycle-131 applier would have applied
    // it and reported a hash the web side never validated;
    // the base check refuses it, visibly, writing nothing.
    const afterA = await readFile(file, "utf8");
    const b = await runApplier(file, sha256(base), [
      { find: "nav { display: flex; }", replace: "nav { display: flex; width: 100%; }" },
    ]);
    expect(b.code).toBe(3);
    expect(b.stdout).toBe("PATCH_MISMATCH");
    expect(await readFile(file, "utf8")).toBe(afterA);
    // Retried sequentially against the fresh base, B applies.
    const retry = await runApplier(file, sha256(afterA), [
      { find: "nav { display: flex; }", replace: "nav { display: flex; width: 100%; }" },
    ]);
    expect(retry.code).toBe(0);
    expect(await readFile(file, "utf8")).toContain("width: 100%");
    expect(await readFile(file, "utf8")).toContain("gap: 1rem");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// Cycle 144: the whole-file write applier, exercised against
// the real Python applier (the exact script the worker runs),
// replaying the dispatch plan exactly as projectWriteTool
// composes it (begin / append / finish over a temp sibling).
// The build-2 defect this removes: files assembled through
// 4 KB shell appends, left unfinished at a build marker — a
// whole file must land byte-exact in ONE operation, or not
// at all.
async function runWriteApplier(root: string, path: string, content: string, tamper?: (plan: string[][]) => string[][]) {
  const plan = planWriteDispatches(path, Buffer.from(content, "utf8"));
  if (tamper) plan.splice(0, plan.length, ...tamper(plan));
  // The transport envelopes, asserted for every dispatch: the
  // worker's command contract (at most 64 argv entries, each
  // at most 4096 characters) and the 32 KB signed-body cap the
  // dispatch layer enforces (approximated by the argv bulk).
  for (const argv of plan) {
    expect(argv.length).toBeLessThanOrEqual(64);
    for (const arg of argv) expect(arg.length).toBeLessThanOrEqual(4096);
    expect(argv.join("").length).toBeLessThan(30_000);
  }
  let last = { code: 0, stdout: "" };
  for (const argv of plan) {
    try {
      const { stdout } = await execFileAsync("python3", argv.slice(1), { cwd: root });
      last = { code: 0, stdout: stdout.trim() };
    } catch (error) {
      const failure = error as { code?: number; stdout?: string };
      last = { code: failure.code ?? -1, stdout: (failure.stdout ?? "").trim() };
      break;
    }
  }
  return last;
}

it("write applier lands a >4 KB file byte-exact in one operation, creating parent folders", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-write-applier-"));
  try {
    const file = join(root, "site", "css", "styles.css");
    // ~100 KB of stylesheet — twenty-five times the
    // run_command argv cap, assembled across several
    // dispatches inside the one operation.
    const content = `${Array.from({ length: 3400 }, (_, i) => `.section-${i} { margin: ${i % 7}px; padding: 1rem; }`).join("\n")}\n`;
    expect(Buffer.byteLength(content)).toBeGreaterThan(100 * 1024);
    expect(planWriteDispatches("site/css/styles.css", Buffer.from(content)).length).toBeGreaterThan(3);
    const result = await runWriteApplier(root, "site/css/styles.css", content);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`WRITE_OK ${sha256(content)}`);
    expect(await readFile(file, "utf8")).toBe(content);
    // The temp sibling is gone once the write lands.
    await expect(readFile(join(root, "site", "css", "styles.css.orba-assemble"), "utf8")).rejects.toThrow();
    // A second write replaces the file wholesale.
    const next = "body { color: rebeccapurple; }\n";
    const replaced = await runWriteApplier(root, "site/css/styles.css", next);
    expect(replaced.code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(next);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

it("write applier refuses content corrupted in transit and writes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-write-applier-"));
  try {
    const file = join(root, "styles.css");
    const original = "body { color: black; }\n";
    await writeFile(file, original);
    const content = "body { color: red; }\n".repeat(2000); // ~42 KB, several dispatches
    const result = await runWriteApplier(root, "styles.css", content, (plan) => {
      const copy = plan.map((argv) => [...argv]);
      // Corrupt one content chunk of an append dispatch.
      const target = copy[1]!;
      target[5] = (target[5]![0] === "A" ? "B" : "A") + target[5]!.slice(1);
      return copy;
    });
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("WRITE_MISMATCH");
    expect(await readFile(file, "utf8")).toBe(original);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// Cycle 151 (battery attempt 23 build 5): the dispatch-throw
// catches used to report "outcome unavailable" and nothing else.
// Two of those in a row read to the agent as the whole toolset
// being gone; it stopped writing files and the repair pass
// repeated the conclusion. The reworded texts classify the event
// as ONE failed call whose outcome could not be confirmed and
// state that the tools remain attached. The transport below
// answers capabilities normally and throws on every command
// dispatch, which is exactly the transport-failure shape.
it("a transport-failed dispatch is reported as a single unconfirmed call, tools still attached (cycle 151)", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-worker-transport-failure-"));
  const key = randomBytes(32);
  const keyFile = join(root, "secret");
  await writeFile(keyFile, key);
  const transport = vi.fn(async (url: URL, init: RequestInit) => {
    const body = String(init.body);
    const command = JSON.parse(body);
    if (String(url) === "https://worker.example" + projectCapabilitiesEndpoint) {
      const payload = JSON.stringify({
        requestId: command.requestId,
        capabilities: { executables: ["node", "python3", "base64"], versions: { node: "v22.11.0" } },
      });
      return new Response(payload, { headers: {
        [projectResultSignatureHeader]: projectWorkerResultSignature(key, projectCapabilitiesEndpoint, payload).toString("hex"),
      } });
    }
    throw new Error("socket reset by peer");
  });
  vi.stubGlobal("fetch", transport);
  try {
    const identity = { authenticated: true, tenantId: "tenant", userId: "owner" };
    const env = {
      ORBA_PROJECT_WORKER_ENABLED: "true",
      ORBA_PROJECT_WORKER_ORIGIN: "https://worker.example",
      ORBA_PROJECT_WORKER_KEY_FILE: keyFile,
      ORBA_PROJECT_WORKER_STATE_DB: join(root, "state.db"),
      ORBA_PROJECT_WORKER_TENANT: "tenant",
      ORBA_PROJECT_WORKER_USER: "owner",
    };
    const signal = new AbortController().signal;
    const context = { ...identity, agentRunId: "run", workspaceDir: "/unused" };

    const commandTool = projectWorkerTool(identity, "run", "session_1760000000000", signal, env)!;
    const commandResult = await commandTool.execute({ argv: ["node", "--version"], _toolCallId: "call" }, context);
    expect(commandResult.success).toBe(false);
    expect(commandResult.error).toContain("This single command call failed in transport");
    expect(commandResult.error).toContain("outcome could not be confirmed");
    expect(commandResult.error).toContain("remain attached and available");
    expect(commandResult.error).not.toContain("outcome unavailable");

    const patchTool = projectPatchTool(identity, "run", "session_1760000000000", signal, env)!;
    const patchResult = await patchTool.execute(
      { path: "css/styles.css", replacements: [{ find: "a", replace: "b" }], _toolCallId: "call" },
      context,
    );
    expect(patchResult.success).toBe(false);
    expect(patchResult.error).toContain("This single patch call failed in transport");
    expect(patchResult.error).toContain("outcome could not be confirmed");
    expect(patchResult.error).toContain("remain attached and available");
    expect(patchResult.error).not.toContain("outcome unavailable");

    const writeTool = projectWriteTool(identity, "run", "session_1760000000000", signal, env)!;
    const writeResult = await writeTool.execute(
      { path: "css/styles.css", content: "body { margin: 0; }", _toolCallId: "call" },
      context,
    );
    expect(writeResult.success).toBe(false);
    expect(writeResult.error).toContain("This single write call failed in transport");
    expect(writeResult.error).toContain("outcome could not be confirmed");
    expect(writeResult.error).toContain("remain attached and available");
    expect(writeResult.error).not.toContain("outcome unavailable");
  } finally {
    vi.unstubAllGlobals();
    await rm(root, { force: true, recursive: true });
  }
});

it("acquirePatchFileLock serializes holders of the same key and not different keys", async () => {
  const release1 = await acquirePatchFileLock("same-file");
  let secondEntered = false;
  const second = (async () => {
    const release2 = await acquirePatchFileLock("same-file");
    secondEntered = true;
    release2();
  })();
  const releaseOther = await acquirePatchFileLock("other-file");
  releaseOther();
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(secondEntered).toBe(false);
  release1();
  await second;
  expect(secondEntered).toBe(true);
});

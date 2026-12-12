import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { projectCapabilitiesEndpoint, projectCommandSignature, projectResultSignature, projectResultSignatureHeader, projectWorkerResultSignature, projectWorkerSignature } from "@orbaagent/shared/project-worker-protocol";
import { expect, it, vi } from "vitest";
import { projectWorkerTool } from "./project-worker-tool.js";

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
import { PATCH_APPLIER, acquirePatchFileLock } from "./project-worker-tool.js";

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

import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  projectResultSignature,
  projectResultSignatureHeader,
} from "@orbaagent/shared/project-worker-protocol";
import { expect, it, vi } from "vitest";
import {
  getSkillEnablement,
  installSkill,
  latestSkillValidation,
  listSkills,
  parseSkill,
  setSkillEnabled,
} from "./personal-skills";
import {
  type SkillSandboxExecutor,
  createWorkerSandboxExecutor,
  resolveSkillDependencies,
  validateSkillVersion,
} from "./skill-validation";

const owner = { tenant: "tenant", user: "owner" };

const execDraft = [
  "---",
  "name: invoice-reconciler",
  "description: Reconciles invoices against the ledger.",
  "executables:",
  "  - name: reconcile",
  "    entry: reconcile.py",
  "dependencies:",
  "  executables: [python3]",
  "tests:",
  "  - name: dry-run-fixture",
  "    entry: reconcile.py",
  '    args: ["--dry-run"]',
  "    expect_exit: 0",
  "  - name: missing-input",
  "    entry: reconcile.py",
  '    args: ["--fail"]',
  "    expect_exit: 2",
  "---",
  "Reconcile the invoices.",
].join("\n");

const component = { path: "reconcile.py", content: "print('reconcile')\n" };
const inventory = { executables: ["python3", "git"], versions: {} };

function tempRegistry() {
  const temp = mkdtempSync(join(tmpdir(), "orba-skill-validation-"));
  return { temp, file: join(temp, "skills.sqlite") };
}

function installDraft(file: string) {
  const draft = parseSkill(execDraft);
  const id = installSkill(file, owner, draft, "upload", [component])!;
  return { draft, id };
}

it("resolves dependencies against the measured inventory only, naming what is missing", () => {
  const manifest = parseSkill(execDraft).manifest;
  expect(resolveSkillDependencies(manifest, inventory)).toEqual({ satisfied: true, missing: [] });
  expect(resolveSkillDependencies(manifest, { executables: ["git"] })).toEqual({
    satisfied: false,
    missing: ["python3"],
  });
});

it("records a dependency failure without running tests or installing anything", async () => {
  const { temp, file } = tempRegistry();
  try {
    const { draft, id } = installDraft(file);
    const execute = vi.fn<SkillSandboxExecutor>(async () => ({ code: 0, stdout: "", stderr: "" }));
    const outcome = await validateSkillVersion(file, owner, id, {
      fetchCapabilities: async () => ({ executables: ["git"], versions: {} }),
      execute,
    });
    expect(outcome).toMatchObject({
      kind: "recorded",
      status: "failed",
      missingDependencies: ["python3"],
    });
    // The tests never ran: there is no execution path that could have
    // installed the missing executable or worked around its absence.
    expect(execute).not.toHaveBeenCalled();
    expect(latestSkillValidation(file, owner, id, 1, draft.sha256)).toMatchObject({
      status: "failed",
      results: { stage: "dependencies", missingDependencies: ["python3"] },
    });
    expect(getSkillEnablement(file, owner, id)).toMatchObject({
      enableable: false,
      missingDependencies: ["python3"],
      reasons: ["Missing worker executables: python3."],
    });
    expect(setSkillEnabled(file, owner, id, true)).toBe(false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("runs the declared tests, records per-test results, and opens the gate on a pass", async () => {
  const { temp, file } = tempRegistry();
  try {
    const { draft, id } = installDraft(file);
    const seen: { argv: string[]; files: { path: string; content: string }[] }[] = [];
    const execute: SkillSandboxExecutor = async (request) => {
      seen.push(request);
      return request.argv.includes("--fail")
        ? { code: 2, stdout: "", stderr: "no input" }
        : { code: 0, stdout: "ok", stderr: "" };
    };
    const outcome = await validateSkillVersion(file, owner, id, {
      fetchCapabilities: async () => inventory,
      execute,
      actor: "agent-pipeline",
    });
    expect(outcome).toMatchObject({ kind: "recorded", status: "passed", missingDependencies: [] });
    // Each test ran with the version's own file set as its workspace.
    expect(seen.map((request) => request.argv)).toEqual([
      ["reconcile.py", "--dry-run"],
      ["reconcile.py", "--fail"],
    ]);
    expect(seen[0].files).toEqual([component]);
    const record = latestSkillValidation(file, owner, id, 1, draft.sha256)!;
    expect(record).toMatchObject({ status: "passed", actor: "agent-pipeline" });
    expect(record.results).toMatchObject({
      stage: "tests",
      tests: [
        { name: "dry-run-fixture", expectExit: 0, exitCode: 0, passed: true },
        { name: "missing-input", expectExit: 2, exitCode: 2, passed: true },
      ],
    });
    expect(setSkillEnabled(file, owner, id, true)).toBe(true);
    expect(listSkills(file, owner)[0]).toMatchObject({ id, enabled: 1 });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("records a failure when a test's exit code differs, and keeps the gate closed", async () => {
  const { temp, file } = tempRegistry();
  try {
    const { draft, id } = installDraft(file);
    const outcome = await validateSkillVersion(file, owner, id, {
      fetchCapabilities: async () => inventory,
      execute: async () => ({ code: 1, stdout: "", stderr: "boom" }),
    });
    expect(outcome).toMatchObject({ kind: "recorded", status: "failed" });
    expect(latestSkillValidation(file, owner, id, 1, draft.sha256)).toMatchObject({
      status: "failed",
      results: {
        tests: [
          { name: "dry-run-fixture", exitCode: 1, passed: false },
          { name: "missing-input", exitCode: 1, passed: false },
        ],
      },
    });
    expect(setSkillEnabled(file, owner, id, true)).toBe(false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("records errors for an unreachable worker and a failing dispatch, never a pass", async () => {
  const { temp, file } = tempRegistry();
  try {
    const { draft, id } = installDraft(file);
    const noWorker = await validateSkillVersion(file, owner, id, {
      fetchCapabilities: async () => {
        throw new Error("Worker capabilities unavailable");
      },
      execute: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    expect(noWorker).toMatchObject({ kind: "recorded", status: "error" });
    expect(latestSkillValidation(file, owner, id, 1, draft.sha256)).toMatchObject({
      status: "error",
      results: { stage: "capabilities" },
    });
    const noDispatch = await validateSkillVersion(file, owner, id, {
      fetchCapabilities: async () => inventory,
      execute: async () => {
        throw new Error("transport down");
      },
    });
    expect(noDispatch).toMatchObject({ kind: "recorded", status: "error" });
    expect(latestSkillValidation(file, owner, id, 1, draft.sha256)).toMatchObject({
      status: "error",
      results: { stage: "execution" },
    });
    expect(setSkillEnabled(file, owner, id, true)).toBe(false);
    expect(
      await validateSkillVersion(file, owner, "missing-id", {
        fetchCapabilities: async () => inventory,
        execute: async () => ({ code: 0, stdout: "", stderr: "" }),
      }),
    ).toBeUndefined();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("does not validate instruction-only skills and never consults the worker for them", async () => {
  const { temp, file } = tempRegistry();
  try {
    const id = installSkill(
      file,
      owner,
      parseSkill("---\nname: plain-notes\ndescription: Instruction only.\n---\nTake notes."),
      "upload",
    )!;
    const fetchCapabilities = vi.fn(async () => inventory);
    const outcome = await validateSkillVersion(file, owner, id, {
      fetchCapabilities,
      execute: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    expect(outcome).toEqual({ kind: "instruction-only", version: 1 });
    expect(fetchCapabilities).not.toHaveBeenCalled();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("dispatches validation only through the sandbox-shaped executor, whatever the deployment profile", async () => {
  const temp = mkdtempSync(join(tmpdir(), "orba-skill-executor-"));
  try {
    const key = randomBytes(48);
    const keyFile = join(temp, "worker-key");
    writeFileSync(keyFile, key);
    writeFileSync(join(temp, "git-token"), "must-never-be-attached");
    const bodies: Record<string, unknown>[] = [];
    const transport = async (_config: string, command: { body: string }) => {
      const request = JSON.parse(command.body) as Record<string, unknown>;
      bodies.push(request);
      const body = JSON.stringify({
        requestId: request.requestId,
        result: { code: 0, signal: null, stdout: { text: "ok" }, stderr: { text: "" } },
      });
      return new Response(body, {
        status: 200,
        headers: {
          [projectResultSignatureHeader]: projectResultSignature(key, body).toString("hex"),
        },
      });
    };
    const env = {
      ORBA_PROJECT_WORKER_KEY_FILE: keyFile,
      ORBA_PROJECT_WORKER_SSH_CONFIG_FILE: join(temp, "ssh-config"),
      // The deployment is configured for the engineering profile; the
      // validation executor must not inherit that choice.
      ORBA_PROJECT_WORKER_PROFILE: "vm-direct",
      ORBA_PROJECT_WORKER_GIT_TOKEN_FILE: join(temp, "git-token"),
    };
    const execute = createWorkerSandboxExecutor(
      env,
      "tenant",
      new AbortController().signal,
      transport as never,
    )!;
    expect(execute).toBeTypeOf("function");
    const result = await execute({
      argv: ["reconcile.py", "--dry-run"],
      files: [component],
    });
    expect(result).toEqual({ code: 0, stdout: "ok", stderr: "" });
    // One dispatch wrote the file set, one ran the test, both into the
    // same scratch task workspace.
    expect(bodies).toHaveLength(2);
    expect(new Set(bodies.map((body) => body.taskId)).size).toBe(1);
    for (const body of bodies) {
      // Sandbox lease, not the engineering profile's long lease; and
      // no per-command environment, the channel its credentials use.
      const lease = (body.expiresAt as number) - Date.now();
      expect(lease).toBeLessThanOrEqual(20_000);
      expect(lease).toBeGreaterThan(10_000);
      expect(body).not.toHaveProperty("env");
      expect((body.argv as string[]).slice(0, 2)).toEqual(["python3", "-c"]);
    }
    const jobs = bodies.map((body) => {
      const argv = body.argv as string[];
      return JSON.parse(Buffer.from(argv.slice(3).join(""), "base64").toString("utf8"));
    });
    expect(jobs[0].mode).toBe("write");
    expect(jobs[0].files[0].path).toBe("reconcile.py");
    expect(Buffer.from(jobs[0].files[0].content, "base64").toString("utf8")).toBe(
      component.content,
    );
    expect(jobs[1]).toEqual({ mode: "run", argv: ["reconcile.py", "--dry-run"] });
    // Without a worker key there is no executor at all.
    expect(createWorkerSandboxExecutor({}, "tenant", new AbortController().signal)).toBeUndefined();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("keeps the other execution profile unreachable from the validation module by construction", () => {
  const source = readFileSync(new URL("./skill-validation.ts", import.meta.url), "utf8");
  // The module contains no reference to the deployment profile
  // setting, the alternate executor, or the credential channel: there
  // is nothing in it that could select or reach them.
  for (const forbidden of [
    "vm-direct",
    "vmDirect",
    "ORBA_PROJECT_WORKER_PROFILE",
    "projectCommandVm",
    "ORBA_GIT_TOKEN",
  ])
    expect(source).not.toContain(forbidden);
});

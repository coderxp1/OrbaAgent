import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  projectCommandEndpoint,
  projectCommandRequest,
  projectResultSignatureHeader,
  verifyProjectResult,
} from "@orbaagent/shared/project-worker-protocol";
import {
  type SkillManifest,
  parseSkill,
  readSkill,
  readSkillFiles,
  recordSkillValidation,
} from "./personal-skills";
import { type WorkerCapabilities, fetchWorkerCapabilities } from "./project-worker-capabilities";
import { dispatchProjectOverSsh } from "./project-worker-ssh";

/**
 * Pre-enablement validation for executable skills (SKILLS-ENGINE-DESIGN
 * §3). A version's declared tests run against a scratch workspace
 * holding only the version's own file set, dispatched over the signed
 * worker protocol with the sandbox profile's lease and deadline.
 *
 * The profile is not a choice this module can make: it never reads
 * the deployment profile setting, never attaches a per-command
 * environment (the channel through which the engineering profile's
 * credentials travel), and has no parameter, option, or import that
 * could select another executor. Its only dispatch path is the one
 * below, pinned to the sandbox constants.
 */

type Scope = { tenant: string; user: string };

export type SkillTestExecution = { code: number | null; stdout: string; stderr: string };

/** Runs one test argv in a scratch workspace containing `files`. */
export type SkillSandboxExecutor = (request: {
  argv: string[];
  files: { path: string; content: string }[];
}) => Promise<SkillTestExecution>;

export type SkillValidationOutcome =
  | { kind: "instruction-only"; version: number }
  | { kind: "unavailable" }
  | {
      kind: "recorded";
      version: number;
      sha256: string;
      status: "passed" | "failed" | "error";
      missingDependencies: string[];
    };

/**
 * Dependency resolution (design §1.3): declared executables are looked
 * up in the worker's measured inventory and nowhere else. An absent
 * executable is reported by name; nothing in this module can install,
 * download, or provision one — closing that gap is a separate,
 * user-approved provisioning event owned by infrastructure.
 */
export function resolveSkillDependencies(
  manifest: SkillManifest,
  capabilities: Pick<WorkerCapabilities, "executables">,
) {
  const available = new Set(capabilities.executables);
  const missing = manifest.dependencies.executables.filter((name) => !available.has(name));
  return { satisfied: missing.length === 0, missing };
}

const outputCap = 8192;
const bounded = (text: string) => (text.length > outputCap ? text.slice(0, outputCap) : text);

export async function validateSkillVersion(
  file: string,
  scope: Scope,
  id: string,
  ports: {
    fetchCapabilities: () => Promise<WorkerCapabilities>;
    execute: SkillSandboxExecutor;
    actor?: "user" | "agent-pipeline";
  },
): Promise<SkillValidationOutcome | undefined> {
  const skill = readSkill(file, scope, id) as
    | { version: number; sha256: string; markdown: string }
    | undefined;
  if (!skill) return undefined;
  const manifest = parseSkill(skill.markdown).manifest;
  if (!manifest.executables.length) return { kind: "instruction-only", version: skill.version };
  const actor = ports.actor ?? "user";
  const files = (readSkillFiles(file, scope, id, skill.version) ?? []).map(({ path, content }) => ({
    path,
    content,
  }));
  const record = (
    status: "passed" | "failed" | "error",
    results: Record<string, unknown>,
    missingDependencies: string[],
  ): SkillValidationOutcome => {
    recordSkillValidation(file, scope, id, {
      version: skill.version,
      sha256: skill.sha256,
      status,
      results,
      actor,
    });
    return {
      kind: "recorded",
      version: skill.version,
      sha256: skill.sha256,
      status,
      missingDependencies,
    };
  };
  let capabilities: WorkerCapabilities;
  try {
    capabilities = await ports.fetchCapabilities();
  } catch (error) {
    return record(
      "error",
      {
        stage: "capabilities",
        message: error instanceof Error ? error.message : "Worker capabilities unavailable.",
        missingDependencies: [],
        tests: [],
      },
      [],
    );
  }
  const resolution = resolveSkillDependencies(manifest, capabilities);
  if (!resolution.satisfied) {
    // Not enableable, with the missing executables named. The tests
    // are not run and nothing is installed — the inventory is the
    // only source of truth about what the worker can run.
    return record(
      "failed",
      {
        stage: "dependencies",
        missingDependencies: resolution.missing,
        tests: [],
      },
      resolution.missing,
    );
  }
  const tests: Record<string, unknown>[] = [];
  for (const test of manifest.tests) {
    const argv = [test.entry, ...test.args];
    let execution: SkillTestExecution;
    try {
      execution = await ports.execute({ argv, files });
    } catch (error) {
      return record(
        "error",
        {
          stage: "execution",
          message: error instanceof Error ? error.message : "Skill test execution failed.",
          missingDependencies: [],
          tests,
        },
        [],
      );
    }
    tests.push({
      name: test.name,
      argv,
      expectExit: test.expectExit,
      exitCode: execution.code,
      passed: execution.code === test.expectExit,
      stdout: bounded(execution.stdout),
      stderr: bounded(execution.stderr),
    });
  }
  const status = tests.every((test) => test.passed) ? "passed" : "failed";
  return record(status, { stage: "tests", missingDependencies: [], tests }, []);
}

// ---------------------------------------------------------------------------
// The production executor. One validation run gets one fresh worker
// task (its own scratch workspace); the version's files are written
// into it in bounded pieces, then each test argv runs there. Every
// dispatch uses the sandbox lease/deadline constants and carries no
// per-command environment.
// ---------------------------------------------------------------------------

const sandboxLeaseMs = 20_000;
const sandboxDeadlineMs = 42_000;

const SKILL_TEST_BOOTSTRAP = [
  "import sys,os,json,base64,subprocess",
  "job=json.loads(base64.b64decode(''.join(sys.argv[1:])))",
  "if job['mode']=='write':",
  "    for f in job['files']:",
  "        dest=os.path.abspath(f['path'])",
  "        if os.path.commonpath([os.getcwd(),dest])!=os.getcwd():",
  "            print('SKILL_FILE_REFUSED',file=sys.stderr);sys.exit(70)",
  "        os.makedirs(os.path.dirname(dest),exist_ok=True)",
  "        open(dest,'ab' if f.get('append') else 'wb').write(base64.b64decode(f['content']))",
  "    sys.exit(0)",
  "try:",
  "    done=subprocess.run(job['argv'],capture_output=True,text=True,timeout=25)",
  "    sys.stdout.write(done.stdout);sys.stderr.write(done.stderr);sys.exit(done.returncode)",
  "except subprocess.TimeoutExpired as e:",
  "    out=e.stdout.decode(errors='replace') if isinstance(e.stdout,bytes) else (e.stdout or '')",
  "    err=e.stderr.decode(errors='replace') if isinstance(e.stderr,bytes) else (e.stderr or '')",
  "    sys.stdout.write(out);sys.stderr.write(err);sys.exit(124)",
  "except FileNotFoundError:",
  "    print('SKILL_ENTRY_NOT_FOUND',file=sys.stderr);sys.exit(127)",
].join("\n");

export type SandboxTransport = typeof dispatchProjectOverSsh;

export function createWorkerSandboxExecutor(
  env: Readonly<Record<string, string | undefined>>,
  tenantId: string,
  signal: AbortSignal,
  transport: SandboxTransport = dispatchProjectOverSsh,
): SkillSandboxExecutor | undefined {
  const keyFile = env.ORBA_PROJECT_WORKER_KEY_FILE;
  if (!keyFile) return undefined;
  const sshConfig = env.ORBA_PROJECT_WORKER_SSH_CONFIG_FILE;
  const origin = URL.parse(env.ORBA_PROJECT_WORKER_ORIGIN ?? "");
  if (
    !sshConfig &&
    (!origin ||
      origin.protocol !== "https:" ||
      origin.username ||
      origin.password ||
      origin.pathname !== "/" ||
      origin.search ||
      origin.hash)
  )
    return undefined;

  const dispatch = async (key: Buffer, taskId: string, job: Record<string, unknown>) => {
    const encoded = Buffer.from(JSON.stringify(job), "utf8").toString("base64");
    const chunks: string[] = [];
    for (let i = 0; i < encoded.length; i += 3800) chunks.push(encoded.slice(i, i + 3800));
    const requestId = randomUUID();
    const command = projectCommandRequest(key, {
      tenantId,
      taskId,
      requestId,
      expiresAt: Date.now() + sandboxLeaseMs,
      argv: ["python3", "-c", SKILL_TEST_BOOTSTRAP, ...chunks],
    });
    if (Buffer.byteLength(command.body) > 32 * 1024)
      throw new Error("Skill validation request exceeds limit");
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(sandboxDeadlineMs)]);
    const response = sshConfig
      ? await transport(sshConfig, command, deadline, "command", sandboxDeadlineMs)
      : await fetch(new URL(projectCommandEndpoint, origin!), {
          ...command,
          redirect: "error",
          signal: deadline,
        });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Project worker rejected the skill validation");
    }
    const body = await response.text();
    if (!verifyProjectResult(key, body, response.headers.get(projectResultSignatureHeader)))
      throw new Error("Project worker result could not be authenticated");
    const { requestId: received, result } = JSON.parse(body);
    if (
      received !== requestId ||
      !result ||
      (result.code !== null && !Number.isInteger(result.code)) ||
      typeof result.stdout?.text !== "string" ||
      typeof result.stderr?.text !== "string"
    )
      throw new Error("Invalid project worker result");
    return result as { code: number | null; stdout: { text: string }; stderr: { text: string } };
  };

  return async ({ argv, files }) => {
    const key = await readFile(keyFile);
    if (key.length < 32) throw new Error("Invalid worker key");
    const taskId = randomUUID();
    // Materialize the file set in bounded pieces; each piece rides a
    // separate signed dispatch into the same scratch workspace.
    for (const entry of files) {
      const encoded = Buffer.from(entry.content, "utf8").toString("base64");
      const pieces = Math.max(1, Math.ceil(encoded.length / 12_000));
      for (let piece = 0; piece < pieces; piece++) {
        const result = await dispatch(key, taskId, {
          mode: "write",
          files: [
            {
              path: entry.path,
              content: encoded.slice(piece * 12_000, (piece + 1) * 12_000),
              append: piece > 0,
            },
          ],
        });
        if (result.code !== 0)
          throw new Error(
            `Skill file ${entry.path} could not be written to the validation workspace`,
          );
      }
    }
    const result = await dispatch(key, taskId, { mode: "run", argv });
    return { code: result.code, stdout: result.stdout.text, stderr: result.stderr.text };
  };
}

/** The production validation ports, wired to the real worker. */
export function workerValidationPorts(
  env: Readonly<Record<string, string | undefined>>,
  tenantId: string,
  signal: AbortSignal,
) {
  const execute = createWorkerSandboxExecutor(env, tenantId, signal);
  if (!execute) return undefined;
  return {
    fetchCapabilities: () => fetchWorkerCapabilities(env, tenantId, signal),
    execute,
  };
}

export async function validateSkillVersionWithWorker(
  file: string,
  scope: Scope,
  id: string,
  env: Readonly<Record<string, string | undefined>>,
  tenantId: string,
  signal: AbortSignal,
  actor: "user" | "agent-pipeline" = "user",
): Promise<SkillValidationOutcome | undefined> {
  const ports = workerValidationPorts(env, tenantId, signal);
  if (!ports) {
    const skill = readSkill(file, scope, id);
    return skill ? { kind: "unavailable" } : undefined;
  }
  return validateSkillVersion(file, scope, id, { ...ports, actor });
}

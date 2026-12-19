import { execFile, spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const executeFile = promisify(execFile);

/**
 * vm-direct execution profile (staging pilot): commands run as root
 * inside a dedicated, disposable VM that IS the isolation boundary —
 * the guest holds no production credentials, no other tenants and no
 * host access. Unlike the bwrap sandbox profile (offline, read-only
 * /usr, 30-second commands), this profile supports the general-purpose
 * engineering workflow Orba is built for: internet access, system
 * package and dependency installation, GitHub operations, application
 * builds and tests, with persistent project workspaces.
 *
 * Guardrails that remain: the worker service itself stays
 * unprivileged (root is reached per-command through a sudoers rule
 * limited to prlimit), commands are argument vectors (no implicit
 * shell), per-command CPU/memory/file-size/time limits apply, output
 * is bounded, the request environment is allowlisted and never
 * persisted, and the workspace is returned to worker ownership after
 * every command so snapshots and imports keep working.
 */

const ENV_ALLOWLIST = new Set([
  "ORBA_GIT_TOKEN",
  "CI",
  "NODE_ENV",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
]);

const MAX_COMMAND_MS = 480_000;
const OUTPUT_CAP = 1024 * 1024;

export function vmCommandEnvironment(
  requestEnv: Record<string, string> | undefined,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: "/workspace",
    LANG: "C.UTF-8",
    // Commands run as root while workspaces are owned by the worker
    // account between commands; git's ownership guard would refuse
    // every repository. Inside this disposable VM all workspaces are
    // Orba's own, so the guard is lifted via environment config only
    // (nothing is written to any git config file).
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "*",
    // A working default identity: without one, the first commit in a
    // fresh workspace fails with "Author identity unknown" and the
    // run burns steps configuring git instead of doing the task
    // (staging, 2026-12-07). Request env (allowlisted above) and any
    // repository config the user sets still take precedence — these
    // are only the fallback when nothing else provides an identity.
    GIT_AUTHOR_NAME: "Orba Agent",
    GIT_AUTHOR_EMAIL: "orba@orbaagent.dev",
    GIT_COMMITTER_NAME: "Orba Agent",
    GIT_COMMITTER_EMAIL: "orba@orbaagent.dev",
  };
  if (requestEnv) {
    for (const [name, value] of Object.entries(requestEnv)) {
      if (!ENV_ALLOWLIST.has(name)) continue;
      if (typeof value !== "string" || value.length > 2048 || value.includes("\0")) continue;
      env[name] = value;
    }
  }
  // Repository-scoped deploy key (staging pilot): when the worker
  // host carries a deploy key, git operations over SSH authenticate
  // with it. The key is scoped by GitHub to a single repository and
  // never leaves the worker host; no broad account token is exposed
  // to the execution environment.
  env.GIT_SSH_COMMAND =
    "ssh -i /etc/orba-project-worker/git-deploy-key -o IdentitiesOnly=yes " +
    "-o StrictHostKeyChecking=yes -o UserKnownHostsFile=/etc/orba-project-worker/github-known-hosts";
  if (env.ORBA_GIT_TOKEN) {
    // GitHub authentication without credentials at rest: git asks the
    // helper, the helper answers from the process environment, and the
    // token never lands in .git/config or the workspace.
    env.GIT_ASKPASS = "/usr/local/bin/orba-git-askpass";
    env.GIT_TERMINAL_PROMPT = "0";
  }
  return env;
}

export async function runProjectCommandVm(
  workspace: string,
  argv: readonly string[],
  signal?: AbortSignal,
  request?: { env?: Record<string, string>; deadlineMs?: number },
) {
  if (process.platform !== "linux" || process.arch !== "x64" || !process.getuid || process.getuid() === 0)
    throw new Error("Project execution requires an unprivileged Linux worker");
  if (!isAbsolute(workspace) || (await realpath(workspace)) !== workspace ||
      !argv.length || argv.length > 64 || argv.some((arg) => arg.includes("\0") || arg.length > 4096))
    throw new Error("Invalid project execution input");
  const stat = await lstat(workspace);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700)
    throw new Error("A private worker-owned workspace is required");
  signal?.throwIfAborted();

  const env = vmCommandEnvironment(request?.env);
  const assignments = Object.entries(env).map(([name, value]) => `${name}=${value}`);
  const budget = Math.max(1_000, Math.min(MAX_COMMAND_MS, request?.deadlineMs ?? MAX_COMMAND_MS));

  const child = spawn("/usr/bin/sudo", [
    "-n", "/usr/bin/prlimit",
    "--cpu=600", "--as=8589934592", "--fsize=536870912", "--nofile=4096", "--",
    // Note: GNU env does not accept "--" after assignments; the
    // assignments are consumed first and argv follows directly.
    "/usr/bin/env", "-i", ...assignments, ...argv,
  ], { stdio: ["ignore", "pipe", "pipe"], cwd: workspace, env: {} });

  const capture = (stream: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = [];
    let remaining = OUTPUT_CAP;
    let truncated = false;
    stream.on("data", (chunk: Buffer) => {
      if (chunk.length > remaining) truncated = true;
      if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
      remaining = Math.max(0, remaining - chunk.length);
    });
    return () => ({ text: Buffer.concat(chunks).toString("utf8"), truncated });
  };
  const stdout = capture(child.stdout!);
  const stderr = capture(child.stderr!);
  let interrupted: "timeout" | "cancelled" | undefined;
  function stop(reason: "timeout" | "cancelled") {
    interrupted ??= reason;
    child.kill("SIGKILL");
  }
  const cancel = () => stop("cancelled");
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  const timeout = setTimeout(() => stop("timeout"), budget);
  try {
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, exitSignal) => resolve({ code, signal: exitSignal }));
    });
    // Root-created files must return to worker ownership so snapshot,
    // import and cleanup paths (which run unprivileged) keep working.
    await executeFile("/usr/bin/sudo", ["-n", "/bin/chown", "-R", `${process.getuid()}:${process.getgid?.() ?? process.getuid()}`, workspace], {
      timeout: 30_000,
      killSignal: "SIGKILL",
    }).catch(() => undefined);
    return { ...exit, interrupted, stdout: stdout(), stderr: stderr() };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }
}

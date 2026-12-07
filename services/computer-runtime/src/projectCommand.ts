import { execFile, spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { Writable } from "node:stream";
import { projectNamespaceFilter } from "./projectSeccomp.js";

const executeFile = promisify(execFile);

/** Execute on a dedicated Linux worker. The scheduler supplies the trusted private workspace. */
export async function runProjectCommand(
  workspace: string,
  argv: readonly string[],
  signal?: AbortSignal,
  // Accepted for a uniform executor signature; the sandbox profile
  // deliberately ignores request environment and deadlines.
  _request?: { env?: Record<string, string>; deadlineMs?: number },
) {
  if (process.platform !== "linux" || process.arch !== "x64" || !process.getuid || process.getuid() === 0)
    throw new Error("Project execution requires an unprivileged Linux worker");
  if (!isAbsolute(workspace) || await realpath(workspace) !== workspace ||
      !argv.length || argv.length > 64 || argv.some((arg) => arg.includes("\0") || arg.length > 4096))
    throw new Error("Invalid project execution input");
  const stat = await lstat(workspace);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700)
    throw new Error("A private worker-owned workspace is required");
  signal?.throwIfAborted();

  const child = spawn("/usr/bin/prlimit", [
    "--cpu=20", "--as=2147483648", "--fsize=16777216", "--nofile=128", "--",
    "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--die-with-parent", "--cap-drop", "ALL",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64",
    "--seccomp", "3", "--dev", "/dev", "--tmpfs", "/tmp",
    "--symlink", "usr/bin", "/bin",
    "--bind", workspace, "/workspace", "--chdir", "/workspace",
    "--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "HOME", "/tmp",
    "--", ...argv,
  ], { stdio: ["ignore", "pipe", "pipe", "pipe"], env: {} });
  const filterPipe = child.stdio[3] as Writable;
  filterPipe.once("error", () => child.kill("SIGKILL"));
  filterPipe.end(projectNamespaceFilter());
  const capture = (stream: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = [];
    let remaining = 32 * 1024;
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
  const timeout = setTimeout(() => stop("timeout"), 30_000);
  try {
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, exitSignal) => resolve({ code, signal: exitSignal }));
    });
    if (exit.code === 0 && !interrupted) {
      // sync -f uses syncfs, covering file contents and directory metadata.
      try {
        await executeFile("/usr/bin/sync", ["-f", "--", workspace], {
          signal,
          timeout: 5000,
          killSignal: "SIGKILL",
        });
      } catch {
        return {
          code: null,
          signal: null,
          interrupted: signal?.aborted ? "cancelled" : interrupted,
          stdout: stdout(),
          stderr: { text: "Workspace synchronization failed; completion is unverified.", truncated: false },
        };
      }
    }
    return { ...exit, interrupted, stdout: stdout(), stderr: stderr() };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }
}

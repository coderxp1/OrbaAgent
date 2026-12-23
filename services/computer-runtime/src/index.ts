import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createProjectWorker } from "./projectWorker.js";

async function requirePrivateDirectory(path: string) {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o777) !== 0o700 ||
    (await realpath(path)) !== path
  ) {
    throw new Error("Worker state directories must be canonical, private and worker-owned");
  }
}

async function start() {
  if (process.platform !== "linux" || !process.getuid || process.getuid() === 0)
    throw new Error("Project worker requires a dedicated unprivileged Linux account");
  const credentials = process.env.CREDENTIALS_DIRECTORY;
  if (!credentials) throw new Error("Missing systemd credentials directory");
  const key = await readFile(join(credentials, "signing-key"));
  const workspaceRoot = "/var/lib/orba-project-worker/workspaces";
  const replayRoot = "/var/lib/orba-project-worker/replay";
  await Promise.all([requirePrivateDirectory(workspaceRoot), requirePrivateDirectory(replayRoot)]);
  const profile = process.env.ORBA_WORKER_PROFILE === "vm-direct" ? "vm-direct" : "sandbox";
  const server = createProjectWorker({ key, workspaceRoot, replayRoot, profile });
  server.listen(9466, "127.0.0.1");
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      server.close();
      server.closeAllConnections();
    });
  }
}

void start();

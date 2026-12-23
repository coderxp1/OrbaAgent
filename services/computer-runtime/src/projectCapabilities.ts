import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  projectWorkerPathDirs,
  type ProjectWorkerCapabilities,
} from "@orbaagent/shared/project-worker-protocol";

const executeFile = promisify(execFile);

export type { ProjectWorkerCapabilities };

const maxExecutables = 8192;
// The executables whose versions are worth reporting to the model. Probing
// is bounded to this shortlist so discovery stays cheap.
const versionProbeNames = [
  "orba-node", "node", "npm", "npx", "pnpm", "yarn", "bun", "deno",
  "python3", "python", "git", "curl", "unzip", "zip", "tar",
];

async function probeVersion(path: string): Promise<string | undefined> {
  const { stdout } = await executeFile(path, ["--version"], {
    timeout: 1500,
    killSignal: "SIGKILL",
    maxBuffer: 4096,
    env: {},
  });
  const line = stdout.split("\n")[0]?.trim();
  return line ? line.slice(0, 160) : undefined;
}

/**
 * Measure the worker's real executable inventory: every executable file in
 * the directories the sandbox PATH resolves against, plus versions for the
 * shortlist above. Nothing here is assumed; a directory that cannot be read
 * contributes nothing, and callers must treat a failed discovery as a
 * visible failure rather than falling back to guessing.
 */
export async function discoverProjectWorkerCapabilities(options: {
  pathDirs?: readonly string[];
  probeVersion?: (path: string) => Promise<string | undefined>;
} = {}): Promise<ProjectWorkerCapabilities> {
  const dirs = options.pathDirs ?? projectWorkerPathDirs;
  const probe = options.probeVersion ?? probeVersion;
  const found = new Map<string, string>();
  for (const dir of dirs) {
    const entries = await readdir(dir).catch(() => [] as string[]);
    for (const entry of entries) {
      if (found.has(entry) || found.size >= maxExecutables) continue;
      const path = join(dir, entry);
      const info = await stat(path).catch(() => undefined);
      if (info?.isFile() && (info.mode & 0o111) !== 0) found.set(entry, path);
    }
  }
  if (!found.size) throw new Error("Project worker executable inventory is empty");
  const versions: Record<string, string> = {};
  for (const name of versionProbeNames) {
    const path = found.get(name);
    if (!path) continue;
    const version = await probe(path).catch(() => undefined);
    if (version) versions[name] = version;
  }
  return { executables: [...found.keys()].sort(), versions };
}

let cached: Promise<ProjectWorkerCapabilities> | undefined;

/** Process-lifetime cached inventory; a failed discovery is not cached. */
export function projectWorkerCapabilities(): Promise<ProjectWorkerCapabilities> {
  cached ??= discoverProjectWorkerCapabilities().catch((error) => {
    cached = undefined;
    throw error;
  });
  return cached;
}

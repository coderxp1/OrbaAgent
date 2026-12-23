import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  projectCapabilitiesEndpoint,
  projectResultSignatureHeader,
  projectWorkerSignature,
  verifyProjectWorkerResult,
  type ProjectWorkerCapabilities,
} from "@orbaagent/shared/project-worker-protocol";
import { dispatchProjectOverSsh } from "./project-worker-ssh";

export type WorkerCapabilities = ProjectWorkerCapabilities;

const executableName = /^[^\s/\\]{1,128}$/;

export function parseWorkerCapabilities(body: string, requestId: string): WorkerCapabilities {
  const reply = JSON.parse(body);
  if (reply?.requestId !== requestId || !reply.capabilities ||
      !Array.isArray(reply.capabilities.executables) ||
      reply.capabilities.executables.length < 1 || reply.capabilities.executables.length > 8192 ||
      reply.capabilities.executables.some((name: unknown) =>
        typeof name !== "string" || !executableName.test(name)) ||
      new Set(reply.capabilities.executables).size !== reply.capabilities.executables.length)
    throw new Error("Invalid worker capabilities");
  const versions = reply.capabilities.versions;
  if (!versions || typeof versions !== "object" || Array.isArray(versions) ||
      Object.keys(versions).length > 64 ||
      Object.values(versions).some((value) => typeof value !== "string" || value.length > 160))
    throw new Error("Invalid worker capability versions");
  return { executables: [...reply.capabilities.executables].sort(), versions };
}

/**
 * Ask the worker for its measured executable inventory over the signed
 * worker protocol (SSH relay or private HTTPS, same as commands). Any
 * failure throws: callers must surface it, never guess an inventory.
 */
export async function fetchWorkerCapabilities(
  env: Readonly<Record<string, string | undefined>>,
  tenantId: string,
  signal: AbortSignal,
): Promise<WorkerCapabilities> {
  const keyFile = env.ORBA_PROJECT_WORKER_KEY_FILE;
  if (!keyFile) throw new Error("Worker capabilities unavailable");
  const key = await readFile(keyFile);
  if (key.length < 32) throw new Error("Invalid worker key");
  const requestId = randomUUID();
  const body = JSON.stringify({
    tenantId, taskId: "capabilities", requestId,
    expiresAt: Date.now() + 20_000, argv: ["capabilities"],
  });
  const authorization = "OrbaWorker " + projectWorkerSignature(key, projectCapabilitiesEndpoint, body).toString("hex");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(42_000)]);
  const sshConfig = env.ORBA_PROJECT_WORKER_SSH_CONFIG_FILE;
  let response: Response;
  if (sshConfig) {
    response = await dispatchProjectOverSsh(sshConfig, { body, headers: { authorization } }, deadline, "capabilities");
  } else {
    const origin = URL.parse(env.ORBA_PROJECT_WORKER_ORIGIN ?? "");
    if (!origin || origin.protocol !== "https:" || origin.username || origin.password ||
        origin.pathname !== "/" || origin.search || origin.hash)
      throw new Error("Worker capabilities unavailable");
    response = await fetch(new URL(projectCapabilitiesEndpoint, origin), {
      method: "POST",
      headers: { "content-type": "application/json", authorization },
      body, redirect: "error", signal: deadline,
    });
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Project worker rejected the capabilities request");
  }
  const text = await response.text();
  if (!verifyProjectWorkerResult(key, projectCapabilitiesEndpoint, text, response.headers.get(projectResultSignatureHeader)))
    throw new Error("Project worker capabilities could not be authenticated");
  return parseWorkerCapabilities(text, requestId);
}

const cache = new Map<string, { pending: Promise<WorkerCapabilities>; fetchedAt: number }>();

/**
 * The inventory describes the worker's live filesystem, which changes
 * when the worker environment is provisioned (executables installed,
 * runtimes added). A process-lifetime cache made such a change
 * invisible until the web container restarted — observed live on
 * staging 2026-12-07, where a worker-side install stayed rejected
 * for hours. Entries therefore expire after a short TTL and are
 * re-measured; in-flight requests still share one fetch.
 */
const CAPABILITIES_TTL_MS = 60_000;

function cacheKey(env: Readonly<Record<string, string | undefined>>) {
  return JSON.stringify([
    env.ORBA_PROJECT_WORKER_KEY_FILE ?? "",
    env.ORBA_PROJECT_WORKER_SSH_CONFIG_FILE ?? env.ORBA_PROJECT_WORKER_ORIGIN ?? "",
  ]);
}

/**
 * The inventory is a property of the worker, not of a request, so it is
 * cached per worker for the life of the web process. Failures are evicted
 * immediately so the next command retries instead of reusing a failure.
 */
export function getWorkerCapabilities(
  env: Readonly<Record<string, string | undefined>>,
  tenantId: string,
  signal: AbortSignal,
): Promise<WorkerCapabilities> {
  const key = cacheKey(env);
  const existing = cache.get(key);
  if (existing && Date.now() - existing.fetchedAt < CAPABILITIES_TTL_MS) {
    return existing.pending;
  }
  const entry = { pending: fetchWorkerCapabilities(env, tenantId, signal), fetchedAt: Date.now() };
  cache.set(key, entry);
  entry.pending.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return entry.pending;
}

export function clearWorkerCapabilitiesCache() {
  cache.clear();
}

const notable = ["orba-node", "node", "npm", "npx", "pnpm", "yarn", "bun", "deno",
  "python3", "git", "curl", "unzip", "zip", "tar"];

/** Concise, bounded summary of the measured inventory for the model. */
export function summarizeWorkerCapabilities(capabilities: WorkerCapabilities): string {
  const names = capabilities.executables;
  const listed = [...new Set([...names.filter((name) => notable.includes(name)), ...names])].slice(0, 48);
  const parts = listed.map((name) =>
    capabilities.versions[name] ? `${name} (${capabilities.versions[name]})` : name);
  return `Project worker executables (${names.length} reported by the worker): ${parts.join(", ")}` +
    `${names.length > listed.length ? `, and ${names.length - listed.length} more` : ""}.`;
}

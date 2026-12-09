import { createHmac, timingSafeEqual } from "node:crypto";

export interface ProjectCommandRequest {
  tenantId: string;
  taskId: string;
  requestId: string;
  expiresAt: number;
  argv: string[];
  /**
   * Optional per-command environment for the vm-direct execution
   * profile. Carried inside the signed request body; the worker
   * enforces its own allowlist and never persists the values. The
   * sandbox profile ignores this field entirely.
   */
  env?: Record<string, string>;
}

export const projectCommandEndpoint = "/v1/project-command";
export const projectCapabilitiesEndpoint = "/v1/project-capabilities";
/**
 * Read-only query for the dispatch the worker's replay checkpoint
 * currently names — the only dispatch a snapshot request may use.
 * The web tier used to guess that dispatch from its own dispatch
 * records; the records and the checkpoint diverge whenever a
 * dispatch row's state no longer matches the worker's verified
 * outcome, after which every review snapshot was refused and the
 * project could never be reviewed or promoted (Form & Fold,
 * 2026-12-09). The worker is the only authority on its checkpoint,
 * so the review now asks.
 */
export const projectCheckpointEndpoint = "/v1/project-checkpoint";

/** Directories the sandboxed project command PATH resolves against, in order. */
export const projectWorkerPathDirs = ["/usr/bin", "/bin"] as const;

export interface ProjectWorkerCapabilities {
  executables: string[];
  versions: Record<string, string>;
}

export type ExecutableAvailability = "available" | "unavailable" | "unchecked";

/**
 * Decide whether an argv[0] can be resolved from the worker's reported
 * executable inventory. Bare names and absolute paths inside the worker PATH
 * directories are checked against the inventory. Workspace-relative paths
 * (./run.sh, tools/build) cannot be judged from the inventory and are
 * "unchecked": they run, and any failure is the command's own result.
 */
export function executableAvailability(
  executables: Iterable<string>,
  argv0: string,
): ExecutableAvailability {
  const inventory = executables instanceof Set ? executables : new Set(executables);
  const slash = argv0.lastIndexOf("/");
  if (slash === -1) return inventory.has(argv0) ? "available" : "unavailable";
  if (argv0.startsWith("/")) {
    const dir = argv0.slice(0, slash) || "/";
    if ((projectWorkerPathDirs as readonly string[]).includes(dir))
      return inventory.has(argv0.slice(slash + 1)) ? "available" : "unavailable";
  }
  return "unchecked";
}

/** Precise rejection text naming what the worker actually offers instead. */
export function unavailableExecutableMessage(executables: readonly string[], argv0: string) {
  const sorted = [...executables].sort();
  const shown = sorted.slice(0, 64);
  return (
    `Executable '${argv0}' is not available on the project worker. ` +
    `Available executables (${sorted.length}): ${shown.join(", ")}` +
    `${sorted.length > shown.length ? `, and ${sorted.length - shown.length} more` : ""}. ` +
    "Use one of these executables, or save the step as a project file and run it with an available interpreter."
  );
}

/** Generic endpoint-bound signatures, as used by the snapshot and capabilities endpoints. */
export function projectWorkerSignature(key: Buffer, endpoint: string, body: Buffer | string) {
  return createHmac("sha256", key).update("POST " + endpoint + "\n").update(body).digest();
}

export function projectWorkerResultSignature(key: Buffer, endpoint: string, body: Buffer | string) {
  return createHmac("sha256", key).update("RESULT " + endpoint + "\n").update(body).digest();
}

export function verifyProjectWorkerResult(
  key: Buffer,
  endpoint: string,
  body: string,
  signature: string | null,
) {
  return signature !== null && /^[a-f0-9]{64}$/.test(signature) &&
    timingSafeEqual(Buffer.from(signature, "hex"), projectWorkerResultSignature(key, endpoint, body));
}

export function projectCommandSignature(key: Buffer, body: Buffer | string) {
  return createHmac("sha256", key)
    .update("POST " + projectCommandEndpoint + "\n")
    .update(body)
    .digest();
}

export function projectCommandRequest(key: Buffer, request: ProjectCommandRequest) {
  if (key.length < 32) throw new Error("Worker signing key requires at least 32 bytes");
  const body = JSON.stringify(request);
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "OrbaWorker " + projectCommandSignature(key, body).toString("hex"),
    },
    body,
  };
}

export const projectResultSignatureHeader = "x-orba-worker-result";

export function projectResultSignature(key: Buffer, body: Buffer | string) {
  return createHmac("sha256", key).update("RESULT " + projectCommandEndpoint + "\n").update(body).digest();
}

export function verifyProjectResult(key: Buffer, body: string, signature: string | null) {
  return signature !== null && /^[a-f0-9]{64}$/.test(signature) &&
    timingSafeEqual(Buffer.from(signature, "hex"), projectResultSignature(key, body));
}

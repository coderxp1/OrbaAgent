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
export const projectSnapshotEndpoint = "/v1/project-snapshot";

/**
 * The ONE snapshot size budget, shared by the worker that produces
 * the snapshot, the web tier that verifies it, and the artifact
 * store that publishes it. It used to be three independent hard-coded
 * 64 MiB constants, and the incident history is a staircase of single
 * caps being raised while the others stayed (16 MB, then the relay's
 * 24 MB, then 64 MB): battery build 4 (2026-12-09) lost a completed
 * modification because the workspace reached 78.5 MB and every layer
 * refused the snapshot. 128 MiB, defined once, here.
 */
export const projectSnapshotMaxBytes = 128 * 1024 * 1024;

/**
 * Structured snapshot refusal, returned by the worker as the JSON
 * error body instead of the catch-all 503: the web tier surfaces the
 * concrete reason (and the repair loop can quote it to the agent)
 * instead of collapsing every refusal into "Snapshot unavailable".
 */
export type ProjectSnapshotErrorCode =
  | "snapshot_too_large"
  | "snapshot_too_many_files"
  | "snapshot_tree_too_deep"
  | "snapshot_invalid_tree"
  | "snapshot_invalid_file"
  | "snapshot_changed_during_read";

export interface ProjectSnapshotErrorBody {
  error: ProjectSnapshotErrorCode;
  /** Total bytes of the files the snapshot would carry (size failures). */
  bytes?: number;
  /** The budget the total was measured against (size failures). */
  budget?: number;
  /** The largest included files, biggest first (size failures). */
  largest?: Array<{ path: string; bytes: number }>;
}

const projectSnapshotErrorCodes: readonly string[] = [
  "snapshot_too_large",
  "snapshot_too_many_files",
  "snapshot_tree_too_deep",
  "snapshot_invalid_tree",
  "snapshot_invalid_file",
  "snapshot_changed_during_read",
] satisfies ProjectSnapshotErrorCode[];

export function isProjectSnapshotErrorBody(value: unknown): value is ProjectSnapshotErrorBody {
  if (typeof value !== "object" || value === null) return false;
  const error = (value as { error?: unknown }).error;
  // Exact code membership, not a prefix: the worker's other
  // snapshot-adjacent refusals (snapshot_dispatch_is_not_current)
  // are a different, older vocabulary and must keep their existing
  // handling on the web tier.
  return typeof error === "string" && projectSnapshotErrorCodes.includes(error);
}

/** Human-readable one-line form of a structured snapshot refusal. */
export function describeProjectSnapshotError(body: ProjectSnapshotErrorBody): string {
  const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  switch (body.error) {
    case "snapshot_too_large": {
      const largest = body.largest?.length
        ? ` Largest files: ${body.largest.map((file) => `${file.path} (${mib(file.bytes)})`).join(", ")}.`
        : "";
      return `Snapshot too large: the workspace snapshot is ${mib(body.bytes ?? 0)} and the limit is ${mib(body.budget ?? projectSnapshotMaxBytes)}.${largest}`;
    }
    case "snapshot_too_many_files":
      return "Snapshot refused: the workspace holds more files than a snapshot may carry.";
    case "snapshot_tree_too_deep":
      return "Snapshot refused: the workspace folder tree is too deep.";
    case "snapshot_invalid_tree":
      return "Snapshot refused: the workspace contains an entry the snapshot cannot carry (a link, an unreadable name, or too many entries).";
    case "snapshot_invalid_file":
      return "Snapshot refused: a workspace file changed type or is linked from more than one place.";
    case "snapshot_changed_during_read":
      return "Snapshot refused: a workspace file changed while the snapshot was being read.";
    default:
      return `Snapshot refused: ${body.error}`;
  }
}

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

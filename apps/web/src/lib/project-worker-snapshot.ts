import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  describeProjectSnapshotError,
  isProjectSnapshotErrorBody,
  projectResultSignatureHeader,
  projectSnapshotMaxBytes,
  type ProjectSnapshotErrorBody,
} from "@orbaagent/shared/project-worker-protocol";
import { dispatchProjectOverSsh } from "./project-worker-ssh";
import { projectFontStagingPath } from "./project-fonts";
import { publishProjectSnapshot } from "./project-worker-artifacts";

interface SnapshotScope {
  tenant: string;
  owner: string;
  project: string;
}

/**
 * The snapshot is authentic and well-formed, but the workspace
 * holds nothing to deliver (an empty workspace, or only staged
 * font files). Callers that review "whatever the run produced"
 * treat this as a clean skip; callers that were explicitly asked
 * to publish or review treat it as the failure it is for them.
 * Kept distinct from genuine scope/integrity failures, which
 * must keep surfacing as errors (a commands-only conversation
 * once earned a failed "Delivering website" step and a repair
 * loop demanding a website that never existed, 2026-12-09).
 */
export class EmptySnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmptySnapshotError";
  }
}

/**
 * The worker refused the snapshot and said why (cycle 111): a
 * structured refusal (too large, too many files, an invalid tree…)
 * carried back as the error body. The message names the concrete
 * cause so the bridge review's outcome — and the repair prompt that
 * quotes it — can act on it. Before this, every non-200 collapsed
 * into "Snapshot unavailable for this dispatch", which is now
 * reserved for refusals that carry no reason (a stale checkpoint's
 * 409, an auth or lease failure) and genuine transport failures.
 */
export class SnapshotRefusedError extends Error {
  readonly status: number;
  readonly code: ProjectSnapshotErrorBody["error"];
  readonly bytes?: number;
  readonly budget?: number;
  readonly largest?: Array<{ path: string; bytes: number }>;
  constructor(status: number, body: ProjectSnapshotErrorBody) {
    super(describeProjectSnapshotError(body));
    this.name = "SnapshotRefusedError";
    this.status = status;
    this.code = body.error;
    this.bytes = body.bytes;
    this.budget = body.budget;
    this.largest = body.largest;
  }
}

/**
 * The snapshot fetch failed as INFRASTRUCTURE, not as a verdict
 * on the workspace (cycle 150, ChatGPT reply #23): the worker
 * answered the fetch with a bare refusal that carries no reason
 * (a stale checkpoint's 409, an auth or lease failure). Kept as
 * its own class so the bridge review can tell this failure apart
 * from a structured refusal (SnapshotRefusedError — a concrete,
 * agent-actionable verdict on the workspace) and from an
 * integrity failure (a signature/scope/sha mismatch inside
 * verifySnapshot — a hard stop the recovery must never retry
 * past). The message is the historical string, unchanged: the
 * review's outcome token and the repair prompts quote it.
 */
export class SnapshotUnavailableError extends Error {
  constructor() {
    super("Snapshot unavailable for this dispatch");
    this.name = "SnapshotUnavailableError";
  }
}

/** Whether an error thrown out of a snapshot fetch is the
 * infrastructure unavailability above. The class is what
 * production throws; a bare Error carrying the exact message is
 * accepted too, because the review's test seams (and older
 * fakes) throw the message without the class. Any other error —
 * a structured refusal, an integrity failure, a transport
 * error — is NOT this failure and earns no infrastructure
 * recovery. */
export function isSnapshotUnavailableError(error: unknown): boolean {
  return (
    error instanceof SnapshotUnavailableError ||
    (error instanceof Error &&
      error.message === "Snapshot unavailable for this dispatch")
  );
}

export function verifySnapshot(key: Buffer, body: string, signature: string | null,
  scope: SnapshotScope, dispatchId: string, requestId: string) {
  const expected = createHmac("sha256", key).update("RESULT /v1/project-snapshot\n").update(body).digest();
  if (!signature || !/^[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(expected, Buffer.from(signature, "hex"))) throw new Error("Invalid snapshot signature");
  const reply = JSON.parse(body);
  if (reply.requestId !== requestId || reply.taskId !== scope.project || reply.tenantId !== scope.tenant ||
      reply.dispatchId !== dispatchId || !Array.isArray(reply.files) || reply.files.length > 256)
    throw new Error("Invalid snapshot scope or manifest");
  if (!reply.files.length) throw new EmptySnapshotError("Snapshot contains no files");
  const files = new Map<string, Uint8Array>();
  let total = 0;
  for (const file of reply.files) {
    if (typeof file?.path !== "string" || typeof file.base64 !== "string" || files.has(file.path))
      throw new Error("Invalid snapshot entry");
    const bytes = Buffer.from(file.base64, "base64");
    total += bytes.length;
    if (total > projectSnapshotMaxBytes || bytes.toString("base64") !== file.base64 ||
        createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw new Error("Snapshot integrity check failed");
    files.set(file.path, bytes);
  }
  for (const path of files.keys()) if (projectFontStagingPath.test(path)) files.delete(path);
  if (!files.size) throw new EmptySnapshotError("Empty project snapshot");
  return {files,captures:reply.captures as unknown};
}

export async function fetchProjectSnapshot(scope: SnapshotScope, dispatchId: string, signal: AbortSignal, review = false, config = process.env.ORBA_PROJECT_WORKER_SSH_CONFIG_FILE) {
  const keyPath = process.env.ORBA_PROJECT_WORKER_KEY_FILE;
  if (!config || !keyPath) throw new Error("Private transfer unavailable");
  const key = await readFile(keyPath);
  if (key.length < 32) throw new Error("Invalid worker key");
  const requestId = randomUUID();
  const body = JSON.stringify({ tenantId: scope.tenant, taskId: scope.project, dispatchId, requestId,
    expiresAt: Date.now() + 20000, argv: [review ? "review" : "snapshot"] });
  const auth = createHmac("sha256", key).update("POST /v1/project-snapshot\n").update(body).digest("hex");
  const response = await dispatchProjectOverSsh(config, {body, headers: {authorization: "OrbaWorker " + auth}}, signal, "snapshot");
  if (response.status !== 200) {
    // A structured refusal names its cause (cycle 111); surface it
    // verbatim. Only a refusal without one — or a transport failure,
    // which throws out of dispatchProjectOverSsh before this point —
    // keeps the generic message.
    let refusal: unknown;
    try {
      refusal = JSON.parse(await response.text());
    } catch {
      refusal = undefined;
    }
    if (isProjectSnapshotErrorBody(refusal)) throw new SnapshotRefusedError(response.status, refusal);
    throw new SnapshotUnavailableError();
  }
  return verifySnapshot(key, await response.text(), response.headers.get(projectResultSignatureHeader), scope, dispatchId, requestId);
}

/**
 * Ask the worker which dispatch its replay checkpoint currently
 * names — the only dispatch a snapshot request may use. Returns the
 * dispatch id, or null when the worker reports no verified state
 * (the last command failed, was interrupted, or none has run).
 * Throws on transport or protocol failure (an older worker without
 * the endpoint, a relay that does not forward the operation):
 * callers fall back to the dispatch-record anchors, exactly as
 * before this query existed. The answer is verified the same way
 * as a snapshot reply: result signature plus echoed scope.
 */
export async function fetchProjectCheckpoint(scope: SnapshotScope, signal: AbortSignal, config = process.env.ORBA_PROJECT_WORKER_SSH_CONFIG_FILE) {
  const keyPath = process.env.ORBA_PROJECT_WORKER_KEY_FILE;
  if (!config || !keyPath) throw new Error("Private transfer unavailable");
  const key = await readFile(keyPath);
  if (key.length < 32) throw new Error("Invalid worker key");
  const requestId = randomUUID();
  const body = JSON.stringify({ tenantId: scope.tenant, taskId: scope.project, requestId,
    expiresAt: Date.now() + 20000 });
  const auth = createHmac("sha256", key).update("POST /v1/project-checkpoint\n").update(body).digest("hex");
  const response = await dispatchProjectOverSsh(config, {body, headers: {authorization: "OrbaWorker " + auth}}, signal, "checkpoint");
  if (response.status !== 200) throw new Error("Worker checkpoint unavailable");
  const text = await response.text();
  const expected = createHmac("sha256", key).update("RESULT /v1/project-checkpoint\n").update(text).digest();
  const signature = response.headers.get(projectResultSignatureHeader);
  if (!signature || !/^[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(expected, Buffer.from(signature, "hex"))) throw new Error("Invalid checkpoint signature");
  const reply = JSON.parse(text);
  if (reply.requestId !== requestId || reply.taskId !== scope.project || reply.tenantId !== scope.tenant ||
      !(reply.dispatchId === null || (typeof reply.dispatchId === "string" && /^[a-f0-9-]{36}$/.test(reply.dispatchId))))
    throw new Error("Invalid checkpoint scope");
  return reply.dispatchId as string | null;
}

export function snapshotDigest(files: ReadonlyMap<string, Uint8Array>) {
  const manifest = [...files].sort(([a],[b]) => a<b ? -1 : a>b ? 1 : 0)
    .map(([path,data]) => [path,createHash("sha256").update(data).digest("hex")]);
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}

export async function collectProjectSnapshot(db: string, scope: SnapshotScope, dispatchId: string, signal: AbortSignal, trackVisualReview = false, sshConfig?: string) {
  const {files} = await fetchProjectSnapshot(scope,dispatchId,signal,false,sshConfig);
  if (trackVisualReview && ![...files.keys()].some(path=>/(^|\/)index\.html$/i.test(path)))
    throw Error("No validated HTML entry point");
  return publishProjectSnapshot(db,scope,dispatchId,files,trackVisualReview?snapshotDigest(files):undefined);
}

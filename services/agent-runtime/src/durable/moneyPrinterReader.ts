/** Read-only adapter for the inspected upstream MPT protocol, not installed-system proof.
 * No POST, DELETE, configuration change, model download or job submission exists here.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  CommandSchema,
  type DurableCommand,
  type PrincipalScope,
  assertScope,
} from "@orbaagent/shared/durable-contracts";
import type { SqliteProjectStore } from "./sqliteStore.js";
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const taskPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export interface MoneyPrinterObservation {
  providerJobId: string;
  status: "running" | "succeeded" | "failed" | "unknown";
  evidenceSha256: string;
  progress: number | null;
  artifactPaths: string[];
  reason?: string;
}
export class MoneyPrinterReader {
  readonly instanceKey: string;
  private readonly base: URL;
  readonly #token: string | undefined;
  private readonly timeoutMs: number;
  constructor(options: { baseUrl: string; apiKey?: string; timeoutMs?: number }) {
    if (typeof options.baseUrl !== "string" || options.baseUrl.length > 2048)
      throw new Error("Invalid provider URL");
    try {
      this.base = new URL(options.baseUrl);
    } catch {
      throw new Error("Invalid provider URL");
    }
    if (this.base.username || this.base.password || this.base.search || this.base.hash)
      throw new Error("Invalid provider URL");
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(this.base.hostname);
    if (this.base.protocol !== "https:" && !(this.base.protocol === "http:" && loopback))
      throw new Error("Secure provider transport required");
    this.base.pathname = this.base.pathname.replace(/\/+$/, "");
    this.#token = options.apiKey;
    if (
      this.#token !== undefined &&
      (!this.#token || this.#token.length > 4096 || /[\r\n]/.test(this.#token))
    )
      throw new Error("Invalid provider credential");
    this.timeoutMs = options.timeoutMs ?? 5000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 10000)
      throw new Error("Invalid timeout");
    this.instanceKey = sha(this.base.origin + this.base.pathname.replace(/\/+$/, ""));
  }
  private path(value: unknown, taskId: string): string {
    if (typeof value !== "string" || /[\\%]/.test(value))
      throw new Error("Unsafe provider artifact reference");
    const url = new URL(value, this.base.origin);
    if (url.origin !== this.base.origin || url.username || url.password || url.search || url.hash)
      throw new Error("Foreign provider artifact reference");
    const prefix = `${this.base.pathname.replace(/\/+$/, "")}/tasks/${taskId}/`;
    const file = url.pathname.slice(prefix.length);
    if (
      !url.pathname.startsWith(prefix) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,160}$/.test(file) ||
      file === "." ||
      file === ".."
    )
      throw new Error("Unowned provider artifact reference");
    return url.pathname;
  }
  async inspectJob(taskId: string, signal?: AbortSignal): Promise<MoneyPrinterObservation> {
    if (!taskPattern.test(taskId)) throw new Error("Invalid provider job ID");
    const unknown = (reason: string, evidence?: string): MoneyPrinterObservation => ({
      providerJobId: taskId,
      status: "unknown",
      evidenceSha256: evidence ?? sha(JSON.stringify({ taskId, reason })),
      progress: null,
      artifactPaths: [],
      reason,
    });
    try {
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const url = `${this.base.origin}${this.base.pathname.replace(/\/+$/, "")}/api/v1/tasks/${taskId}`;
      const response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: combined,
        headers: {
          accept: "application/json",
          "x-task-id": randomUUID(),
          ...(this.#token ? { "x-api-key": this.#token } : {}),
        },
      });
      if (!response.ok) {
        await response.body?.cancel();
        return unknown(`HTTP_${response.status}`);
      }
      const declared = response.headers.get("content-length");
      if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > 65536)) {
        await response.body?.cancel();
        return unknown("RESPONSE_TOO_LARGE");
      }
      if (!response.body) return unknown("EMPTY_RESPONSE");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const item = await reader.read();
          if (item.done) break;
          size += item.value.length;
          if (size > 65536) {
            await reader.cancel();
            return unknown("RESPONSE_TOO_LARGE");
          }
          chunks.push(item.value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = Buffer.concat(chunks);
      const evidence = sha(bytes);
      let value: unknown;
      try {
        value = JSON.parse(bytes.toString("utf8"));
      } catch {
        return unknown("INVALID_JSON", evidence);
      }
      if (
        !isObject(value) ||
        value.status !== 200 ||
        !isObject(value.data) ||
        value.data.task_id !== taskId
      )
        return unknown("INVALID_TASK_RESPONSE", evidence);
      const data = value.data;
      const progress = data.progress ?? 0;
      if (
        typeof progress !== "number" ||
        !Number.isFinite(progress) ||
        progress < 0 ||
        progress > 100
      )
        return unknown("INVALID_PROGRESS", evidence);
      if (data.state === 4)
        return {
          providerJobId: taskId,
          status: "running",
          progress,
          evidenceSha256: evidence,
          artifactPaths: [],
        };
      if (data.state === -1)
        return {
          providerJobId: taskId,
          status: "failed",
          progress,
          evidenceSha256: evidence,
          artifactPaths: [],
          reason: "PROVIDER_FAILED",
        };
      if (data.state !== 1) return unknown("UNSUPPORTED_PROVIDER_STATE", evidence);
      if (!Array.isArray(data.videos) || data.videos.length < 1 || data.videos.length > 5)
        return unknown("COMPLETION_WITHOUT_VIDEO", evidence);
      try {
        const paths = data.videos.map((v) => this.path(v, taskId));
        if (paths.some((p) => !p.toLowerCase().endsWith(".mp4")))
          return unknown("UNSUPPORTED_VIDEO_CONTAINER", evidence);
        return {
          providerJobId: taskId,
          status: "succeeded",
          progress,
          evidenceSha256: sha(
            JSON.stringify({ providerJobId: taskId, state: 1, artifactPaths: paths }),
          ),
          artifactPaths: paths,
        };
      } catch {
        return unknown("UNSAFE_ARTIFACT_REFERENCE", evidence);
      }
    } catch {
      return unknown(signal?.aborted ? "OBSERVATION_ABORTED" : "OBSERVATION_UNAVAILABLE");
    }
  }
}
/** Only a server worker may call this. Browser routes never accept provider IDs or observations. */
export async function reconcileMoneyPrinterJob(
  store: SqliteProjectStore,
  scope: PrincipalScope,
  command: DurableCommand,
  intentId: string,
  reader: MoneyPrinterReader,
) {
  CommandSchema.parse(command);
  assertScope(scope, command);
  const intent = await store.getDispatchForReconciliation(scope, intentId);
  if (
    intent.projectId !== command.projectId ||
    intent.binding.tool !== "moneyprinterturbo" ||
    intent.binding.targetId !== reader.instanceKey
  )
    throw new Error("Provider binding mismatch");
  if (!intent.providerJobId)
    throw new Error("Provider receipt unavailable; manual recovery required");
  const records = await store.load(scope, intent.projectId);
  const execution = records?.find((r) => r.id === intent.executionId);
  if (execution?.kind !== "execution") throw new Error("Execution unavailable");
  const observation = await reader.inspectJob(intent.providerJobId);
  const receipt = await store.reconcileProvider(command, intentId, execution.version, {
    providerJobId: observation.providerJobId,
    requestSha256: execution.requestSha256,
    status: observation.status,
    evidenceSha256: observation.evidenceSha256,
  });
  return {
    ...receipt,
    artifactVerificationRequired: observation.status === "succeeded",
    artifactPaths: observation.artifactPaths,
  };
}

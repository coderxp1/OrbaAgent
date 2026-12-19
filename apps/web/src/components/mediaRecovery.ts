import type { ChatMessage, MediaRecovery, ToolCall, ToolExecutionResult } from "@orbaagent/shared";

/**
 * Client-side recovery of durable media jobs.
 *
 * When the chat stream breaks while a media generation is pending, the server
 * keeps processing and journals the outcome. The browser recovers it by
 * polling `GET /api/media/jobs` with the identifiers it already has (its own
 * request id and, when the first event arrived, the server trace id) and
 * folds the recovered tool call/result back into the original assistant turn,
 * so the normal image/video cards render without regenerating anything.
 */
export const RECOVERY_INITIAL_INTERVAL_MS = 5_000;
export const RECOVERY_BACKOFF_AFTER_MS = 60_000;
export const RECOVERY_MAX_INTERVAL_MS = 10_000;
export const RECOVERY_MAX_TOTAL_MS = 15 * 60_000;
/** Give up when the server has registered no job for the request within this window. */
export const RECOVERY_NO_JOB_GRACE_MS = 90_000;
/** A persisted recovery marker older than this is not resumed automatically. */
export const RECOVERY_RESUME_WINDOW_MS = 30 * 60_000;

export interface RecoveredMediaJob {
  jobId: string;
  traceId: string;
  requestId: string | null;
  toolCallId: string;
  toolName: string;
  kind: "image" | "video";
  status: "running" | "delivered" | "completed" | "failed" | "interrupted";
  /** Provider-reported render progress (0-100); null/absent when not reported. */
  progress?: number | null;
  terminal: boolean;
  recoveryState: string;
  prompt: string | null;
  artifact: {
    url: string;
    sha256: string | null;
    verified: boolean;
    retained: boolean;
    finalized: boolean;
  } | null;
  error: { code: string; message: string } | null;
  toolCall: ToolCall;
  toolResult: ToolExecutionResult | null;
}

export interface RecoveryIds {
  requestId?: string;
  traceId?: string;
}

export function nextPollDelay(elapsedMs: number): number {
  return elapsedMs >= RECOVERY_BACKOFF_AFTER_MS
    ? RECOVERY_MAX_INTERVAL_MS
    : RECOVERY_INITIAL_INTERVAL_MS;
}

export type RecoveryOutcome = "pending" | "recovered" | "failed";

export function recoveryOutcome(jobs: RecoveredMediaJob[]): RecoveryOutcome {
  if (jobs.length === 0) return "pending";
  if (jobs.some((j) => !j.terminal)) return "pending";
  return jobs.some((j) => j.status === "completed") ? "recovered" : "failed";
}

/** Fold recovered jobs into the assistant message. Never duplicates tool calls/results. */
export function applyRecoveredJobs(
  message: ChatMessage,
  jobs: RecoveredMediaJob[],
  marker?: Partial<MediaRecovery>,
): ChatMessage {
  const toolCalls = [...(message.toolCalls ?? [])];
  const toolResults = [...(message.toolResults ?? [])];
  for (const job of jobs) {
    if (!toolCalls.some((tc) => tc.id === job.toolCallId)) toolCalls.push(job.toolCall);
    if (!job.terminal || !job.toolResult) continue;
    const idx = toolResults.findIndex((tr) => tr.toolCallId === job.toolCallId);
    const result: ToolExecutionResult = { ...job.toolResult, toolCallId: job.toolCallId };
    if (idx >= 0) {
      // Replace a provisional "connection closed" failure with the real outcome.
      if (!toolResults[idx].success || result.success) toolResults[idx] = result;
    } else toolResults.push(result);
  }
  const previous = message.mediaRecovery;
  const mediaRecovery: MediaRecovery | undefined =
    previous || marker
      ? {
          requestId: marker?.requestId ?? previous?.requestId ?? "",
          traceId: marker?.traceId ?? previous?.traceId ?? jobs[0]?.traceId,
          status: marker?.status ?? previous?.status ?? "recovering",
          startedAt: marker?.startedAt ?? previous?.startedAt ?? new Date().toISOString(),
          attempts: marker?.attempts ?? previous?.attempts ?? 0,
          note: marker?.note ?? previous?.note,
        }
      : undefined;
  return { ...message, toolCalls, toolResults, ...(mediaRecovery ? { mediaRecovery } : {}) };
}

export function recoveryQuery(ids: RecoveryIds): string {
  const params = new URLSearchParams();
  if (ids.traceId) params.set("traceId", ids.traceId);
  if (ids.requestId) params.set("requestId", ids.requestId);
  return params.toString();
}

/**
 * One poll. Returns `null` when the server knows no job for these ids (404),
 * the job list otherwise. Throws on network failure so the caller can retry.
 */
export async function fetchMediaJobs(
  ids: RecoveryIds,
  fetchImpl: typeof fetch = fetch,
): Promise<RecoveredMediaJob[] | null> {
  const query = recoveryQuery(ids);
  if (!query) return null;
  const response = await fetchImpl(`/api/media/jobs?${query}`, {
    headers: { accept: "application/json" },
    cache: "no-store",
  });
  if (response.status === 404) return null;
  if (response.status === 401) throw Object.assign(new Error("unauthorized"), { fatal: true });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = (await response.json()) as { jobs?: RecoveredMediaJob[] };
  return Array.isArray(data.jobs) ? data.jobs : [];
}

/**
 * The caller's full media job history for one conversation, including jobs
 * completed long after the recovery resume window (e.g. finished by the
 * server's background reconciler while no client was connected). Returns
 * `null` when the server knows no jobs for the conversation (404).
 */
export async function fetchMediaJobHistory(
  conversationId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RecoveredMediaJob[] | null> {
  if (!conversationId) return null;
  const response = await fetchImpl(
    `/api/media/jobs?conversationId=${encodeURIComponent(conversationId)}`,
    { headers: { accept: "application/json" }, cache: "no-store" },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = (await response.json()) as { jobs?: RecoveredMediaJob[] };
  return Array.isArray(data.jobs) ? data.jobs : [];
}

/**
 * Fold history jobs back into their original assistant turns, matched by
 * tool call id or by the recovery marker's trace/request ids. Jobs whose
 * turn cannot be found are skipped — history never invents a message.
 * Returns the original array when nothing changed.
 */
export function foldHistoryJobs(
  messages: ChatMessage[],
  jobs: RecoveredMediaJob[],
): ChatMessage[] {
  let next = messages;
  let changed = false;
  for (const job of jobs) {
    const idx = next.findIndex(
      (message) =>
        message.role === "assistant" &&
        ((message.toolCalls ?? []).some((tc) => tc.id === job.toolCallId) ||
          (message.mediaRecovery !== undefined &&
            (message.mediaRecovery.traceId === job.traceId ||
              (job.requestId !== null && message.mediaRecovery.requestId === job.requestId)))),
    );
    if (idx < 0) continue;
    const folded = applyRecoveredJobs(next[idx], [job]);
    if (!changed) {
      next = [...next];
      changed = true;
    }
    next[idx] = folded;
  }
  return changed ? next : messages;
}

export interface RunRecoveryOptions {
  ids: RecoveryIds;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onJobs?: (jobs: RecoveredMediaJob[], attempt: number) => void;
}

export type RunRecoveryResult =
  | { outcome: "recovered" | "failed"; jobs: RecoveredMediaJob[]; attempts: number }
  | { outcome: "exhausted"; jobs: RecoveredMediaJob[]; attempts: number; reason: string }
  | { outcome: "aborted"; jobs: RecoveredMediaJob[]; attempts: number };

/** Poll until every job is terminal, the budget is spent, or the caller aborts. */
export async function runMediaRecovery(options: RunRecoveryOptions): Promise<RunRecoveryResult> {
  const sleep = options.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? (() => Date.now());
  const started = now();
  let attempts = 0;
  let lastJobs: RecoveredMediaJob[] = [];
  let sawJob = false;
  while (!options.signal?.aborted) {
    attempts++;
    try {
      const jobs = await fetchMediaJobs(options.ids, options.fetchImpl);
      if (jobs && jobs.length > 0) {
        sawJob = true;
        lastJobs = jobs;
        options.onJobs?.(jobs, attempts);
        const outcome = recoveryOutcome(jobs);
        if (outcome !== "pending") return { outcome, jobs, attempts };
      }
    } catch (error) {
      if ((error as { fatal?: boolean }).fatal)
        return { outcome: "exhausted", jobs: lastJobs, attempts, reason: "Session expired" };
      // transient network failure: keep polling within the budget
    }
    const elapsed = now() - started;
    if (!sawJob && elapsed >= RECOVERY_NO_JOB_GRACE_MS)
      return {
        outcome: "exhausted",
        jobs: lastJobs,
        attempts,
        reason: "No media job was registered for this request",
      };
    if (elapsed >= RECOVERY_MAX_TOTAL_MS)
      return { outcome: "exhausted", jobs: lastJobs, attempts, reason: "Recovery window elapsed" };
    await sleep(nextPollDelay(elapsed));
  }
  return { outcome: "aborted", jobs: lastJobs, attempts };
}

/** Whether a persisted conversation still has a recovery worth resuming. */
export function pendingRecovery(messages: ChatMessage[]): {
  message: ChatMessage;
  ids: RecoveryIds;
} | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    const marker = message.mediaRecovery;
    if (!marker || marker.status !== "recovering") return null;
    if (Date.now() - Date.parse(marker.startedAt) > RECOVERY_RESUME_WINDOW_MS) return null;
    return { message, ids: { requestId: marker.requestId, traceId: marker.traceId } };
  }
  return null;
}

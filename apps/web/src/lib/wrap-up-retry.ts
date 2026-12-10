/**
 * Bounded retry for the wrap-up summary call (cycle 117,
 * 2026-12-10).
 *
 * The wrap-up is a summary-only Langdock call the platform makes
 * when a worked run ends without a closing answer (chat route),
 * and for every resumed video run (run-resume). Battery attempt 5
 * build 3 (Kissa Sora, session_1796888052698) lost its closing
 * summary entirely: the single wrap-up call failed with
 * LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503 — a transient provider
 * failure — and the route's catch simply logged it and fell
 * through to the platform's last-resort sentence, so a fully
 * delivered build closed on "Your 8 images are ready" instead of
 * the agent's account of the website.
 *
 * The retry lives at the wrap-up call sites, not inside
 * runLangdockPrimaryChat: re-issuing the wrap-up is safe (it is
 * summary-only and starts no new work), while the primary call
 * must never be silently re-run from here. It is also keyed on
 * the error codes the Langdock agent-API client actually
 * surfaces: the client remaps transport HTTP failures to
 * LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_<status> before they
 * propagate (services/agent-runtime langdock-agent-api), so a
 * classifier looking only for bare HTTP_503 would never fire —
 * the same reason the one-shot retry inside langdock-primary's
 * runCallWithRetry only ever sees TRANSPORT_TIMEOUT in practice.
 *
 * Policy: up to two retries with short backoff (2s, 5s), only on
 * transient provider failures (502/503/504 in either code form,
 * or a transport timeout/failure). A user abort is never
 * retried, and a non-transient error (unauthorized, unmapped
 * profile, empty result) fails immediately. When every attempt
 * fails, the last error propagates and the caller closes the run
 * exactly as before — delivery stands, no summary is fabricated.
 */

const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "TRANSPORT_TIMEOUT",
  "TRANSPORT_FAILED",
  "HTTP_502",
  "HTTP_503",
  "HTTP_504",
  "LANGDOCK_AGENT_API_UNAVAILABLE",
  "LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_502",
  "LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_503",
  "LANGDOCK_AGENT_API_UNAVAILABLE_HTTP_504",
]);

/**
 * True when an error from a Langdock agent-API call is a
 * transient provider failure worth one more attempt. Reads the
 * structured `code` when present (HubError carries one) and
 * falls back to the message, which for HubError is the code.
 */
export function isTransientLangdockError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; name?: unknown; message?: unknown };
  if (candidate.name === "AbortError") return false;
  const code =
    typeof candidate.code === "string"
      ? candidate.code
      : typeof candidate.message === "string"
        ? candidate.message
        : "";
  return TRANSIENT_CODES.has(code);
}

export interface WrapUpRetryOptions {
  /** Backoff before each retry; its length is the retry budget.
   * Defaults to two retries: 2s, then 5s. */
  delaysMs?: readonly number[];
  /** The run's abort signal: an aborted run is never retried. */
  signal?: AbortSignal;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Called before each retry sleep, for the caller's logging. */
  onRetry?: (error: unknown, retryNumber: number) => void;
}

const DEFAULT_DELAYS_MS: readonly number[] = [2_000, 5_000];

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Run a wrap-up attempt, retrying transient provider failures
 * with bounded backoff. Resolves with the first success; rejects
 * with the last error when the budget is spent, the error is not
 * transient, or the run was aborted.
 */
export async function retryWrapUpCall<T>(
  attempt: () => Promise<T>,
  options: WrapUpRetryOptions = {},
): Promise<T> {
  const delays = options.delaysMs ?? DEFAULT_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  let retriesUsed = 0;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (
        retriesUsed >= delays.length ||
        options.signal?.aborted ||
        !isTransientLangdockError(error)
      ) {
        throw error;
      }
      const delay = delays[retriesUsed]!;
      retriesUsed += 1;
      options.onRetry?.(error, retriesUsed);
      await sleep(delay);
      if (options.signal?.aborted) throw error;
    }
  }
}

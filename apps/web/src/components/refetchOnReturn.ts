/**
 * Refetch-on-return triggers (stability backlog items 7 and 8).
 *
 * Several client surfaces hold server state that can change while
 * the page is open but unattended — a background run finishing, a
 * permission dispatch posting its outcome note, a reconciliation
 * promoting a version. The surfaces fetch on mount and poll only
 * while a run is visibly active, so a change that lands while the
 * tab is backgrounded, frozen, restored from the back/forward
 * cache, or simply idle is never observed until a manual reload
 * (battery evidence: the cycle-126 P1 proof's dispatch note existed
 * server-side for minutes in front of an open page that never
 * rendered it; attempt 13 build 4's promoted version never
 * auto-opened its panel after the disconnect test).
 *
 * The shared remedy is one trigger: when the user RETURNS to the
 * page — window focus, tab visible again, or a pageshow (which is
 * the only event a bfcache restore guarantees) — the surface
 * refetches. The three events routinely fire together for a single
 * return, so invocations are throttled to one per
 * REFETCH_ON_RETURN_MIN_INTERVAL_MS; a return the throttle swallows
 * is harmless, because the state it would have fetched is fetched
 * by the invocation that passed.
 */

export const REFETCH_ON_RETURN_MIN_INTERVAL_MS = 2_000;

/** Pure throttle decision, exported for tests: a return refetch is
 * due when at least the minimum interval has elapsed since the
 * last one (the initial lastRefetchAt of 0 makes the first return
 * always due). */
export function shouldRefetchOnReturn(lastRefetchAt: number, now: number): boolean {
  return now - lastRefetchAt >= REFETCH_ON_RETURN_MIN_INTERVAL_MS;
}

/**
 * Subscribe a callback to user-return events. Returns the
 * unsubscribe function. The callback fires at most once per
 * throttle interval and never while the document is hidden.
 * Server-side (no window) it is a no-op subscription.
 */
export function subscribeRefetchOnReturn(callback: () => void): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  let lastRefetchAt = 0;
  const fire = () => {
    if (document.visibilityState === "hidden") return;
    const now = Date.now();
    if (!shouldRefetchOnReturn(lastRefetchAt, now)) return;
    lastRefetchAt = now;
    callback();
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") fire();
  };
  window.addEventListener("focus", fire);
  window.addEventListener("pageshow", fire);
  document.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    window.removeEventListener("focus", fire);
    window.removeEventListener("pageshow", fire);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

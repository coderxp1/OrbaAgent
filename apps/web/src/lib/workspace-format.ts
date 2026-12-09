import type { ChatRunUsageSummary } from "./chat-runs";

/**
 * Pure presentation helpers for the Settings → Workspace usage
 * numbers. Kept free of node imports so client components can use
 * them directly; the server-side overview module re-exports them.
 */

/** Completed share of finished runs, or null when nothing has finished. */
export function completionRatePercent(
  runs: Pick<ChatRunUsageSummary, "finishedRuns" | "completedRuns">,
): number | null {
  if (runs.finishedRuns <= 0) return null;
  return Math.round((runs.completedRuns / runs.finishedRuns) * 100);
}

/** Human duration for a measured millisecond value ("48s", "2m 5s", "1h 12m"). */
export function formatDurationMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes > 0 ? `${hours}h ${restMinutes}m` : `${hours}h`;
}

/**
 * Account notification preferences + recent run activity
 * (Settings → Notifications).
 *
 * What Orba can truthfully deliver today — and all this module
 * backs:
 *
 * - A system notification from the app itself (the browser /
 *   Electron Notification API) when a chat run finishes while the
 *   Orba tab is in the background. This is the one effect of the
 *   `completionAlerts` preference, applied by useAgentChat at the
 *   moments a run is known to have finished (live finalization and
 *   journal recovery). It needs the device's notification
 *   permission; the Settings view reports this device's permission
 *   state separately from the account preference.
 * - The recent-activity list in Settings, shaped here from the
 *   caller's own journaled finished runs.
 *
 * Orba has no email or push delivery: nothing in this module sends
 * mail, and no preference here claims otherwise. (The old Settings
 * view offered a "weekly usage digest" email toggle wired to
 * nothing; it was removed rather than persisted as a false promise.)
 *
 * Storage follows the Preferences pattern: the account profile at
 * /api/user/profile is the source of truth (per-account,
 * server-persisted, so the choice applies on Web and Desktop), with
 * a localStorage mirror so the chat hook can read the preference
 * synchronously at the moment a run finishes.
 */

export interface NotificationPreferences {
  /** Show a system notification when a run finishes while the Orba tab is in the background. */
  completionAlerts: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  completionAlerts: false,
};

/** Validate untrusted input (server payloads, stored JSON); never throws. */
export function normalizeNotificationPreferences(input: unknown): NotificationPreferences {
  if (!input || typeof input !== "object") return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  const raw = input as Record<string, unknown>;
  return { completionAlerts: raw.completionAlerts === true };
}

export const NOTIFICATION_PREFERENCES_STORAGE_KEY = "orba.notification-preferences.v1";

/** Fired on window whenever the local mirror changes, so open surfaces can re-read it. */
export const NOTIFICATION_PREFERENCES_CHANGED_EVENT = "orba:notification-preferences-changed";

export function readLocalNotificationPreferences(): NotificationPreferences {
  try {
    const raw = globalThis.localStorage?.getItem(NOTIFICATION_PREFERENCES_STORAGE_KEY);
    return raw
      ? normalizeNotificationPreferences(JSON.parse(raw))
      : { ...DEFAULT_NOTIFICATION_PREFERENCES };
  } catch {
    return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }
}

export function writeLocalNotificationPreferences(preferences: NotificationPreferences): void {
  try {
    globalThis.localStorage?.setItem(
      NOTIFICATION_PREFERENCES_STORAGE_KEY,
      JSON.stringify(normalizeNotificationPreferences(preferences)),
    );
    globalThis.dispatchEvent?.(new Event(NOTIFICATION_PREFERENCES_CHANGED_EVENT));
  } catch {
    // Storage unavailable (private mode, SSR) — the server copy still holds.
  }
}

/**
 * Refresh the local mirror from the account profile. Returns the
 * account's preferences, or null when signed out / unreachable (the
 * mirror is left untouched in that case).
 */
export async function syncAccountNotificationPreferences(): Promise<NotificationPreferences | null> {
  try {
    const response = await fetch("/api/user/profile", { cache: "no-store" });
    if (!response.ok) return null;
    const profile = (await response.json()) as { notifications?: unknown };
    const preferences = normalizeNotificationPreferences(profile.notifications);
    writeLocalNotificationPreferences(preferences);
    return preferences;
  } catch {
    return null;
  }
}

/**
 * Persist the preferences to the account profile and mirror them
 * locally. Returns the values the server actually stored.
 */
export async function saveAccountNotificationPreferences(
  preferences: NotificationPreferences,
): Promise<NotificationPreferences> {
  const response = await fetch("/api/user/profile", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ notifications: normalizeNotificationPreferences(preferences) }),
  });
  if (!response.ok) throw new Error("Could not save your notification settings.");
  const data = (await response.json().catch(() => null)) as {
    profile?: { notifications?: unknown };
  } | null;
  const persisted = normalizeNotificationPreferences(data?.profile?.notifications ?? preferences);
  writeLocalNotificationPreferences(persisted);
  return persisted;
}

// --- Recent activity -------------------------------------------------------

export type NotificationActivityStatus = "completed" | "failed" | "cancelled" | "interrupted";

export interface NotificationActivityItem {
  runId: string;
  conversationId: string;
  status: NotificationActivityStatus;
  finishedAt: number;
  /** Measured run duration from the finalize payload, when recorded. */
  durationMs: number | null;
  /** Langdock profile id from the run trace, when recorded. */
  profile: string | null;
  /** Server-attested agent label from the finalize payload, when recorded. */
  agentLabel: string | null;
}

/** The subset of a journaled run record the activity list is shaped from. */
export interface FinishedRunLike {
  runId: string;
  conversationId: string;
  status: string;
  finishedAt: number | null;
  result?: { durationMs?: number; agentLabel?: string };
  trace?: { profile?: string };
}

const ACTIVITY_STATUSES: readonly string[] = ["completed", "failed", "cancelled", "interrupted"];

/**
 * Shape journaled runs into the Settings activity list: terminal
 * runs only, newest finish first, capped. Records that are still
 * running or lack a finish time are not activity yet and are
 * dropped rather than presented as outcomes.
 */
export function shapeNotificationActivity(
  runs: readonly FinishedRunLike[],
  limit = 20,
): NotificationActivityItem[] {
  const bounded = Math.max(1, Math.min(100, Math.floor(limit) || 20));
  return runs
    .filter(
      (run) =>
        ACTIVITY_STATUSES.includes(run.status) &&
        typeof run.finishedAt === "number" &&
        run.finishedAt > 0,
    )
    .sort((a, b) => (b.finishedAt as number) - (a.finishedAt as number))
    .slice(0, bounded)
    .map((run) => ({
      runId: run.runId,
      conversationId: run.conversationId,
      status: run.status as NotificationActivityStatus,
      finishedAt: run.finishedAt as number,
      durationMs:
        typeof run.result?.durationMs === "number" && run.result.durationMs >= 0
          ? run.result.durationMs
          : null,
      profile: typeof run.trace?.profile === "string" && run.trace.profile ? run.trace.profile : null,
      agentLabel:
        typeof run.result?.agentLabel === "string" && run.result.agentLabel
          ? run.result.agentLabel
          : null,
    }));
}

// --- System notification delivery ------------------------------------------

/** Whether this runtime exposes the Notification API at all. */
export function completionNotificationSupport(): "supported" | "unsupported" {
  return typeof globalThis.Notification !== "undefined" ? "supported" : "unsupported";
}

/** This device's Notification permission, or "unsupported" where the API is absent. */
export function completionNotificationPermission():
  | NotificationPermission
  | "unsupported" {
  if (completionNotificationSupport() === "unsupported") return "unsupported";
  return globalThis.Notification.permission;
}

/**
 * Ask this device for notification permission (call from a user
 * gesture, e.g. the Settings toggle). Resolves to the resulting
 * permission state; never throws.
 */
export async function requestCompletionNotificationPermission(): Promise<
  NotificationPermission | "unsupported"
> {
  if (completionNotificationSupport() === "unsupported") return "unsupported";
  try {
    return await globalThis.Notification.requestPermission();
  } catch {
    return completionNotificationPermission();
  }
}

/**
 * Show the completion system notification for a finished run, when
 * — and only when — every condition for truthful delivery holds:
 * the account preference is on, this device granted permission, and
 * the Orba tab is in the background (a user looking at the tab
 * already sees the result; notifying them would be noise). Returns
 * whether a notification was shown. Never throws.
 */
export function notifyRunFinished(): boolean {
  try {
    if (!readLocalNotificationPreferences().completionAlerts) return false;
    if (completionNotificationSupport() === "unsupported") return false;
    if (globalThis.Notification.permission !== "granted") return false;
    const doc = (globalThis as { document?: { visibilityState?: string } }).document;
    if (!doc || doc.visibilityState !== "hidden") return false;
    new globalThis.Notification("Orba — run finished", {
      body: "A run completed while you were away. Open Orba to see the result.",
      tag: "orba-run-finished",
    });
    return true;
  } catch {
    return false;
  }
}

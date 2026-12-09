/**
 * Account preferences (Settings → Preferences).
 *
 * The account profile at /api/user/profile is the source of truth: it is
 * per-account and server-persisted, so a choice made on Web applies on
 * Desktop and vice versa. A localStorage mirror under the shared
 * PREFERENCES_STORAGE_KEY lets synchronous consumers (the composer's
 * send-key handling and the intelligence picker's starting selection)
 * read the values without a fetch; `syncAccountPreferences` refreshes
 * the mirror from the server on app load, and saving in Settings writes
 * both the server and the mirror.
 *
 * Every control backed by this module is applied somewhere real:
 * - defaultProfile / defaultReasoning seed the starting intelligence
 *   selection of a new conversation (see loadSelection in
 *   @orbaagent/shared, which reads the same mirror key).
 * - sendBehavior decides whether Enter or Ctrl+Enter sends a message
 *   in the composer (InputArea).
 */
import {
  PREFERENCES_STORAGE_KEY,
  REASONING_LEVELS,
  type ReasoningLevel,
} from "./intelligence/profiles";

export { PREFERENCES_STORAGE_KEY };

/** Chat profiles that may be a conversation default (media profiles are task profiles). */
export type DefaultProfileId = "light" | "pro" | "max";
export type SendBehavior = "enter" | "ctrlEnter";

export interface UserPreferences {
  defaultProfile: DefaultProfileId;
  defaultReasoning: ReasoningLevel;
  sendBehavior: SendBehavior;
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  defaultProfile: "pro",
  defaultReasoning: "medium",
  sendBehavior: "enter",
};

const DEFAULT_PROFILE_IDS: readonly string[] = ["light", "pro", "max"];

/** Validate untrusted input (server payloads, stored JSON); never throws. */
export function normalizeUserPreferences(input: unknown): UserPreferences {
  if (!input || typeof input !== "object") return { ...DEFAULT_USER_PREFERENCES };
  const raw = input as Record<string, unknown>;
  return {
    defaultProfile:
      typeof raw.defaultProfile === "string" && DEFAULT_PROFILE_IDS.includes(raw.defaultProfile)
        ? (raw.defaultProfile as DefaultProfileId)
        : DEFAULT_USER_PREFERENCES.defaultProfile,
    defaultReasoning:
      typeof raw.defaultReasoning === "string" &&
      REASONING_LEVELS.some((r) => r.id === raw.defaultReasoning)
        ? (raw.defaultReasoning as ReasoningLevel)
        : DEFAULT_USER_PREFERENCES.defaultReasoning,
    sendBehavior: raw.sendBehavior === "ctrlEnter" ? "ctrlEnter" : "enter",
  };
}

/** Fired on window whenever the local mirror changes, so open surfaces can re-read it. */
export const PREFERENCES_CHANGED_EVENT = "orba:preferences-changed";

export function readLocalPreferences(): UserPreferences {
  try {
    const raw = globalThis.localStorage?.getItem(PREFERENCES_STORAGE_KEY);
    return raw ? normalizeUserPreferences(JSON.parse(raw)) : { ...DEFAULT_USER_PREFERENCES };
  } catch {
    return { ...DEFAULT_USER_PREFERENCES };
  }
}

export function writeLocalPreferences(preferences: UserPreferences): void {
  try {
    globalThis.localStorage?.setItem(
      PREFERENCES_STORAGE_KEY,
      JSON.stringify(normalizeUserPreferences(preferences)),
    );
    globalThis.dispatchEvent?.(new Event(PREFERENCES_CHANGED_EVENT));
  } catch {
    // Storage unavailable (private mode, SSR) — the server copy still holds.
  }
}

/**
 * Refresh the local mirror from the account profile. Returns the
 * account's preferences, or null when signed out / unreachable (the
 * mirror is left untouched in that case).
 */
export async function syncAccountPreferences(): Promise<UserPreferences | null> {
  try {
    const response = await fetch("/api/user/profile", { cache: "no-store" });
    if (!response.ok) return null;
    const profile = (await response.json()) as { preferences?: unknown };
    const preferences = normalizeUserPreferences(profile.preferences);
    writeLocalPreferences(preferences);
    return preferences;
  } catch {
    return null;
  }
}

export interface KeyEventLike {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}

/**
 * Whether this keypress should send the message under the given
 * preferences. Shift+Enter always inserts a line break; in ctrlEnter
 * mode a plain Enter is a line break and Ctrl/Cmd+Enter sends.
 */
export function shouldSendOnKey(event: KeyEventLike, preferences: UserPreferences): boolean {
  if (event.key !== "Enter" || event.shiftKey) return false;
  return preferences.sendBehavior === "ctrlEnter" ? event.ctrlKey || event.metaKey : !event.ctrlKey && !event.metaKey;
}

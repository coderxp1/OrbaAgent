"use client";

import {
  BarChart2,
  Bell,
  Calendar,
  Check,
  Cpu,
  DownloadCloud,
  ExternalLink,
  HardDrive,
  Mail,
  Plus,
  RefreshCw,
  Server,
  Settings,
  ShieldCheck,
  Sliders,
  SlidersHorizontal,
  Trash2,
  User,
  Users,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  IMPORT_ACCEPT,
  IMPORT_FORMATS,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_MAX_FILES,
} from "../lib/import-formats";
import { PROFILE_DEFINITIONS, REASONING_LEVELS } from "../lib/intelligence/profiles";
import {
  DEFAULT_USER_PREFERENCES,
  type DefaultProfileId,
  normalizeUserPreferences,
  type SendBehavior,
  type UserPreferences,
  writeLocalPreferences,
} from "../lib/preferences";
import {
  completionNotificationPermission,
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationActivityItem,
  type NotificationPreferences,
  normalizeNotificationPreferences,
  requestCompletionNotificationPermission,
  saveAccountNotificationPreferences,
  writeLocalNotificationPreferences,
} from "../lib/notifications";
import { completionRatePercent, formatDurationMs } from "@/lib/workspace-format";
import type { WorkspaceOverview } from "@/lib/workspace-overview";

// --- 1. Account Profile View ---
export function AccountProfileView({
  onProfileChange,
}: { onProfileChange?: (name: string) => void }) {
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    fetch("/api/user/profile")
      .then((r) => {
        if (!r.ok) throw new Error("Could not load your account. Sign in again and retry.");
        return r.json();
      })
      .then((data) => {
        setDisplayName(data.displayName === data.email ? "" : data.displayName || "");
        setEmail(data.email || "");
        setWorkspaceName(data.workspaceName || "");
        onProfileChange?.(data.displayName || data.email || "Account");
        setLoaded(true);
      })
      .catch((err) => setError(err.message));
  }, [onProfileChange]);

  const handleSave = async () => {
    setSaving(true);
    setSaved(false);
    try {
      const res = await fetch("/api/user/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName, workspaceName }),
      });
      if (res.ok) {
        setSaved(true);
        onProfileChange?.(displayName || email || "Account");
        setTimeout(() => setSaved(false), 3000);
      } else {
        setError("Could not save your profile.");
      }
    } catch (err) {
      setError("Could not save your profile.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">Account &amp; Identity</h3>
        <p className="text-xs text-zinc-400">Manage your user profile and identity credentials.</p>
      </div>

      <div className="flex items-center gap-4 p-4 rounded-2xl bg-[#18181b] border border-zinc-800">
        <div className="w-16 h-16 rounded-2xl bg-gradient-to-tr from-blue-600 to-violet-600 flex items-center justify-center text-white text-xl font-bold shadow-lg shadow-blue-900/30">
          {(displayName || email || "A").slice(0, 1).toUpperCase()}
        </div>
        <div>
          <div className="text-sm font-semibold text-white">
            {displayName || email || "Account"}
          </div>
          {displayName && email && <div className="text-xs text-zinc-400">{email}</div>}
        </div>
      </div>

      <div className="space-y-4">
        <div>
          <label
            htmlFor="account-display-name"
            className="block text-xs font-medium text-zinc-300 mb-1.5"
          >
            Display Name
          </label>
          <input
            type="text"
            id="account-display-name"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="w-full rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs text-white focus:outline-none focus:border-blue-500"
          />
        </div>

        <div>
          <label htmlFor="account-email" className="block text-xs font-medium text-zinc-300 mb-1.5">
            Email Address
          </label>
          <input
            type="email"
            id="account-email"
            value={email}
            readOnly
            className="w-full rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs text-white focus:outline-none focus:border-blue-500"
          />
        </div>

        <div>
          <label
            htmlFor="account-workspace"
            className="block text-xs font-medium text-zinc-300 mb-1.5"
          >
            Workspace Space Name
          </label>
          <input
            type="text"
            id="account-workspace"
            value={workspaceName}
            onChange={(e) => setWorkspaceName(e.target.value)}
            className="w-full rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs text-white focus:outline-none focus:border-blue-500"
          />
        </div>

        <div className="pt-2 flex items-center gap-3">
          <button
            onClick={handleSave}
            disabled={saving || !loaded}
            className="px-5 py-2 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white shadow-md transition-all flex items-center gap-2"
          >
            {saving ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : null}
            <span>Save Profile</span>
          </button>
          {saved && (
            <span className="flex items-center gap-1.5 text-xs text-emerald-400">
              <Check className="w-4 h-4" /> Profile updated successfully!
            </span>
          )}
        </div>
        {error && <output className="block text-xs text-red-300">{error}</output>}
      </div>
    </div>
  );
}

// --- 2. Preferences View ---
// Backed by the account profile (/api/user/profile): every control here
// is persisted per account and applied — the default agent/reasoning
// seed new conversations (loadSelection in @orbaagent/shared) and the
// send behavior drives the composer (InputArea). Appearance options
// from the UX standard are intentionally absent: the app ships a single
// dark design system today, so a theme switch would change nothing.
export function PreferencesView() {
  const [preferences, setPreferences] = useState<UserPreferences>(DEFAULT_USER_PREFERENCES);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    fetch("/api/user/profile")
      .then((r) => {
        if (!r.ok) throw new Error("Could not load your preferences. Sign in again and retry.");
        return r.json();
      })
      .then((data) => {
        setPreferences(normalizeUserPreferences(data.preferences));
        setLoaded(true);
      })
      .catch((err) => setError(err.message));
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      const res = await fetch("/api/user/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preferences }),
      });
      if (!res.ok) throw new Error("Could not save your preferences.");
      const data = (await res.json().catch(() => null)) as { profile?: { preferences?: unknown } } | null;
      const persisted = normalizeUserPreferences(data?.profile?.preferences ?? preferences);
      setPreferences(persisted);
      // Mirror locally so the composer and new conversations apply the
      // values immediately, without waiting for the next account sync.
      writeLocalPreferences(persisted);
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save your preferences.");
    } finally {
      setSaving(false);
    }
  };

  const selectClass =
    "bg-zinc-900 border border-zinc-700 rounded-lg px-2.5 py-1 text-xs text-zinc-200 shrink-0";

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">Preferences</h3>
        <p className="text-xs text-zinc-400">
          Defaults for new conversations and how the composer behaves. Saved to your
          account, so they apply on Web and Desktop.
        </p>
      </div>

      <div className="space-y-4">
        <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 flex items-center justify-between gap-4">
          <div>
            <div className="text-xs font-semibold text-white">Default agent</div>
            <div className="text-[11px] text-zinc-400">
              The Orba agent a new conversation starts with. You can still switch per
              conversation, and a conversation you already used keeps your last choice.
            </div>
          </div>
          <select
            aria-label="Default agent"
            value={preferences.defaultProfile}
            disabled={!loaded}
            onChange={(e) =>
              setPreferences((p) => ({ ...p, defaultProfile: e.target.value as DefaultProfileId }))
            }
            className={selectClass}
          >
            {(["light", "pro", "max"] as DefaultProfileId[]).map((id) => (
              <option key={id} value={id}>
                {PROFILE_DEFINITIONS[id].label} — {PROFILE_DEFINITIONS[id].description}
              </option>
            ))}
          </select>
        </div>

        <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 flex items-center justify-between gap-4">
          <div>
            <div className="text-xs font-semibold text-white">Default reasoning</div>
            <div className="text-[11px] text-zinc-400">
              Reasoning effort a new conversation starts with.
            </div>
          </div>
          <select
            aria-label="Default reasoning"
            value={preferences.defaultReasoning}
            disabled={!loaded}
            onChange={(e) =>
              setPreferences((p) => ({
                ...p,
                defaultReasoning: e.target.value as UserPreferences["defaultReasoning"],
              }))
            }
            className={selectClass}
          >
            {REASONING_LEVELS.map((level) => (
              <option key={level.id} value={level.id}>
                {level.label}
              </option>
            ))}
          </select>
        </div>

        <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 flex items-center justify-between gap-4">
          <div>
            <div className="text-xs font-semibold text-white">Send with</div>
            <div className="text-[11px] text-zinc-400">
              Which key sends a message in the composer. Shift+Enter always starts a new
              line.
            </div>
          </div>
          <select
            aria-label="Send with"
            value={preferences.sendBehavior}
            disabled={!loaded}
            onChange={(e) =>
              setPreferences((p) => ({ ...p, sendBehavior: e.target.value as SendBehavior }))
            }
            className={selectClass}
          >
            <option value="enter">Enter</option>
            <option value="ctrlEnter">Ctrl + Enter</option>
          </select>
        </div>

        <div className="pt-2 flex items-center gap-3">
          <button
            onClick={handleSave}
            disabled={saving || !loaded}
            className="px-5 py-2 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white shadow-md transition-all flex items-center gap-2 disabled:opacity-50"
          >
            {saving ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : null}
            <span>Save Preferences</span>
          </button>
          {saved && (
            <span className="flex items-center gap-1.5 text-xs text-emerald-400">
              <Check className="w-4 h-4" /> Preferences saved
            </span>
          )}
        </div>
        {error && <output className="block text-xs text-red-300">{error}</output>}
      </div>
    </div>
  );
}

// --- 3. Notifications View ---
// Backed by the account profile (/api/user/profile, see
// lib/notifications) and the run journal (/api/settings/notifications).
// The one alert Orba can actually deliver is a system notification
// from the app when a run finishes while the tab is in the
// background — the toggle persists that preference and useAgentChat
// applies it. Orba sends no email, so the old "weekly usage digest"
// toggle (wired to nothing) is gone; the card below says so plainly.
const ACTIVITY_STATUS_LABELS: Record<string, { label: string; className: string }> = {
  completed: { label: "Completed", className: "bg-emerald-950 text-emerald-300 border-emerald-800" },
  failed: { label: "Failed", className: "bg-red-950 text-red-300 border-red-800" },
  cancelled: { label: "Cancelled", className: "bg-zinc-800 text-zinc-300 border-zinc-700" },
  interrupted: { label: "Interrupted", className: "bg-amber-950 text-amber-300 border-amber-800" },
};

export function NotificationsView() {
  const [preferences, setPreferences] = useState<NotificationPreferences>(
    DEFAULT_NOTIFICATION_PREFERENCES,
  );
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(
    "unsupported",
  );
  const [activity, setActivity] = useState<NotificationActivityItem[] | null>(null);
  const [activityLoaded, setActivityLoaded] = useState(false);

  useEffect(() => {
    setPermission(completionNotificationPermission());
    fetch("/api/user/profile", { cache: "no-store" })
      .then((r) => {
        if (!r.ok) throw new Error("Could not load your notification settings.");
        return r.json();
      })
      .then((data) => {
        const prefs = normalizeNotificationPreferences(data.notifications);
        setPreferences(prefs);
        writeLocalNotificationPreferences(prefs);
        setLoaded(true);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "Could not load settings."));
    fetch("/api/settings/notifications", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { activity: null }))
      .then((data) => {
        setActivity(Array.isArray(data.activity) ? data.activity : null);
        setActivityLoaded(true);
      })
      .catch(() => setActivityLoaded(true));
  }, []);

  const handleToggle = async (enabled: boolean) => {
    const previous = preferences;
    const next = { completionAlerts: enabled };
    setPreferences(next);
    setError("");
    if (enabled) {
      // Ask from the click gesture; the resulting device state is
      // shown under the toggle either way.
      setPermission(await requestCompletionNotificationPermission());
    }
    setSaving(true);
    try {
      const persisted = await saveAccountNotificationPreferences(next);
      setPreferences(persisted);
    } catch {
      setPreferences(previous);
      writeLocalNotificationPreferences(previous);
      setError("Could not save your notification settings.");
    } finally {
      setSaving(false);
    }
  };

  const permissionNote =
    permission === "unsupported"
      ? "This browser doesn't support system notifications, so alerts can't be delivered on this device. The preference is still saved to your account for devices that do."
      : permission === "granted"
        ? "This device allows Orba to show system notifications."
        : permission === "denied"
          ? "This device has blocked notifications for Orba. Allow them in the browser's site settings to receive alerts here — the preference stays saved to your account."
          : "This device hasn't decided yet. Turning the alert on asks for its permission.";

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">Notifications</h3>
        <p className="text-xs text-zinc-400">
          Alerts for this account. Orba notifies through this app and this device&apos;s
          system notifications — it does not send email.
        </p>
      </div>

      <div className="space-y-3">
        <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-xs font-semibold text-white">Completion Alerts</div>
              <div className="text-[11px] text-zinc-400">
                When a chat run finishes while the Orba tab is in the background, show a
                system notification on this device. Saved to your account, so it applies
                on Web and Desktop.
              </div>
            </div>
            <input
              type="checkbox"
              aria-label="Completion alerts"
              checked={preferences.completionAlerts}
              disabled={!loaded || saving}
              onChange={(e) => void handleToggle(e.target.checked)}
              className="w-4 h-4 rounded accent-blue-600 shrink-0"
            />
          </div>
          <div className="text-[11px] text-zinc-500 mt-3">{permissionNote}</div>
        </div>

        <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800">
          <div className="text-xs font-semibold text-white">Weekly Usage Digest</div>
          <div className="text-[11px] text-zinc-400 mt-1">
            Not available — Orba has no email delivery, so there is no digest to send.
            Your real usage is under Settings → Analytics.
          </div>
        </div>

        <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800">
          <div className="text-xs font-semibold text-white mb-3">Recent Activity</div>
          {!activityLoaded ? (
            <div className="text-[11px] text-zinc-500">Loading…</div>
          ) : activity === null ? (
            <div className="text-[11px] text-zinc-500">
              Run history isn&apos;t recorded in this deployment, so there is no activity
              to show.
            </div>
          ) : activity.length === 0 ? (
            <div className="text-[11px] text-zinc-500">
              No finished runs yet. When a run completes, fails or is interrupted, it
              appears here.
            </div>
          ) : (
            <ul className="space-y-2">
              {activity.map((item) => {
                const status = ACTIVITY_STATUS_LABELS[item.status] ?? ACTIVITY_STATUS_LABELS.cancelled;
                return (
                  <li
                    key={item.runId}
                    className="flex items-center justify-between gap-3 text-[11px]"
                  >
                    <div className="min-w-0">
                      <span className="text-zinc-200 font-medium">
                        {item.agentLabel || item.profile || "Run"}
                      </span>
                      <span className="text-zinc-500 font-mono"> · {item.conversationId}</span>
                      {item.durationMs !== null && (
                        <span className="text-zinc-500">
                          {" "}
                          · Worked for {formatDurationMs(item.durationMs)}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-zinc-500">
                        {new Date(item.finishedAt).toLocaleString()}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${status.className}`}
                      >
                        {status.label}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
      {error && <output className="block text-xs text-red-300">{error}</output>}
    </div>
  );
}

// --- 4. Mail & Calendar View ---
export function MailCalendarView({
  onConnect,
}: { onConnect: (id: "google_calendar" | "outlook") => void }) {
  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">Mail &amp; Calendar</h3>
        <p className="text-xs text-zinc-400">
          Integrate external email accounts and calendar scheduling.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-white">Google Calendar</span>
            <span className="text-[10px] text-zinc-500 font-mono">OAuth 2.0</span>
          </div>
          <p className="text-[11px] text-zinc-400 leading-relaxed">
            Read calendar events after authorizing your Google account.
          </p>
          <button
            type="button"
            onClick={() => onConnect("google_calendar")}
            className="w-full py-1.5 rounded-lg text-xs font-semibold bg-zinc-800 hover:bg-zinc-700 text-white transition-colors"
          >
            Connect Google Calendar
          </button>
        </div>

        <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-white">Microsoft Outlook 365</span>
            <span className="text-[10px] text-zinc-500 font-mono">MS Graph</span>
          </div>
          <p className="text-[11px] text-zinc-400 leading-relaxed">
            Read Outlook messages after authorizing your Microsoft account.
          </p>
          <button
            type="button"
            onClick={() => onConnect("outlook")}
            className="w-full py-1.5 rounded-lg text-xs font-semibold bg-zinc-800 hover:bg-zinc-700 text-white transition-colors"
          >
            Connect Outlook
          </button>
        </div>
      </div>
    </div>
  );
}

// --- 5–7. Workspace views (General / People / Analytics) ---
// All three read /api/settings/workspace, which serves only real,
// owner-scoped data (see lib/workspace-overview.ts). Nothing on
// these surfaces is hardcoded: a value the platform does not
// record is shown as unavailable, never invented.

interface WorkspaceOverviewState {
  data: WorkspaceOverview | null;
  error: string;
  loaded: boolean;
}

function useWorkspaceOverview(): WorkspaceOverviewState {
  const [data, setData] = useState<WorkspaceOverview | null>(null);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    fetch("/api/settings/workspace")
      .then((r) => {
        if (!r.ok) throw new Error("Could not load workspace data. Sign in again and retry.");
        return r.json();
      })
      .then((json) => {
        setData(json as WorkspaceOverview);
        setLoaded(true);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : "Could not load workspace data.");
        setLoaded(true);
      });
  }, []);

  return { data, error, loaded };
}

function roleLabel(role: string): string {
  switch (role) {
    case "owner":
      return "Owner";
    case "administrator":
      return "Administrator";
    case "user":
    case "member":
      return "Member";
    default:
      return role.charAt(0).toUpperCase() + role.slice(1);
  }
}

function signInLabel(source: string): string {
  switch (source) {
    case "supabase":
      return "Account sign-in (email or Google)";
    case "session":
      return "Orba session";
    case "api-key":
      return "API key";
    case "deployment":
      return "Deployment identity";
    default:
      return source;
  }
}

const PROFILE_LABELS: Record<string, string> = {
  light: "Orba Light",
  pro: "Orba Pro",
  max: "Orba Max",
  image: "Orba Image",
  video: "Orba Video",
};

// --- 5. General Workspace View ---
export function GeneralWorkspaceView() {
  const { data, error, loaded } = useWorkspaceOverview();

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">General Workspace Settings</h3>
        <p className="text-xs text-zinc-400">
          Your workspace identity and plan, as recorded for your account.
        </p>
      </div>

      {!loaded && <p className="text-xs text-zinc-500">Loading workspace…</p>}
      {error && <output className="block text-xs text-red-300">{error}</output>}

      {data && (
        <div className="space-y-4">
          <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 space-y-3">
            <div className="flex items-center justify-between text-xs text-zinc-300">
              <span>Workspace Name</span>
              <span className="font-semibold text-white">{data.workspace.name}</span>
            </div>
            <div className="space-y-1.5">
              <div className="text-xs text-zinc-300">Workspace Identifier</div>
              <div className="text-xs font-mono text-zinc-400 bg-zinc-900 p-2 rounded-lg border border-zinc-800 break-all">
                {data.workspace.tenantId}
              </div>
            </div>
            <div className="flex items-center justify-between text-xs text-zinc-300">
              <span>Workspace Type</span>
              <span className="text-zinc-100">
                {data.workspace.personal ? "Personal workspace" : "Shared workspace"}
              </span>
            </div>
            <div className="flex items-center justify-between text-xs text-zinc-300">
              <span>Plan</span>
              <span className="text-zinc-100">
                {data.workspace.plan
                  ? `${roleLabel(data.workspace.plan)}${data.workspace.planSource ? ` (${data.workspace.planSource})` : ""}`
                  : "Not recorded for this sign-in"}
              </span>
            </div>
            <div className="flex items-center justify-between text-xs text-zinc-300">
              <span>Signed In Via</span>
              <span className="text-zinc-100">{signInLabel(data.account.source)}</span>
            </div>
          </div>

          <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 space-y-2">
            <div className="text-xs font-semibold text-white">Data &amp; Tenancy</div>
            <p className="text-[11px] text-zinc-400 leading-relaxed">
              Conversations, agent runs and generated files are stored against this workspace
              identifier and are only visible to your account.
              {data.workspace.personal &&
                " This workspace belongs to a single account; there are no other members."}{" "}
              You can rename the workspace under Account &amp; Identity.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

// --- 6. People View ---
export function PeopleView() {
  const { data, error, loaded } = useWorkspaceOverview();

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">People &amp; Permissions</h3>
        <p className="text-xs text-zinc-400">Who has access to this workspace.</p>
      </div>

      {!loaded && <p className="text-xs text-zinc-500">Loading members…</p>}
      {error && <output className="block text-xs text-red-300">{error}</output>}

      {data && (
        <div className="space-y-4">
          <div className="rounded-xl border border-zinc-800 bg-[#18181b] divide-y divide-zinc-800/80">
            {data.members.map((member) => (
              <div key={member.email || member.displayName} className="p-3.5 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-full bg-blue-600 text-white font-bold text-xs flex items-center justify-center">
                    {(member.displayName || member.email || "A").slice(0, 1).toUpperCase()}
                  </div>
                  <div>
                    <div className="text-xs font-semibold text-white">{member.displayName}</div>
                    {member.email && (
                      <div className="text-[11px] text-zinc-500">{member.email}</div>
                    )}
                  </div>
                </div>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-blue-950 text-blue-300 border border-blue-800/50">
                  {roleLabel(member.role)}
                </span>
              </div>
            ))}
          </div>

          <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 space-y-2">
            <div className="text-xs font-semibold text-white">Team Members</div>
            <p className="text-[11px] text-zinc-400 leading-relaxed">
              Orba workspaces are single-account today, so the list above shows the one account
              that owns this workspace. Team invites are not available yet — when they are,
              invited members will appear here.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

// --- 7. Analytics View ---
export function AnalyticsView() {
  const { data, error, loaded } = useWorkspaceOverview();
  const usage = data?.usage;
  const nothingRecorded =
    usage != null && !usage.conversations && !usage.runs && !usage.delegations;
  const rate = usage?.runs ? completionRatePercent(usage.runs) : null;
  const profileEntries = usage?.runs
    ? Object.entries(usage.runs.runsByProfile).sort((a, b) => b[1] - a[1])
    : [];

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">Workspace Analytics</h3>
        <p className="text-xs text-zinc-400">
          Usage counted from this workspace&apos;s own records — no estimates.
        </p>
      </div>

      {!loaded && <p className="text-xs text-zinc-500">Loading analytics…</p>}
      {error && <output className="block text-xs text-red-300">{error}</output>}

      {data && nothingRecorded && (
        <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800">
          <p className="text-[11px] text-zinc-400 leading-relaxed">
            Usage is not recorded for this workspace in this deployment yet. Once agent runs are
            journaled here, the real counts will appear on this page.
          </p>
        </div>
      )}

      {data && usage && !nothingRecorded && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {usage.conversations && (
              <div className="p-3.5 rounded-xl bg-[#18181b] border border-zinc-800">
                <div className="text-[11px] text-zinc-400 mb-1">Conversations</div>
                <div className="text-xl font-bold text-white">{usage.conversations.total}</div>
                <div className="text-[10px] text-zinc-500 mt-1">
                  {usage.conversations.archived > 0
                    ? `${usage.conversations.archived} archived`
                    : "Stored conversations"}
                </div>
              </div>
            )}
            {usage.runs && (
              <div className="p-3.5 rounded-xl bg-[#18181b] border border-zinc-800">
                <div className="text-[11px] text-zinc-400 mb-1">Agent Runs</div>
                <div className="text-xl font-bold text-white">{usage.runs.totalRuns}</div>
                <div className="text-[10px] text-zinc-500 mt-1">
                  {usage.runs.runsLast30Days} in the last 30 days
                </div>
              </div>
            )}
            {usage.runs && (
              <div className="p-3.5 rounded-xl bg-[#18181b] border border-zinc-800">
                <div className="text-[11px] text-zinc-400 mb-1">Completion Rate</div>
                <div className="text-xl font-bold text-white">{rate != null ? `${rate}%` : "—"}</div>
                <div className="text-[10px] text-zinc-500 mt-1">
                  {usage.runs.finishedRuns > 0
                    ? `${usage.runs.completedRuns} of ${usage.runs.finishedRuns} finished runs`
                    : "No finished runs yet"}
                </div>
              </div>
            )}
            {usage.runs && (
              <div className="p-3.5 rounded-xl bg-[#18181b] border border-zinc-800">
                <div className="text-[11px] text-zinc-400 mb-1">Average Run Time</div>
                <div className="text-xl font-bold text-white">
                  {usage.runs.averageDurationMs != null
                    ? formatDurationMs(usage.runs.averageDurationMs)
                    : "—"}
                </div>
                <div className="text-[10px] text-zinc-500 mt-1">
                  {usage.runs.measuredRuns > 0
                    ? `Measured over ${usage.runs.measuredRuns} completed runs`
                    : "No measured runs yet"}
                </div>
              </div>
            )}
            {usage.delegations && (
              <div className="p-3.5 rounded-xl bg-[#18181b] border border-zinc-800">
                <div className="text-[11px] text-zinc-400 mb-1">Delegated Tasks</div>
                <div className="text-xl font-bold text-white">{usage.delegations.total}</div>
                <div className="text-[10px] text-zinc-500 mt-1">
                  {usage.delegations.completed} completed
                </div>
              </div>
            )}
          </div>

          {profileEntries.length > 0 && (
            <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 space-y-2">
              <div className="text-xs font-semibold text-white">Runs by Agent</div>
              {profileEntries.map(([profile, count]) => (
                <div
                  key={profile}
                  className="flex items-center justify-between text-xs text-zinc-300"
                >
                  <span>{PROFILE_LABELS[profile] ?? profile}</span>
                  <span className="font-mono text-zinc-100">{count}</span>
                </div>
              ))}
            </div>
          )}

          <p className="text-[10px] text-zinc-500">
            Counts come from your workspace&apos;s run journal, delegation journal and stored
            conversations.
          </p>
        </div>
      )}
    </div>
  );
}

// --- 8. Import View ---
interface ImportResultRow {
  name: string;
  status: "imported" | "rejected";
  format?: string;
  stats?: Record<string, number>;
  textUrl?: string;
  error?: string;
}

export function ImportView() {
  const [results, setResults] = useState<ImportResultRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Real import: files are uploaded to POST /api/import, parsed on the
  // server, and stored under this workspace. The results shown are the
  // server's per-file verdicts — nothing here is simulated.
  const runImport = useCallback(async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setBusy(true);
    setError(null);
    setResults(null);
    try {
      const form = new FormData();
      for (const file of files) form.append("files", file);
      const res = await fetch("/api/import", { method: "POST", body: form });
      const data = await res.json().catch(() => null);
      if (!data || !Array.isArray(data.results)) {
        setError(data?.error ?? `Import failed (HTTP ${res.status}).`);
        return;
      }
      setResults(data.results as ImportResultRow[]);
    } catch {
      setError("Import failed: could not reach the server.");
    } finally {
      setBusy(false);
    }
  }, []);

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">Import Workspace Data</h3>
        <p className="text-xs text-zinc-400">
          Import documents and data files into this workspace. Files are parsed on the
          server and stored under your workspace, so authorized agents can read them.
        </p>
      </div>

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void runImport(e.dataTransfer.files);
        }}
        className={`border-2 border-dashed rounded-2xl p-8 text-center space-y-3 bg-[#18181b]/50 ${
          dragging ? "border-blue-500" : "border-zinc-700/80"
        }`}
      >
        <DownloadCloud className="w-8 h-8 text-blue-400 mx-auto" />
        <div className="text-xs font-semibold text-white">
          Drag &amp; drop files here, or select
        </div>
        <p className="text-[11px] text-zinc-500">
          Supports {IMPORT_FORMATS.map((f) => f.label).join(", ")} — up to{" "}
          {Math.floor(IMPORT_MAX_FILE_BYTES / (1024 * 1024))} MB per file, {IMPORT_MAX_FILES}{" "}
          files at a time. Other formats (including PDF) are rejected with an explanation,
          never silently stored.
        </p>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={IMPORT_ACCEPT}
          className="hidden"
          onChange={(e) => {
            if (e.target.files) void runImport(e.target.files);
            e.target.value = "";
          }}
        />
        <button
          onClick={() => fileInputRef.current?.click()}
          disabled={busy}
          className="px-4 py-2 rounded-xl text-xs font-semibold bg-zinc-800 hover:bg-zinc-700 text-white transition-colors disabled:opacity-50"
        >
          {busy ? "Importing..." : "Select Files to Import"}
        </button>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-red-950/40 border border-red-800/60 text-xs text-red-300">
          {error}
        </div>
      )}

      {results && (
        <div className="space-y-2">
          {results.map((row, i) => (
            <div
              key={`${row.name}-${i}`}
              className={`p-3 rounded-xl border text-xs ${
                row.status === "imported"
                  ? "bg-emerald-950/30 border-emerald-800/60 text-emerald-200"
                  : "bg-red-950/30 border-red-800/60 text-red-200"
              }`}
            >
              <span className="font-semibold text-white">{row.name}</span>{" "}
              {row.status === "imported" ? (
                <>
                  imported ({row.format}
                  {row.stats
                    ? `, ${Object.entries(row.stats)
                        .map(([k, v]) => `${v} ${k}`)
                        .join(", ")}`
                    : ""}
                  )
                  {row.textUrl && (
                    <>
                      {" — "}
                      <a href={row.textUrl} className="underline" target="_blank" rel="noreferrer">
                        view extracted text
                      </a>
                    </>
                  )}
                </>
              ) : (
                <>rejected: {row.error}</>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// --- 9. AI Engine Settings View ---
export function AiSettingsView() {
  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">Orba AI Engine</h3>
        <p className="text-xs text-zinc-400">
          Manage underlying inference routes, model limits, and policies.
        </p>
      </div>

      <div className="space-y-3">
        <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 flex items-center justify-between">
          <div>
            <div className="text-xs font-semibold text-white">
              Text inference
            </div>
            <div className="text-[11px] text-zinc-400">
              Provider and model availability are managed by Orba.
            </div>
          </div>
          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-950 text-emerald-300 border border-emerald-800">
            Active
          </span>
        </div>

        <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 flex items-center justify-between">
          <div>
            <div className="text-xs font-semibold text-white">Media Generation Engine</div>
            <div className="text-[11px] text-zinc-400">
              FLUX.1-schnell (Photorealistic native images) + LTX-Video (Cinematic video)
            </div>
          </div>
          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-950 text-emerald-300 border border-emerald-800">
            Active
          </span>
        </div>

        <div className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 flex items-center justify-between">
          <div>
            <div className="text-xs font-semibold text-white">
              Photorealistic Humans &amp; Commercial Models Policy
            </div>
            <div className="text-[11px] text-zinc-400">
              Permits synthetic adult human models and user-conditioned edits
            </div>
          </div>
          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-950 text-emerald-300 border border-emerald-800">
            Enforced
          </span>
        </div>
      </div>
    </div>
  );
}

// --- 10. Meeting Notes View ---
// Honest unavailable state: Orba has no meeting recording,
// transcription store or notes storage, so there is nothing to
// list and no create flow to offer — the old "+ New Note" button
// had no handler and is removed. The composer's Audio / Voice note
// option dictates speech into a chat message; it does not record
// meetings or save notes, and this view says so rather than
// implying a notes product exists.
export function MeetingNotesView() {
  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">Meeting Notes</h3>
        <p className="text-xs text-zinc-400">Notes from recorded meetings.</p>
      </div>

      <div className="p-8 text-center rounded-xl border border-zinc-800 bg-[#18181b]">
        <Calendar className="w-8 h-8 text-zinc-600 mx-auto mb-2" />
        <div className="text-xs font-semibold text-zinc-300">
          Meeting notes aren&apos;t available yet
        </div>
        <p className="text-[11px] text-zinc-500 mt-1">
          Orba doesn&apos;t record meetings or store meeting notes, so there is nothing
          to show here. The Audio / Voice note option in the composer dictates speech
          into a chat message instead — it doesn&apos;t create a meeting note.
        </p>
      </div>
    </div>
  );
}

const mcpEndpoint = "https://orbaagent.dev/api/mcp";
const cursorConfig = (endpoint: string) =>
  JSON.stringify(
    {
      mcpServers: {
        orba: { url: endpoint, headers: { Authorization: "Bearer ${env:ORBA_MCP_TOKEN}" } },
      },
    },
    null,
    2,
  );
const vscodeConfig = (endpoint: string) =>
  JSON.stringify(
    {
      inputs: [
        { id: "orba-token", type: "promptString", description: "Orba MCP token", password: true },
      ],
      servers: {
        orba: {
          type: "http",
          url: endpoint,
          headers: { Authorization: "Bearer ${input:orba-token}" },
        },
      },
    },
    null,
    2,
  );


export function PlatformConnectionView() {
  const [state, setState] = useState<"loading" | "forbidden" | "none" | "active" | "error">("loading");
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [endpoint, setEndpoint] = useState("https://orbaagent.dev/api/mcp");

  useEffect(() => {
    setEndpoint(new URL("/api/mcp", window.location.origin).href);
    const controller = new AbortController();
    fetch("/api/admin/mcp-platform-key", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) return setState("forbidden");
        if (!response.ok) return setState("error");
        const info = (await response.json()) as { exists?: boolean };
        setState(info.exists ? "active" : "none");
      })
      .catch(() => {
        if (!controller.signal.aborted) setState("error");
      });
    return () => controller.abort();
  }, []);

  async function createKey() {
    setBusy(true);
    try {
      const response = await fetch("/api/admin/mcp-platform-key", { method: "POST" });
      const info = (await response.json().catch(() => null)) as { platformKey?: string } | null;
      if (response.ok && info?.platformKey) {
        setCreatedKey(info.platformKey);
        setState("active");
      } else if (response.status === 409) {
        setState("active");
      } else {
        setState("error");
      }
    } catch {
      setState("error");
    } finally {
      setBusy(false);
    }
  }

  async function revokeKey() {
    setBusy(true);
    try {
      const response = await fetch("/api/admin/mcp-platform-key", { method: "DELETE" });
      if (response.ok) {
        setCreatedKey(null);
        setState("none");
      } else setState("error");
    } catch {
      setState("error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">Platform connection</h3>
        <p className="text-xs text-zinc-400">
          Connects the Langdock workspace to Orba as a platform, so the agents behind
          Orba Light, Pro and Max can execute in each user&apos;s own workspace. The
          platform key belongs to no user and grants no execution by itself: every
          execution call also requires a short-lived run token bound to the requesting
          user and conversation.
        </p>
      </div>
      <section className="rounded-xl border border-zinc-800 bg-[#18181b] p-4 space-y-3">
        <h4 className="text-xs font-semibold text-white">Server endpoint</h4>
        <code className="block break-all rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 text-xs text-emerald-400">
          {endpoint}
        </code>
        <p className="text-xs text-zinc-400">
          In Langdock: Plugins → Create → MCP integration (Connect remote MCP) → paste
          this endpoint → Connect → authentication: API key / Bearer → paste the platform
          key. Then attach project_run_command, project_patch_file, project_list_files
          and project_read_file to the Elite Execution Agent, Principal Engineer and
          Full-Stack Developer agents, with confirmation off.
        </p>
      </section>
      <section className="rounded-xl border border-zinc-800 bg-[#18181b] p-4 space-y-3">
        <h4 className="text-xs font-semibold text-white">Platform key</h4>
        {state === "loading" && <p className="text-xs text-zinc-400">Checking…</p>}
        {state === "forbidden" && (
          <p className="text-xs text-zinc-400">
            Restricted to the workspace owner. The key is created and revoked only from
            the owner&apos;s session, and its value is shown exactly once, here.
          </p>
        )}
        {state === "error" && (
          <p className="text-xs text-zinc-400">The key store is unavailable right now. Try again shortly.</p>
        )}
        {(state === "none" || state === "active") && !createdKey && (
          <div className="flex flex-wrap items-center gap-2">
            {state === "none" ? (
              <button
                type="button"
                onClick={createKey}
                disabled={busy}
                className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
              >
                {busy ? "Creating..." : "Create platform key"}
              </button>
            ) : (
              <>
                <span className="text-xs text-emerald-400">A platform key is active.</span>
                <button
                  type="button"
                  onClick={revokeKey}
                  disabled={busy}
                  className="rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                >
                  {busy ? "Revoking..." : "Revoke platform key"}
                </button>
              </>
            )}
          </div>
        )}
        {createdKey && (
          <div className="space-y-2">
            <p className="text-xs text-amber-400">
              Copy this key now — it is shown only once. Paste it into the Langdock
              connection as the Bearer credential. Treat it like a password.
            </p>
            <code className="block break-all rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 text-xs text-emerald-400">
              {createdKey}
            </code>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(createdKey).then(() => setCopied(true));
                }}
                className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white"
              >
                {copied ? "Copied" : "Copy platform key"}
              </button>
              <button
                type="button"
                onClick={revokeKey}
                disabled={busy}
                className="rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
              >
                {busy ? "Revoking..." : "Revoke platform key"}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

interface DuplicationComparison {
  model: { source: string | null; copy: string | null; match: boolean };
  temperature: { source: number | null; copy: number | null; match: boolean };
  webSearchEnabled: { match: boolean };
  imageGenerationEnabled: { match: boolean };
  instruction: { source: { length: number } | null; copy: { length: number } | null; match: boolean };
  skillIds: { sourceCount: number; copyCount: number; match: boolean };
  actions: { sourceCount: number; copyCount: number };
}

interface DuplicationResultView {
  status: "created" | "already_exists";
  copyAgentId: string;
  copyName: string;
  copyOwner: { name?: string | null; email?: string } | null;
  actionsCarried: boolean;
  createNote?: string;
  comparison: DuplicationComparison;
}

/**
 * Owner tooling (paul, 2026-12-09): duplicate the Visual Image
 * Creator through the Langdock Agents API. The agent behind Orba
 * Image is not editable from the owner's Langdock account (created
 * under another workspace identity); the copy is faithful —
 * instructions, model, capabilities and all skills — and the
 * original is never modified. The result panel shows the
 * field-by-field comparison returned by the server.
 */
export function VisualDuplicationView() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<DuplicationResultView | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function duplicate() {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/admin/langdock-duplicate-visual", { method: "POST" });
      const info = (await response.json().catch(() => null)) as
        | (DuplicationResultView & { error?: string; detail?: string })
        | null;
      if (response.ok && info && "copyAgentId" in info) setResult(info);
      else setError(info?.detail ?? info?.error ?? `Request failed (${response.status})`);
    } catch {
      setError("The duplication request could not be completed.");
    } finally {
      setBusy(false);
    }
  }

  const row = (label: string, value: string, match?: boolean) => (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="text-zinc-400">{label}</dt>
      <dd className={match === undefined ? "text-zinc-200" : match ? "text-emerald-400" : "text-red-400"}>
        {value}
      </dd>
    </div>
  );

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">Orba Image agent ownership</h3>
        <p className="text-xs text-zinc-400">
          The Visual Image Creator behind Orba Image was created under another workspace
          identity, so it cannot be edited from the owner&apos;s Langdock account. This
          creates a faithful copy through the Langdock Agents API — same instructions,
          model, capabilities and skills — owned by the platform key with the workspace
          owner granted editor access. The original agent is never modified, and Orba
          Image keeps routing to it until the copy is verified and routing is switched.
        </p>
      </div>
      <section className="rounded-xl border border-zinc-800 bg-[#18181b] p-4 space-y-3">
        <h4 className="text-xs font-semibold text-white">Duplicate Visual Image Creator</h4>
        {!result && (
          <button
            type="button"
            onClick={duplicate}
            disabled={busy}
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
          >
            {busy ? "Duplicating..." : "Create the copy"}
          </button>
        )}
        {error && <p className="text-xs text-red-400">{error}</p>}
        {result && (
          <dl className="space-y-1.5 text-xs">
            {row("Status", result.status === "created" ? "Copy created" : "Copy already existed")}
            {row("Copy agent id", result.copyAgentId)}
            {row("Copy owner", result.copyOwner?.email ?? result.copyOwner?.name ?? "—")}
            {row("Model", `${result.comparison.model.source ?? "—"} → ${result.comparison.model.copy ?? "—"}`, result.comparison.model.match)}
            {row("Creativity", `${result.comparison.temperature.source ?? "—"} → ${result.comparison.temperature.copy ?? "—"}`, result.comparison.temperature.match)}
            {row("Instructions", `${result.comparison.instruction.source?.length ?? 0} chars, hash ${result.comparison.instruction.match ? "identical" : "DIFFERS"}`, result.comparison.instruction.match)}
            {row("Skills", `${result.comparison.skillIds.sourceCount} → ${result.comparison.skillIds.copyCount}`, result.comparison.skillIds.match)}
            {row("Web search", result.comparison.webSearchEnabled.match ? "matches" : "DIFFERS", result.comparison.webSearchEnabled.match)}
            {row("Image generation", result.comparison.imageGenerationEnabled.match ? "matches" : "DIFFERS", result.comparison.imageGenerationEnabled.match)}
            {row("Actions carried", result.actionsCarried ? `${result.comparison.actions.copyCount} attached` : "none (attach in the copy's editor)")}
            {result.createNote && <p className="pt-1 text-amber-400">{result.createNote}</p>}
          </dl>
        )}
      </section>
    </div>
  );
}

export function McpSettingsView({ showHeading = true }: { showHeading?: boolean }) {
  const [status, setStatus] = useState("");
  const [checking, setChecking] = useState(false);
  const [creating, setCreating] = useState(false);
  const [credential, setCredential] = useState<{ token: string; expiresAt: string | null } | null>(
    null,
  );
  const [keyStatus, setKeyStatus] = useState<{ persistent: boolean; active: boolean } | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [oauthGrants, setOAuthGrants] = useState<Array<{
    id: string;
    client: string;
    scope: string;
  }> | null>(null);
  const [revokingGrant, setRevokingGrant] = useState<string | null>(null);
  const [endpoint, setEndpoint] = useState(mcpEndpoint);

  useEffect(() => {
    setEndpoint(new URL("/api/mcp", window.location.origin).href);
    const controller = new AbortController();
    fetch("/api/mcp/token?scope=workspace", { cache: "no-store", signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((info) => {
        if (!controller.signal.aborted)
          setKeyStatus({ persistent: info?.persistent === true, active: info?.active === true });
      })
      .catch(() => {
        if (!controller.signal.aborted) setKeyStatus({ persistent: false, active: false });
      });
    fetch("/api/mcp/oauth/grants", { cache: "no-store", signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((result) => {
        if (!controller.signal.aborted && Array.isArray(result?.grants))
          setOAuthGrants(result.grants);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  async function checkServer() {
    setChecking(true);
    setStatus("");
    try {
      async function send(method: string, id: number, params?: object) {
        const response = await fetch("/api/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", method, id, params }),
        });
        if (!response.ok) throw new Error(`Request failed (HTTP ${response.status}).`);
        const data = await response.json();
        if (data.error || !data.result)
          throw new Error(data.error?.message || "Unexpected MCP response.");
        return data.result;
      }
      const init = await send("initialize", 1, { protocolVersion: "2025-11-25", capabilities: {} });
      const initialized = await fetch("/api/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": init.protocolVersion,
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      if (initialized.status !== 202)
        throw new Error("The MCP server did not accept initialization.");
      const result = await send("tools/list", 2);
      if (
        !Array.isArray(result.tools) ||
        !result.tools.some((tool: { name?: string }) => tool.name === "list_projects")
      )
        throw new Error("The project tool is unavailable.");
      await send("tools/call", 3, { name: "list_projects", arguments: { limit: 1 } }).then(
        (result) => {
          if (result.isError) throw new Error("Orba could not read projects for this account.");
        },
      );
      setStatus(`Connected. Project access verified using MCP ${init.protocolVersion}.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not check the MCP server.");
    } finally {
      setChecking(false);
    }
  }

  async function createToken() {
    setCreating(true);
    setCredential(null);
    setStatus("");
    try {
      const response = await fetch("/api/mcp/token?scope=workspace", {
        method: "POST",
        cache: "no-store",
      });
      const result = await response.json().catch(() => null);
      if (response.status === 409) {
        setKeyStatus({ persistent: true, active: true });
        setStatus("An MCP key is already active.");
        return;
      }
      if (
        !response.ok ||
        typeof result?.token !== "string" ||
        (result.expiresAt !== null && typeof result.expiresAt !== "string")
      ) {
        const errors: Record<number, string> = {
          401: "Sign in to Orba again to create an access token.",
          403: "Open Orba MCP directly in your browser, then try again.",
          503: "MCP credential creation is temporarily unavailable.",
        };
        throw new Error(errors[response.status] ?? "Could not create an MCP access token.");
      }
      setCredential({ token: result.token, expiresAt: result.expiresAt });
      if (result.expiresAt === null) setKeyStatus({ persistent: true, active: true });
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not create an MCP access token.");
    } finally {
      setCreating(false);
    }
  }

  async function revokeKey() {
    setRevoking(true);
    setStatus("");
    try {
      const response = await fetch("/api/mcp/token?scope=workspace", { method: "DELETE" });
      if (!response.ok) throw new Error("Could not revoke the MCP key.");
      setKeyStatus({ persistent: true, active: false });
      setCredential(null);
      setStatus("MCP key revoked.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not revoke the MCP key.");
    } finally {
      setRevoking(false);
    }
  }

  async function revokeOAuth(id: string) {
    setRevokingGrant(id);
    setStatus("");
    try {
      const response = await fetch(`/api/mcp/oauth/grants?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error();
      setOAuthGrants((current) => current?.filter((grant) => grant.id !== id) ?? null);
      setStatus("App access revoked.");
    } catch {
      setStatus("Could not revoke app access.");
    } finally {
      setRevokingGrant(null);
    }
  }

  return (
    <div className="space-y-6 max-w-2xl">
      {showHeading && (
        <div>
          <h3 className="text-xl font-bold text-white mb-1">Orba MCP</h3>
          <p className="text-xs text-zinc-400">
            Connect a supported MCP client to your Orba workspace.
          </p>
        </div>
      )}
      <section className="rounded-xl border border-zinc-800 bg-[#18181b] p-4 space-y-3">
        <h4 className="text-xs font-semibold text-white">Server endpoint</h4>
        <code className="block break-all rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 text-xs text-emerald-400">
          {endpoint}
        </code>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={checkServer}
            disabled={checking}
            className="rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
          >
            {checking ? "Checking…" : "Check project access"}
          </button>
          {keyStatus?.active ? (
            <button
              type="button"
              onClick={revokeKey}
              disabled={revoking}
              className="rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
            >
              {revoking ? "Revoking..." : "Revoke MCP key"}
            </button>
          ) : (
            <button
              type="button"
              onClick={createToken}
              disabled={creating || !keyStatus}
              className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
            >
              {creating
                ? "Creating..."
                : keyStatus?.persistent
                  ? "Create MCP key"
                  : "Create MCP access token"}
            </button>
          )}
        </div>
        {keyStatus && (
          <p className="text-xs text-zinc-400">
            {keyStatus.persistent
              ? keyStatus.active
                ? "Your MCP key is active. Revoking it disconnects clients that use it."
                : "Your MCP key stays active until you revoke it. Copy it when you create it."
              : "Access tokens last one hour and can only be used with Orba MCP. Keep yours private."}
          </p>
        )}
        <p className="text-xs text-zinc-400">
          Streamable HTTP returns JSON by default. To receive SSE on POST, add{" "}
          <code>?stream=1</code> and include <code>text/event-stream</code> in your client's Accept
          header.
        </p>
        {status && <output className="block text-xs text-zinc-200">{status}</output>}
        {credential && (
          <div className="space-y-2">
            <p className="break-words text-xs text-zinc-300">
              Use this credential with <strong>{endpoint}</strong>.{" "}
              {credential.expiresAt ? (
                <>
                  It expires at{" "}
                  <time dateTime={credential.expiresAt}>
                    {new Date(credential.expiresAt).toLocaleString()}
                  </time>
                  .
                </>
              ) : (
                "Copy this key now. Orba only shows it once."
              )}
            </p>
            <p className="text-xs text-zinc-400">
              In Langdock, add a connection with this token as the API key. Choose{" "}
              <strong>Authorization: Bearer</strong> as the header type. Paste the value below as
              shown.
            </p>
            <textarea
              readOnly
              aria-label="MCP access token"
              value={credential.token}
              onFocus={(event) => event.target.select()}
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 font-mono text-xs text-zinc-200"
            />
          </div>
        )}
      </section>
      {oauthGrants && (
        <section className="rounded-xl border border-zinc-800 bg-[#18181b] p-4 space-y-3">
          <h4 className="text-xs font-semibold text-white">Authorized MCP apps</h4>
          {oauthGrants.length === 0 && (
            <p className="text-xs text-zinc-400">No OAuth apps connected.</p>
          )}
          <ul className="space-y-2">
            {oauthGrants.map((grant) => (
              <li
                key={grant.id}
                className="flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div>
                  <strong>{grant.client}</strong>
                  <p className="text-zinc-400">
                    {grant.scope.includes("orba:mcp:chat") ? "Projects and chat" : "Projects"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void revokeOAuth(grant.id)}
                  disabled={revokingGrant !== null}
                  className="rounded-lg bg-zinc-800 px-3 py-1.5 text-white disabled:opacity-50"
                >
                  Revoke access
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="rounded-xl border border-zinc-800 bg-[#18181b] p-4 space-y-3">
        <h4 className="text-xs font-semibold text-white">Cursor</h4>
        <p className="text-xs text-zinc-400">
          Set ORBA_MCP_TOKEN in the environment Cursor starts with, then add this to
          .cursor/mcp.json.
        </p>
        <pre className="overflow-x-auto rounded-lg bg-zinc-950 p-2.5 text-xs text-zinc-300">
          {cursorConfig(endpoint)}
        </pre>
        <h4 className="text-xs font-semibold text-white">VS Code</h4>
        <p className="text-xs text-zinc-400">
          Add this to .vscode/mcp.json and enter the token when prompted.
        </p>
        <pre className="overflow-x-auto rounded-lg bg-zinc-950 p-2.5 text-xs text-zinc-300">
          {vscodeConfig(endpoint)}
        </pre>
      </section>
    </div>
  );
}

// --- Permissions View (paul, 2026-12-08: decisions from the
// in-conversation cards land here — standing policies, revocable,
// with the full request history as the audit trail) ---

type PermissionToolEntry = {
  tool: string;
  label: string;
  note: string;
  modes: string[] | null;
  mode: string;
  isStored: boolean;
  updatedAt: number | null;
};

type PermissionHistoryEntry = {
  id: string;
  tool: string;
  summary: string;
  status: string;
  decision: string | null;
  createdAt: number;
  decidedAt: number | null;
};

const POLICY_MODE_LABELS: Record<string, string> = {
  allow: "Always allow",
  ask_destructive: "Ask when destructive",
  ask: "Always ask",
  deny: "Blocked",
};

export function PermissionsView() {
  const [tools, setTools] = useState<PermissionToolEntry[]>([]);
  const [history, setHistory] = useState<PermissionHistoryEntry[]>([]);
  const [status, setStatus] = useState("Loading your permission settings…");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/settings/permissions", { cache: "no-store" });
      if (!response.ok) throw new Error("failed");
      const data = (await response.json()) as {
        tools: PermissionToolEntry[];
        history: PermissionHistoryEntry[];
      };
      setTools(data.tools ?? []);
      setHistory(data.history ?? []);
      setStatus("");
    } catch {
      setStatus("Permission settings could not be loaded.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function setMode(tool: string, mode: string) {
    setBusy(true);
    try {
      const response = await fetch("/api/settings/permissions", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool, mode }),
      });
      if (!response.ok) throw new Error("failed");
      await load();
    } catch {
      setStatus("That change could not be saved.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h3 className="text-xl font-bold text-white mb-1">Permissions</h3>
        <p className="text-xs text-zinc-400">
          What Orba agents may do in your workspace, and the record of what you approved.
          Decisions you make on the permission cards in a conversation are saved here and
          can be revoked at any time.
        </p>
      </div>
      {status && <p role="status" className="text-xs text-zinc-400">{status}</p>}

      <div className="space-y-4">
        {tools.map((entry) => (
          <div
            key={entry.tool}
            className="p-4 rounded-xl bg-[#18181b] border border-zinc-800 flex items-center justify-between gap-4"
          >
            <div>
              <div className="text-xs font-semibold text-white">{entry.label}</div>
              <div className="text-[11px] text-zinc-400">{entry.note}</div>
              {entry.isStored && (
                <div className="text-[11px] text-zinc-500 mt-1">
                  Set by you{entry.updatedAt ? ` · ${new Date(entry.updatedAt).toLocaleString()}` : ""}
                </div>
              )}
            </div>
            {entry.modes ? (
              <select
                value={entry.mode}
                disabled={busy}
                onChange={(e) => void setMode(entry.tool, e.target.value)}
                className="bg-zinc-900 border border-zinc-700 rounded-lg px-2.5 py-1 text-xs text-zinc-200 shrink-0"
                aria-label={`Permission for ${entry.label}`}
              >
                {entry.modes.map((mode) => (
                  <option key={mode} value={mode}>
                    {POLICY_MODE_LABELS[mode] ?? mode}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-[11px] text-zinc-500 shrink-0">Not gated</span>
            )}
          </div>
        ))}
      </div>

      <div>
        <h4 className="text-sm font-semibold text-white mb-2">Recent requests</h4>
        {history.length === 0 ? (
          <p className="text-xs text-zinc-500">No permission requests yet.</p>
        ) : (
          <ul className="space-y-2">
            {history.map((entry) => (
              <li key={entry.id} className="p-3 rounded-xl bg-[#18181b] border border-zinc-800">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-semibold text-white">
                    {entry.tool === "project_run_command" ? "Run a command" : entry.tool === "project_patch_file" ? "Edit a file" : entry.tool}
                  </span>
                  <span className="text-[11px] text-zinc-500">
                    {new Date(entry.createdAt).toLocaleString()}
                  </span>
                </div>
                <p className="mt-1 break-words font-mono text-[11px] text-zinc-400">{entry.summary}</p>
                <p className="mt-1 text-[11px] text-zinc-500">
                  {entry.status === "pending"
                    ? "Waiting for your decision in the conversation"
                    : `${entry.status === "allowed" ? "Allowed" : "Denied"}${entry.decision ? ` (${entry.decision.replace(/_/g, " ")})` : ""}${entry.decidedAt ? ` · ${new Date(entry.decidedAt).toLocaleString()}` : ""}`}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

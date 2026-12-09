import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  NOTIFICATION_PREFERENCES_STORAGE_KEY,
  normalizeNotificationPreferences,
  notifyRunFinished,
  readLocalNotificationPreferences,
  shapeNotificationActivity,
  writeLocalNotificationPreferences,
  type FinishedRunLike,
} from "./notifications";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("normalizeNotificationPreferences", () => {
  it("defaults completion alerts off for missing or garbage input", () => {
    expect(normalizeNotificationPreferences(undefined)).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    expect(normalizeNotificationPreferences(null)).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    expect(normalizeNotificationPreferences("yes")).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    expect(normalizeNotificationPreferences({})).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
  });

  it("accepts only a real boolean true", () => {
    expect(normalizeNotificationPreferences({ completionAlerts: true })).toEqual({
      completionAlerts: true,
    });
    expect(normalizeNotificationPreferences({ completionAlerts: "true" })).toEqual({
      completionAlerts: false,
    });
    expect(normalizeNotificationPreferences({ completionAlerts: 1 })).toEqual({
      completionAlerts: false,
    });
  });
});

describe("local mirror", () => {
  it("round-trips through localStorage and tolerates its absence", () => {
    // No localStorage in this environment: reads fall back to defaults.
    expect(readLocalNotificationPreferences()).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);

    const backing = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => void backing.set(k, v),
    });
    writeLocalNotificationPreferences({ completionAlerts: true });
    expect(backing.get(NOTIFICATION_PREFERENCES_STORAGE_KEY)).toContain("true");
    expect(readLocalNotificationPreferences()).toEqual({ completionAlerts: true });
  });
});

describe("shapeNotificationActivity", () => {
  const run = (overrides: Partial<FinishedRunLike>): FinishedRunLike => ({
    runId: "run_1",
    conversationId: "session_1",
    status: "completed",
    finishedAt: 1_000,
    ...overrides,
  });

  it("keeps only terminal runs with a finish time, newest first", () => {
    const shaped = shapeNotificationActivity([
      run({ runId: "old", finishedAt: 1_000 }),
      run({ runId: "running", status: "running", finishedAt: null }),
      run({ runId: "no-time", finishedAt: null }),
      run({ runId: "new", status: "failed", finishedAt: 3_000 }),
      run({ runId: "mid", status: "interrupted", finishedAt: 2_000 }),
    ]);
    expect(shaped.map((i) => i.runId)).toEqual(["new", "mid", "old"]);
    expect(shaped.map((i) => i.status)).toEqual(["failed", "interrupted", "completed"]);
  });

  it("carries the measured duration, profile and agent label when recorded", () => {
    const [item] = shapeNotificationActivity([
      run({
        result: { durationMs: 48_000, agentLabel: "Orba Max · Elite Execution Agent" },
        trace: { profile: "max" },
      }),
    ]);
    expect(item.durationMs).toBe(48_000);
    expect(item.profile).toBe("max");
    expect(item.agentLabel).toBe("Orba Max · Elite Execution Agent");
  });

  it("nulls unrecorded duration/profile/label instead of inventing them", () => {
    const [item] = shapeNotificationActivity([run({ result: {}, trace: {} })]);
    expect(item.durationMs).toBeNull();
    expect(item.profile).toBeNull();
    expect(item.agentLabel).toBeNull();
  });

  it("caps the list at the requested limit", () => {
    const runs = Array.from({ length: 30 }, (_, i) =>
      run({ runId: `run_${i}`, finishedAt: 1_000 + i }),
    );
    expect(shapeNotificationActivity(runs, 5)).toHaveLength(5);
    expect(shapeNotificationActivity(runs)).toHaveLength(20);
  });
});

describe("notifyRunFinished", () => {
  class FakeNotification {
    static permission: NotificationPermission = "granted";
    static instances: FakeNotification[] = [];
    constructor(
      public title: string,
      public options?: NotificationOptions,
    ) {
      FakeNotification.instances.push(this);
    }
    static async requestPermission(): Promise<NotificationPermission> {
      return FakeNotification.permission;
    }
  }

  function arrange(options: { alerts: boolean; hidden: boolean; permission: NotificationPermission }) {
    FakeNotification.instances = [];
    FakeNotification.permission = options.permission;
    vi.stubGlobal("Notification", FakeNotification);
    vi.stubGlobal("document", { visibilityState: options.hidden ? "hidden" : "visible" });
    vi.stubGlobal("localStorage", {
      getItem: (k: string) =>
        k === NOTIFICATION_PREFERENCES_STORAGE_KEY
          ? JSON.stringify({ completionAlerts: options.alerts })
          : null,
      setItem: () => {},
    });
  }

  it("shows a notification only when the preference is on, permission granted and the tab hidden", () => {
    arrange({ alerts: true, hidden: true, permission: "granted" });
    expect(notifyRunFinished()).toBe(true);
    expect(FakeNotification.instances).toHaveLength(1);
    expect(FakeNotification.instances[0].title).toContain("run finished");
  });

  it("stays silent when the preference is off", () => {
    arrange({ alerts: false, hidden: true, permission: "granted" });
    expect(notifyRunFinished()).toBe(false);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it("stays silent while the user is looking at the tab", () => {
    arrange({ alerts: true, hidden: false, permission: "granted" });
    expect(notifyRunFinished()).toBe(false);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it("stays silent without device permission", () => {
    arrange({ alerts: true, hidden: true, permission: "denied" });
    expect(notifyRunFinished()).toBe(false);
    arrange({ alerts: true, hidden: true, permission: "default" });
    expect(notifyRunFinished()).toBe(false);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it("stays silent where the Notification API does not exist", () => {
    vi.stubGlobal("document", { visibilityState: "hidden" });
    vi.stubGlobal("localStorage", {
      getItem: () => JSON.stringify({ completionAlerts: true }),
      setItem: () => {},
    });
    // Node has no global Notification; notifyRunFinished must not throw.
    expect(notifyRunFinished()).toBe(false);
  });
});

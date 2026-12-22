import type { CallerIdentity, Entitlements } from "@orbaagent/shared";
import { describe, expect, it } from "vitest";
import { completionRatePercent, formatDurationMs } from "./workspace-format";
import { type WorkspaceUsage, shapeWorkspaceOverview } from "./workspace-overview";

const noUsage: WorkspaceUsage = {
  conversations: null,
  runs: null,
  delegations: null,
  runJournal: "unconfigured",
};

function identity(partial: Partial<CallerIdentity>): CallerIdentity {
  return {
    tenantId: "tenant-1",
    userId: "user-1",
    authenticated: true,
    source: "supabase",
    ...partial,
  };
}

const entitlements: Entitlements = {
  plan: "pro",
  features: ["media.image.generate"],
  limits: { imagesPerDay: null, videosPerDay: null, maxVideoSeconds: 60, storageGb: null },
  source: "manual",
};

describe("shapeWorkspaceOverview", () => {
  it("presents a personal workspace (tenant === user) with its holder as owner", () => {
    const overview = shapeWorkspaceOverview({
      identity: identity({
        tenantId: "user-9",
        userId: "user-9",
        email: "paul@example.dev",
        displayName: "Paul",
        entitlements,
      }),
      profile: { workspaceName: "Paul's Studio" },
      usage: noUsage,
    });
    expect(overview.workspace.personal).toBe(true);
    expect(overview.workspace.name).toBe("Paul's Studio");
    expect(overview.workspace.tenantId).toBe("user-9");
    expect(overview.workspace.plan).toBe("pro");
    expect(overview.workspace.planSource).toBe("manual");
    expect(overview.workspace.features).toEqual(["media.image.generate"]);
    expect(overview.members).toEqual([
      { displayName: "Paul", email: "paul@example.dev", role: "owner", self: true },
    ]);
  });

  it("falls back to the account name when no workspace name is stored", () => {
    const overview = shapeWorkspaceOverview({
      identity: identity({ displayName: "Ada", email: "ada@example.dev" }),
      profile: {},
      usage: noUsage,
    });
    expect(overview.workspace.name).toBe("Ada");
    expect(overview.workspace.personal).toBe(false);
  });

  it("keeps the recorded role in a shared tenant and reports no plan without entitlements", () => {
    const overview = shapeWorkspaceOverview({
      identity: identity({ role: "administrator", email: "ops@example.dev" }),
      profile: {},
      usage: noUsage,
    });
    expect(overview.members[0].role).toBe("administrator");
    expect(overview.workspace.plan).toBeNull();
    expect(overview.workspace.features).toEqual([]);
    expect(overview.account.displayName).toBe("ops@example.dev");
  });

  it("passes usage through untouched, including honest nulls", () => {
    const usage: WorkspaceUsage = {
      conversations: { total: 3, archived: 1 },
      runs: null,
      delegations: { total: 2, completed: 1 },
      runJournal: "ready",
    };
    const overview = shapeWorkspaceOverview({ identity: identity({}), profile: {}, usage });
    expect(overview.usage).toEqual(usage);
  });
});

describe("formatDurationMs", () => {
  it("formats measured durations compactly", () => {
    expect(formatDurationMs(0)).toBe("0s");
    expect(formatDurationMs(48_000)).toBe("48s");
    expect(formatDurationMs(120_000)).toBe("2m");
    expect(formatDurationMs(125_000)).toBe("2m 5s");
    expect(formatDurationMs(3_600_000)).toBe("1h");
    expect(formatDurationMs(3_720_000)).toBe("1h 2m");
  });
});

describe("completionRatePercent", () => {
  it("is null until a run has finished, then a real percentage", () => {
    expect(completionRatePercent({ finishedRuns: 0, completedRuns: 0 })).toBeNull();
    expect(completionRatePercent({ finishedRuns: 4, completedRuns: 3 })).toBe(75);
    expect(completionRatePercent({ finishedRuns: 3, completedRuns: 3 })).toBe(100);
  });
});

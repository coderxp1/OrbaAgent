import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallerIdentity } from "@orbaagent/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { connectorOwner, managedApps } from "./managed-apps";
import { socialAccountLister } from "./social-accounts";
import { listSocialIntents } from "./social-intents";
import {
  type SocialProviderClient,
  executeSocialPublish,
  socialPublishIdempotencyKey,
} from "./social-publish";
import { validateSocialPublishArgs } from "./social-publish-contract";
import { publishEntryFor } from "./social-publish-policy";
import {
  claimSocialPublication,
  getSocialPublication,
  journalSocialPublicationStage,
  setSocialPublishPolicy,
} from "./social-publish-store";
import { socialPublishTool } from "./social-publish-tool";
import type { SocialAccountLister } from "./social-return";

/**
 * Blueprint §1 slice 5: the three open follow-ups from the
 * Instagram admission evidence pack (SOCIAL-REPORT-4 §6.4,
 * §6.5, §6.6):
 *
 * - §6.4 the publish tool validates caller arguments against
 *   the admitted operation's catalog-derived contract BEFORE
 *   any provider call;
 * - §6.5 a quota pre-check reads the account's publishing
 *   limit before a staged publish, refuses honestly at the
 *   limit, and degrades to a journaled warning — never a
 *   silent skip, never a fabricated pass — when the quota
 *   cannot be read;
 * - §6.6 the account lister and the connect flow agree on
 *   which auth configs are connectable: an account connected
 *   under a different (or no) configured auth config is
 *   surfaced as an inconsistency, and the publish tool does
 *   not silently trust it as a publish target.
 *
 * Everything runs against fakes. No live provider calls.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };
const callerIdentity = {
  authenticated: true,
  tenantId: "tenant-a",
  userId: "user-a",
} as CallerIdentity;
const ACCOUNT = "ca_ig_1";
const IG_USER_ID = "17841405309211844";
const PERMALINK = "https://www.instagram.com/p/xyz789/";
const CREATE_OP = "INSTAGRAM_POST_IG_USER_MEDIA";
const PUBLISH_OP = "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH";
const VERIFY_OP = "INSTAGRAM_GET_IG_MEDIA";
const QUOTA_OP = "INSTAGRAM_GET_IG_USER_CONTENT_PUBLISHING_LIMIT";
const conversationId = "session_1700000005000";

let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-social-slice5-"));
  previousDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
});

afterAll(() => {
  if (previousDb === undefined) Reflect.deleteProperty(process.env, "ORBA_PROJECT_WORKER_STATE_DB");
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousDb;
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function admitInstagram() {
  vi.stubEnv(
    "ORBA_COMPOSIO_APPROVED_PUBLISHES",
    JSON.stringify({
      instagram: {
        createOperation: CREATE_OP,
        publishOperation: PUBLISH_OP,
        verifyOperation: VERIFY_OP,
      },
    }),
  );
}

function allowPublishing(accountId = ACCOUNT) {
  setSocialPublishPolicy({
    identity,
    platform: "instagram",
    accountId,
    operationClass: "publish",
    mode: "allow",
  });
}

/** A staged-flow fake with an optional quota stage. `stages`
 *  records the provider-call order so tests can prove the
 *  quota read happens before the create stage — and that a
 *  refusal happens before everything else. */
function quotaFake(behavior: {
  quota?: { usage: number; total: number } | "throws" | "absent";
  containerId?: string;
}) {
  const containerId = behavior.containerId ?? "container_789";
  const stages: string[] = [];
  const client: SocialProviderClient = {
    async resolveProviderUserId() {
      stages.push("resolve");
      return { providerUserId: IG_USER_ID };
    },
    async createPublishContainer({ args }) {
      stages.push("create");
      if (args.ig_user_id !== IG_USER_ID) throw new Error("invalid ig_user_id");
      return { containerId };
    },
    async executePublish({ args }) {
      stages.push("publish");
      if (args.creation_id !== containerId) throw new Error("unknown container");
      return { providerObjectId: "ig_media_456" };
    },
    async verifyPublication() {
      stages.push("verify");
      return { url: PERMALINK };
    },
  };
  if (behavior.quota !== "absent") {
    client.readPublishQuota = async ({ operation }) => {
      stages.push("quota");
      expect(operation).toBe(QUOTA_OP);
      if (behavior.quota === "throws") throw new Error("quota unavailable");
      return typeof behavior.quota === "object" ? behavior.quota : { usage: 3, total: 100 };
    };
  }
  return { client, stages };
}

let intentCounter = 0;
function publishInput(client: SocialProviderClient, args?: Record<string, unknown>) {
  intentCounter += 1;
  return {
    client,
    identity,
    platform: "instagram" as const,
    accountId: ACCOUNT,
    args: args ?? { image_url: "https://example.com/photo.jpg", caption: "Launch day" },
    clientIntentId: `socint_slice5_${intentCounter}`,
  };
}

describe("§6.4 argument contract — the catalog schema as data", () => {
  const contract = publishEntryFor("instagram")?.argumentContract;

  it("the built-in entry carries the §1.1 contract and the quota operation", () => {
    expect(contract).toBeDefined();
    expect(publishEntryFor("instagram")?.quotaOperation).toBe(QUOTA_OP);
  });

  it("accepts a plain image post and a video post", () => {
    expect(
      validateSocialPublishArgs(contract!, {
        image_url: "https://example.com/photo.jpg",
        caption: "Launch day",
      }),
    ).toEqual([]);
    expect(
      validateSocialPublishArgs(contract!, {
        video_url: "https://cdn.example.com/clip.mp4?sig=abc",
        media_type: "REELS",
      }),
    ).toEqual([]);
    expect(
      validateSocialPublishArgs(contract!, {
        image_file: { name: "photo.jpg", mimetype: "image/jpeg", s3key: "uploads/photo.jpg" },
      }),
    ).toEqual([]);
  });

  it("requires exactly one media source", () => {
    const none = validateSocialPublishArgs(contract!, { caption: "text only" });
    expect(none).toHaveLength(1);
    expect(none[0].field).toBe("media");
    expect(none[0].constraint).toContain("exactly one media source is required");
    const two = validateSocialPublishArgs(contract!, {
      image_url: "https://example.com/photo.jpg",
      video_url: "https://example.com/clip.mp4",
    });
    expect(two.map((violation) => violation.field)).toContain("image_url, video_url");
    expect(two[0].constraint).toContain("exactly one media source may be given");
  });

  it("enforces the JPEG/MP4 publicly fetchable URL constraints", () => {
    const png = validateSocialPublishArgs(contract!, {
      image_url: "https://example.com/photo.png",
    });
    expect(png).toEqual([{ field: "image_url", constraint: expect.stringContaining(".jpg") }]);
    const notPublic = validateSocialPublishArgs(contract!, {
      image_url: "ftp://example.com/photo.jpg",
    });
    expect(notPublic[0].field).toBe("image_url");
    expect(notPublic[0].constraint).toContain("publicly fetchable");
    const mov = validateSocialPublishArgs(contract!, {
      video_url: "https://example.com/clip.mov",
    });
    expect(mov).toEqual([{ field: "video_url", constraint: expect.stringContaining(".mp4") }]);
    const wrongMime = validateSocialPublishArgs(contract!, {
      image_file: { name: "photo.png", mimetype: "image/png", s3key: "uploads/photo.png" },
    });
    expect(wrongMime).toEqual([
      { field: "image_file", constraint: expect.stringContaining("image/jpeg") },
    ]);
    const malformed = validateSocialPublishArgs(contract!, { video_file: { name: "clip.mp4" } });
    expect(malformed[0].field).toBe("video_file");
    expect(malformed[0].constraint).toContain("staged file reference");
  });

  it("caption boundaries are exact: 2,200 characters passes, 2,201 is refused", () => {
    const atLimit = validateSocialPublishArgs(contract!, {
      image_url: "https://example.com/photo.jpg",
      caption: "a".repeat(2200),
    });
    expect(atLimit).toEqual([]);
    const overLimit = validateSocialPublishArgs(contract!, {
      image_url: "https://example.com/photo.jpg",
      caption: "a".repeat(2201),
    });
    expect(overLimit).toEqual([
      {
        field: "caption",
        constraint: expect.stringContaining("at most 2200 characters; got 2201"),
      },
    ]);
  });

  it("caption hashtag and mention boundaries are exact: 30/20 pass, 31/21 are refused", () => {
    const tags = (count: number) => Array.from({ length: count }, (_, i) => `#tag${i}`).join(" ");
    const mentions = (count: number) =>
      Array.from({ length: count }, (_, i) => `@user${i}`).join(" ");
    expect(
      validateSocialPublishArgs(contract!, {
        image_url: "https://example.com/photo.jpg",
        caption: tags(30),
      }),
    ).toEqual([]);
    expect(
      validateSocialPublishArgs(contract!, {
        image_url: "https://example.com/photo.jpg",
        caption: tags(31),
      }),
    ).toEqual([
      { field: "caption", constraint: expect.stringContaining("at most 30 hashtags; got 31") },
    ]);
    expect(
      validateSocialPublishArgs(contract!, {
        image_url: "https://example.com/photo.jpg",
        caption: mentions(20),
      }),
    ).toEqual([]);
    expect(
      validateSocialPublishArgs(contract!, {
        image_url: "https://example.com/photo.jpg",
        caption: mentions(21),
      }),
    ).toEqual([
      { field: "caption", constraint: expect.stringContaining("at most 20 mentions; got 21") },
    ]);
  });

  it("carousel bounds are 2–10 children, and media_type refuses the deprecated VIDEO value", () => {
    const children = (count: number) => Array.from({ length: count }, (_, i) => `child_${i}`);
    expect(validateSocialPublishArgs(contract!, { children: children(2) })).toEqual([]);
    expect(validateSocialPublishArgs(contract!, { children: children(10) })).toEqual([]);
    expect(validateSocialPublishArgs(contract!, { children: children(1) })).toEqual([
      { field: "children", constraint: expect.stringContaining("between 2 and 10 items; got 1") },
    ]);
    expect(validateSocialPublishArgs(contract!, { children: children(11) })).toEqual([
      { field: "children", constraint: expect.stringContaining("between 2 and 10 items; got 11") },
    ]);
    expect(
      validateSocialPublishArgs(contract!, {
        video_url: "https://example.com/clip.mp4",
        media_type: "VIDEO",
      }),
    ).toEqual([
      { field: "media_type", constraint: expect.stringContaining("REELS, CAROUSEL, STORIES") },
    ]);
    expect(
      validateSocialPublishArgs(contract!, {
        image_url: "https://example.com/photo.jpg",
        alt_text: "a".repeat(1001),
      }),
    ).toEqual([
      { field: "alt_text", constraint: expect.stringContaining("at most 1000 characters") },
    ]);
  });

  it("an admitted entry inherits the contract and the quota operation from the built-in entry", () => {
    admitInstagram();
    const entry = publishEntryFor("instagram");
    expect(entry?.admission).toBe("admitted");
    expect(entry?.argumentContract).toBeDefined();
    expect(entry?.quotaOperation).toBe(QUOTA_OP);
  });
});

describe("§6.4 argument contract — the publish tool refuses before any provider call", () => {
  function toolWithFakes(listerAccounts: Array<{ id: string; label: null }>) {
    const { client, stages } = quotaFake({});
    let listerCalls = 0;
    const lister: SocialAccountLister = {
      async listAccounts() {
        listerCalls += 1;
        return listerAccounts;
      },
    };
    const tool = socialPublishTool(callerIdentity, { client, lister });
    return { tool, stages, listerCalls: () => listerCalls };
  }

  const context = {
    workspaceDir: "/tmp",
    tenantId: "tenant-a",
    userId: "user-a",
    agentRunId: "run-5",
    conversationId,
  };
  let callCounter = 0;
  function toolCall(
    tool: NonNullable<ReturnType<typeof socialPublishTool>>,
    args: Record<string, unknown>,
  ) {
    callCounter += 1;
    return tool.execute({ _toolCallId: `slice5-call-${callCounter}`, ...args }, { ...context });
  }

  it("a contract violation is a precise refusal: no provider call, no account listing, no intent", async () => {
    admitInstagram();
    allowPublishing();
    const { tool, stages, listerCalls } = toolWithFakes([{ id: ACCOUNT, label: null }]);
    const result = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      parameters: {
        image_url: "https://example.com/photo.jpg",
        caption: "a".repeat(2201),
      },
    });
    expect(result.success).toBe(false);
    const payload = JSON.parse(result.output) as {
      status: string;
      violations: Array<{ field: string; constraint: string }>;
    };
    expect(payload.status).toBe("invalid_arguments");
    expect(payload.violations).toEqual([
      { field: "caption", constraint: expect.stringContaining("at most 2200 characters") },
    ]);
    expect(stages).toEqual([]);
    expect(listerCalls()).toBe(0);
    expect(listSocialIntents(callerIdentity, { conversationId })).toHaveLength(0);
  });

  it("validation precedes account resolution: invalid args with no account still refuse as invalid", async () => {
    admitInstagram();
    const { tool, stages } = toolWithFakes([]);
    const result = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      parameters: { caption: "no media at all" },
    });
    expect(result.success).toBe(false);
    const payload = JSON.parse(result.output) as { status: string };
    expect(payload.status).toBe("invalid_arguments");
    expect(stages).toEqual([]);
    expect(listSocialIntents(callerIdentity, { conversationId })).toHaveLength(0);
  });

  it("a caption at exactly 2,200 characters publishes and verifies", async () => {
    admitInstagram();
    allowPublishing();
    const { tool, stages } = toolWithFakes([{ id: ACCOUNT, label: null }]);
    const result = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      parameters: {
        image_url: "https://example.com/photo.jpg",
        caption: "a".repeat(2200),
      },
    });
    expect(result.success).toBe(true);
    expect(JSON.parse(result.output).status).toBe("verified");
    expect(stages).toEqual(["quota", "resolve", "create", "publish", "verify"]);
  });
});

describe("§6.5 quota pre-check", () => {
  it("reads the quota before the create stage and proceeds when the account is below its limit", async () => {
    admitInstagram();
    allowPublishing();
    const { client, stages } = quotaFake({ quota: { usage: 99, total: 100 } });
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("verified");
    expect(stages).toEqual(["quota", "resolve", "create", "publish", "verify"]);
    if (outcome.status !== "verified") throw new Error("expected verified");
    expect(outcome.record.quotaWarning).toBeNull();
  });

  it("at the limit it refuses honestly: no create, no publish, the attempt is recorded failed", async () => {
    admitInstagram();
    allowPublishing();
    const { client, stages } = quotaFake({ quota: { usage: 100, total: 100 } });
    const input = publishInput(client);
    const outcome = await executeSocialPublish(input);
    expect(outcome.status).toBe("failed");
    if (outcome.status !== "failed") throw new Error("expected failed");
    expect(outcome.reason).toContain("publishing limit");
    expect(outcome.reason).toContain("100 of 100");
    // The refusal happened at the pre-check: the quota read
    // is the ONLY provider call — no container was burned.
    expect(stages).toEqual(["quota"]);
    const key = socialPublishIdempotencyKey({
      tenantId: identity.tenantId,
      userId: identity.userId,
      platform: "instagram",
      accountId: ACCOUNT,
      publishOperation: PUBLISH_OP,
      args: input.args,
      clientIntentId: input.clientIntentId,
    });
    expect(getSocialPublication(identity, key)?.status).toBe("failed");
    // The recorded refusal is terminal for this attempt.
    const repeat = await executeSocialPublish(input);
    expect(repeat.status).toBe("already_recorded");
    expect(stages).toEqual(["quota"]);
  });

  it("a quota read failure degrades to a warning journaled with the publication — and proceeds", async () => {
    admitInstagram();
    allowPublishing();
    const { client, stages } = quotaFake({ quota: "throws" });
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("verified");
    expect(stages).toEqual(["quota", "resolve", "create", "publish", "verify"]);
    if (outcome.status !== "verified") throw new Error("expected verified");
    // The warning is ON the publication record, not just in
    // a log line: it is stated with the outcome.
    expect(outcome.record.quotaWarning).toContain("could not be checked");
    expect(outcome.record.quotaWarning).toContain(QUOTA_OP);
    const stored = getSocialPublication(identity, outcome.record.idempotencyKey);
    expect(stored?.quotaWarning).toBe(outcome.record.quotaWarning);
  });

  it("the warning reaches the tool's outcome payload", async () => {
    admitInstagram();
    allowPublishing();
    const { client } = quotaFake({ quota: "throws" });
    const lister: SocialAccountLister = {
      async listAccounts() {
        return [{ id: ACCOUNT, label: null }];
      },
    };
    const tool = socialPublishTool(callerIdentity, { client, lister });
    const result = await tool!.execute(
      {
        _toolCallId: "slice5-quota-warning",
        platform: "instagram",
        action: "publish",
        parameters: { image_url: "https://example.com/photo.jpg", caption: "Launch day" },
      },
      {
        workspaceDir: "/tmp",
        tenantId: "tenant-a",
        userId: "user-a",
        agentRunId: "run-5",
        conversationId,
      },
    );
    expect(result.success).toBe(true);
    const payload = JSON.parse(result.output) as { status: string; quotaWarning?: string };
    expect(payload.status).toBe("verified");
    expect(payload.quotaWarning).toContain("could not be checked");
  });

  it("a client without the quota method skips the check entirely (no warning, no fabricated pass)", async () => {
    admitInstagram();
    allowPublishing();
    const { client, stages } = quotaFake({ quota: "absent" });
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("verified");
    expect(stages).toEqual(["resolve", "create", "publish", "verify"]);
    if (outcome.status !== "verified") throw new Error("expected verified");
    expect(outcome.record.quotaWarning).toBeNull();
  });

  it("resumption of a journaled container is not quota-gated: the staged object already exists", async () => {
    admitInstagram();
    allowPublishing();
    const args = { image_url: "https://example.com/photo.jpg", caption: "Launch day" };
    const clientIntentId = "socint_slice5_resume";
    const key = socialPublishIdempotencyKey({
      tenantId: identity.tenantId,
      userId: identity.userId,
      platform: "instagram",
      accountId: ACCOUNT,
      publishOperation: PUBLISH_OP,
      args,
      clientIntentId,
    });
    const claim = claimSocialPublication({
      identity,
      idempotencyKey: key,
      platform: "instagram",
      accountId: ACCOUNT,
      publishOperation: PUBLISH_OP,
      createOperation: CREATE_OP,
    });
    expect(claim.claimed).toBe(true);
    journalSocialPublicationStage(key, { providerUserId: IG_USER_ID });
    journalSocialPublicationStage(key, {
      containerId: "container_original",
      containerCreatedAt: Date.now(),
    });
    // Even with the account AT its limit, the resume
    // publishes the container that was already created —
    // the pre-check guards creating a NEW staged object.
    const { client, stages } = quotaFake({
      quota: { usage: 100, total: 100 },
      containerId: "container_original",
    });
    const outcome = await executeSocialPublish({
      client,
      identity,
      platform: "instagram",
      accountId: ACCOUNT,
      args,
      clientIntentId,
    });
    expect(outcome.status).toBe("verified");
    expect(stages).toEqual(["publish", "verify"]);
  });
});

describe("§6.6 account-lister auth-config consistency", () => {
  function stubConnectedAccounts(rows: Array<Record<string, unknown>>) {
    vi.stubEnv("ORBA_COMPOSIO_API_KEY", "slice5-fixture-key");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith("/connected_accounts")) {
          return Response.json({
            items: rows,
            next_cursor: null,
            total_items: rows.length,
            total_pages: 1,
            current_page: 1,
          });
        }
        return Response.json({});
      }),
    );
  }

  function accountRow(id: string, authConfigId: string) {
    return {
      id,
      user_id: connectorOwner(identity),
      status: "ACTIVE",
      toolkit: { slug: "instagram" },
      auth_config: { id: authConfigId, is_composio_managed: false, is_disabled: false },
    };
  }

  it("flags an account connected under a different auth config than the configured one", async () => {
    vi.stubEnv("ORBA_CONNECTOR_AUTH_CONFIGS", JSON.stringify({ instagram: "ac_configured" }));
    stubConnectedAccounts([
      accountRow("ca_good", "ac_configured"),
      accountRow("ca_foreign", "ac_foreign"),
      // Another toolkit's account is not a social account
      // for this platform at all.
      { ...accountRow("ca_other_toolkit", "ac_configured"), toolkit: { slug: "tiktok" } },
    ]);
    const lister = socialAccountLister();
    expect(lister).not.toBeNull();
    const accounts = await lister!.listAccounts({ identity, platform: "instagram" });
    expect(accounts).toEqual([
      { id: "ca_good", label: null },
      { id: "ca_foreign", label: null, authConfigInconsistent: true },
    ]);
  });

  it("flags every account when no auth config is configured — the connect flow refuses under the same configuration", async () => {
    vi.stubEnv("ORBA_CONNECTOR_AUTH_CONFIGS", "{}");
    stubConnectedAccounts([accountRow("ca_orphan", "ac_anything")]);
    const lister = socialAccountLister();
    const accounts = await lister!.listAccounts({ identity, platform: "instagram" });
    expect(accounts).toEqual([{ id: "ca_orphan", label: null, authConfigInconsistent: true }]);
    // The connect flow under this same configuration refuses
    // to connect Instagram at all (canConnectSocial requires
    // a configured auth config): lister and connect flow
    // agree on what is connectable.
    const apps = managedApps();
    expect(apps).not.toBeNull();
    await expect(apps!.connect(identity, "instagram")).rejects.toThrow(
      "App authorization is not configured.",
    );
  });

  it("the publish tool refuses a flagged account before any provider call", async () => {
    admitInstagram();
    allowPublishing();
    const { client, stages } = quotaFake({});
    const lister: SocialAccountLister = {
      async listAccounts() {
        return [{ id: ACCOUNT, label: null, authConfigInconsistent: true }];
      },
    };
    const tool = socialPublishTool(callerIdentity, { client, lister });
    const result = await tool!.execute(
      {
        _toolCallId: "slice5-flagged",
        platform: "instagram",
        action: "publish",
        parameters: { image_url: "https://example.com/photo.jpg", caption: "Launch day" },
      },
      {
        workspaceDir: "/tmp",
        tenantId: "tenant-a",
        userId: "user-a",
        agentRunId: "run-5",
        conversationId,
      },
    );
    expect(result.success).toBe(false);
    const payload = JSON.parse(result.output) as { status: string; accountId: string };
    expect(payload.status).toBe("account_auth_config_inconsistent");
    expect(payload.accountId).toBe(ACCOUNT);
    expect(stages).toEqual([]);
  });

  it("the account-selection response surfaces the flag on the flagged account only", async () => {
    admitInstagram();
    const { client } = quotaFake({});
    const lister: SocialAccountLister = {
      async listAccounts() {
        return [
          { id: ACCOUNT, label: null },
          { id: "ca_ig_2", label: null, authConfigInconsistent: true },
        ];
      },
    };
    const tool = socialPublishTool(callerIdentity, { client, lister });
    const result = await tool!.execute(
      {
        _toolCallId: "slice5-selection",
        platform: "instagram",
        action: "publish",
        parameters: { image_url: "https://example.com/photo.jpg", caption: "Launch day" },
      },
      {
        workspaceDir: "/tmp",
        tenantId: "tenant-a",
        userId: "user-a",
        agentRunId: "run-5",
        conversationId,
      },
    );
    expect(result.success).toBe(false);
    const payload = JSON.parse(result.output) as {
      status: string;
      accounts: Array<{ id: string; authConfigInconsistent?: boolean }>;
    };
    expect(payload.status).toBe("account_selection_required");
    expect(payload.accounts).toEqual([
      { id: ACCOUNT, label: null },
      { id: "ca_ig_2", label: null, authConfigInconsistent: true },
    ]);
  });
});

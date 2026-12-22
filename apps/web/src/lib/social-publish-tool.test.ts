import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallerIdentity } from "@orbaagent/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getSocialIntent, listSocialIntents } from "./social-intents";
import type { SocialProviderClient } from "./social-publish";
import { getSocialPublishArgs } from "./social-publish-store";
import { revokeSocialPublishPolicy, setSocialPublishPolicy } from "./social-publish-store";
import { socialPublishTool } from "./social-publish-tool";
import type { SocialAccountLister } from "./social-return";

/**
 * Blueprint §1 slice 3: the publish_connected_app chat tool
 * (TIER_2_PUBLISH). The provider client and the account
 * lister are injected fakes — no live Composio calls.
 *
 * The classification property under test: the tool can only
 * ever run the platform's registered publish operation. A
 * read-tier slug is refused outright, before account
 * resolution and before any provider call.
 */

const identity = {
  authenticated: true,
  tenantId: "tenant-a",
  userId: "user-a",
} as CallerIdentity;
const ACCOUNT = "ca_ig_1";
const OTHER_ACCOUNT = "ca_ig_2";
const conversationId = "session_1700000000000";

let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-social-tool-"));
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
});

function admitInstagram() {
  vi.stubEnv(
    "ORBA_COMPOSIO_APPROVED_PUBLISHES",
    JSON.stringify({
      instagram: {
        createOperation: "INSTAGRAM_POST_IG_USER_MEDIA",
        publishOperation: "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH",
        verifyOperation: "INSTAGRAM_GET_IG_MEDIA",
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

interface FakeCalls {
  execute: number;
  verify: number;
}

function fakeClient(behavior: { verifyUrl?: string | null } = {}): {
  client: SocialProviderClient;
  calls: FakeCalls;
} {
  const calls: FakeCalls = { execute: 0, verify: 0 };
  const client: SocialProviderClient = {
    // Instagram is staged: resolution and container creation
    // precede the publish stage counted as `execute`.
    async resolveProviderUserId() {
      return { providerUserId: "17841405309211844" };
    },
    async createPublishContainer() {
      return { containerId: "container_123" };
    },
    async executePublish() {
      calls.execute += 1;
      return { providerObjectId: "ig_post_123" };
    },
    async verifyPublication() {
      calls.verify += 1;
      // Reads the caller's behavior object live, so a test
      // can change what the read-back returns between calls.
      return behavior.verifyUrl === null
        ? null
        : { url: behavior.verifyUrl ?? "https://www.instagram.com/p/abc123/" };
    },
  };
  return { client, calls };
}

function fakeLister(accountIds: string[]): SocialAccountLister {
  return {
    async listAccounts() {
      return accountIds.map((id) => ({ id, label: null }));
    },
  };
}

const context = {
  workspaceDir: "/tmp",
  tenantId: "tenant-a",
  userId: "user-a",
  agentRunId: "run-1",
  conversationId,
};

let callCounter = 0;
function toolCall(
  tool: NonNullable<ReturnType<typeof socialPublishTool>>,
  args: Record<string, unknown>,
) {
  callCounter += 1;
  return tool.execute({ _toolCallId: `call-${callCounter}`, ...args }, { ...context });
}

describe("publish_connected_app tool", () => {
  it("carries the TIER_2_PUBLISH classification and the registry-only operation surface", () => {
    const { client } = fakeClient();
    const tool = socialPublishTool(identity, { client, lister: fakeLister([ACCOUNT]) });
    expect(tool?.definition.name).toBe("publish_connected_app");
    expect(tool?.metadata?.riskTier).toBe("TIER_2_PUBLISH");
  });

  it("refuses a read-registry slug outright — no provider call, no account resolution side effects", async () => {
    admitInstagram();
    allowPublishing();
    const { client, calls } = fakeClient();
    const tool = socialPublishTool(identity, { client, lister: fakeLister([ACCOUNT]) });
    expect(tool).toBeDefined();
    for (const readSlug of [
      "GMAIL_FETCH_EMAILS",
      "SLACK_SEARCH_MESSAGES",
      "NOTION_SEARCH_NOTION_PAGE",
    ]) {
      const result = await toolCall(tool!, {
        platform: "instagram",
        action: "publish",
        operation: readSlug,
        parameters: { caption: "Launch day" },
      });
      expect(result.success).toBe(false);
      expect(result.output).toContain("is a read operation");
    }
    expect(calls.execute).toBe(0);
    expect(listSocialIntents(identity, { conversationId })).toHaveLength(0);
  });

  it("refuses an unregistered operation and a platform with no registry entry", async () => {
    admitInstagram();
    const { client, calls } = fakeClient();
    const tool = socialPublishTool(identity, { client, lister: fakeLister([ACCOUNT]) });
    const wrongOp = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      operation: "INSTAGRAM_DELETE_POST",
      parameters: { caption: "x" },
    });
    expect(wrongOp.success).toBe(false);
    expect(wrongOp.output).toContain("is not the registered publish operation");
    const noEntry = await toolCall(tool!, {
      platform: "tiktok",
      action: "publish",
      parameters: { caption: "x" },
    });
    expect(noEntry.success).toBe(false);
    expect(noEntry.output).toContain("No publish operation is registered");
    expect(calls.execute).toBe(0);
  });

  it("refuses a non-admitted platform entry — the proposed Instagram entry never executes", async () => {
    allowPublishing();
    const { client, calls } = fakeClient();
    const tool = socialPublishTool(identity, { client, lister: fakeLister([ACCOUNT]) });
    const result = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      parameters: { image_url: "https://example.com/photo.jpg", caption: "Launch day" },
    });
    expect(result.success).toBe(false);
    const payload = JSON.parse(result.output) as { status: string };
    expect(payload.status).toBe("admission_pending");
    expect(calls.execute).toBe(0);
  });

  it("publishes and reports verified only with the genuine read-back link", async () => {
    admitInstagram();
    allowPublishing();
    const { client, calls } = fakeClient();
    const tool = socialPublishTool(identity, { client, lister: fakeLister([ACCOUNT]) });
    const result = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      parameters: { image_url: "https://example.com/photo.jpg", caption: "Launch day" },
    });
    expect(result.success).toBe(true);
    const payload = JSON.parse(result.output) as { status: string; url: string; accountId: string };
    expect(payload.status).toBe("verified");
    expect(payload.url).toBe("https://www.instagram.com/p/abc123/");
    expect(payload.accountId).toBe(ACCOUNT);
    expect(calls.execute).toBe(1);
  });

  it("an unverifiable publish is not a success, and the verify action can complete it later", async () => {
    admitInstagram();
    allowPublishing();
    const behavior: { verifyUrl?: string | null } = { verifyUrl: null };
    const { client, calls } = fakeClient(behavior);
    const tool = socialPublishTool(identity, { client, lister: fakeLister([ACCOUNT]) });
    const published = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      parameters: { image_url: "https://example.com/photo.jpg", caption: "Launch day" },
    });
    expect(published.success).toBe(false);
    const payload = JSON.parse(published.output) as { status: string; publicationKey: string };
    expect(payload.status).toBe("published_unverified");
    // The read-back starts returning the object: verify
    // upgrades the SAME record — no second publish.
    behavior.verifyUrl = "https://www.instagram.com/p/abc123/";
    const verified = await toolCall(tool!, {
      platform: "instagram",
      action: "verify",
      publicationKey: payload.publicationKey,
    });
    expect(verified.success).toBe(true);
    expect(JSON.parse(verified.output).url).toBe("https://www.instagram.com/p/abc123/");
    expect(calls.execute).toBe(1);
  });

  it("with no connected account it raises a connect intent carrying the stored publish args", async () => {
    admitInstagram();
    const { client, calls } = fakeClient();
    const tool = socialPublishTool(identity, { client, lister: fakeLister([]) });
    const result = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      parameters: { image_url: "https://example.com/photo.jpg", caption: "Launch day" },
    });
    expect(result.success).toBe(false);
    const payload = JSON.parse(result.output) as { status: string; intentId: string };
    expect(payload.status).toBe("connection_required");
    const intent = getSocialIntent(identity, payload.intentId);
    expect(intent?.status).toBe("pending");
    // The intent's task reference resolves to the original
    // publish arguments — the resumed task republishes THIS
    // content, not a reconstruction.
    const { socialIntentTaskRef } = await import("./social-intents");
    const ref = socialIntentTaskRef(intent!)?.publishArgsRef;
    expect(ref).toBeTruthy();
    expect(getSocialPublishArgs(identity, ref!)?.args).toEqual({
      image_url: "https://example.com/photo.jpg",
      caption: "Launch day",
    });
    expect(calls.execute).toBe(0);
    // A re-issued blocked call joins the same intent instead
    // of raising a second card.
    const again = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      parameters: { image_url: "https://example.com/photo.jpg", caption: "Launch day" },
    });
    expect(JSON.parse(again.output).intentId).toBe(payload.intentId);
  });

  it("with several accounts and no default it asks for a selection; with a default it uses it", async () => {
    admitInstagram();
    allowPublishing(OTHER_ACCOUNT);
    const { client, calls } = fakeClient();
    const tool = socialPublishTool(identity, {
      client,
      lister: fakeLister([ACCOUNT, OTHER_ACCOUNT]),
    });
    const result = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      parameters: { image_url: "https://example.com/photo.jpg", caption: "Launch day" },
    });
    const payload = JSON.parse(result.output) as {
      status: string;
      accounts: Array<{ id: string }>;
    };
    expect(payload.status).toBe("account_selection_required");
    expect(payload.accounts.map((account) => account.id)).toEqual([ACCOUNT, OTHER_ACCOUNT]);
    expect(calls.execute).toBe(0);

    setSocialPublishPolicy({
      identity,
      platform: "instagram",
      accountId: OTHER_ACCOUNT,
      operationClass: "publish",
      mode: "allow",
      isDefaultAccount: true,
    });
    const withDefault = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      parameters: { image_url: "https://example.com/photo.jpg", caption: "Launch day" },
    });
    expect(withDefault.success).toBe(true);
    expect(JSON.parse(withDefault.output).accountId).toBe(OTHER_ACCOUNT);
    expect(calls.execute).toBe(1);
  });

  it("revocation takes effect on the very next publish attempt", async () => {
    admitInstagram();
    allowPublishing();
    const { client, calls } = fakeClient();
    const tool = socialPublishTool(identity, { client, lister: fakeLister([ACCOUNT]) });
    const first = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      parameters: { image_url: "https://example.com/photo.jpg", caption: "First" },
    });
    expect(first.success).toBe(true);
    expect(calls.execute).toBe(1);
    expect(
      revokeSocialPublishPolicy(identity, {
        platform: "instagram",
        accountId: ACCOUNT,
        operationClass: "publish",
      }),
    ).toBe(true);
    const second = await toolCall(tool!, {
      platform: "instagram",
      action: "publish",
      parameters: { image_url: "https://example.com/photo.jpg", caption: "Second" },
    });
    expect(second.success).toBe(false);
    expect(JSON.parse(second.output).status).toBe("authorization_required");
    expect(calls.execute).toBe(1);
  });

  it("refuses to publish in read-only mode", async () => {
    admitInstagram();
    allowPublishing();
    const { client, calls } = fakeClient();
    const tool = socialPublishTool(identity, { client, lister: fakeLister([ACCOUNT]) });
    const result = await tool!.execute(
      { platform: "instagram", action: "publish", parameters: { caption: "x" } },
      { ...context, readOnly: true },
    );
    expect(result.success).toBe(false);
    expect(result.output).toContain("read-only");
    expect(calls.execute).toBe(0);
  });
});

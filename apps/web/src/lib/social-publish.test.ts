import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { approvedReadOperations } from "./managed-apps";
import {
  type SocialProviderClient,
  executeSocialPublish,
  isPublishSuccess,
  socialPublishIdempotencyKey,
} from "./social-publish";
import { publishEntryFor, publishRegistry } from "./social-publish-policy";
import {
  checkSocialPublishAuthorization,
  getSocialPublication,
  revokeSocialPublishPolicy,
  setSocialPublishPolicy,
} from "./social-publish-store";

/**
 * Blueprint §1 slice 2: the publish execution path, the
 * separately classified publish registry, the CONN-RW-CLASS
 * cross-check, and scoped publishing authorizations.
 * The provider is an injected fake — no live Composio calls.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };
const ACCOUNT = "ca_ig_1";
const OTHER_ACCOUNT = "ca_ig_2";

let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-social-publish-"));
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

/** Admits Instagram in the registry with the verified
 *  three-operation schema, the operator admission mechanism
 *  (design §3.1, SOCIAL-ADMISSION-INSTAGRAM.md §4). */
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

function fakeClient(
  behavior: {
    verifyUrl?: string | null;
    verifyThrows?: boolean;
    executeThrows?: boolean;
  } = {},
): { client: SocialProviderClient; calls: FakeCalls } {
  const calls: FakeCalls = { execute: 0, verify: 0 };
  const client: SocialProviderClient = {
    // Instagram is a staged platform: the publish path
    // resolves the IG user id and creates the container
    // before the publish stage this fake counts as `execute`.
    async resolveProviderUserId() {
      return { providerUserId: "17841405309211844" };
    },
    async createPublishContainer() {
      return { containerId: "container_123" };
    },
    async executePublish() {
      calls.execute += 1;
      if (behavior.executeThrows) throw new Error("provider refused");
      return { providerObjectId: "ig_post_123" };
    },
    async verifyPublication() {
      calls.verify += 1;
      if (behavior.verifyThrows) throw new Error("read-back unavailable");
      return behavior.verifyUrl === null
        ? null
        : { url: behavior.verifyUrl ?? "https://www.instagram.com/p/abc123/" };
    },
  };
  return { client, calls };
}

let intentCounter = 0;
function publishInput(client: SocialProviderClient) {
  intentCounter += 1;
  return {
    client,
    identity,
    platform: "instagram" as const,
    accountId: ACCOUNT,
    args: { caption: "Launch day", media: ["photo-1"] },
    clientIntentId: `socint_test_${intentCounter}`,
  };
}

describe("publish registry (separately classified tier)", () => {
  it("registers Instagram as publish-class with admission to-verify (capability matrix §1)", () => {
    const entry = publishEntryFor("instagram");
    expect(entry?.operationClass).toBe("publish");
    expect(entry?.admission).toBe("to-verify");
    // The live-catalog-verified staged operation set
    // (SOCIAL-ADMISSION-INSTAGRAM.md §1): create the media
    // container, publish it, verify by media id.
    expect(entry?.createOperation).toBe("INSTAGRAM_POST_IG_USER_MEDIA");
    expect(entry?.publishOperation).toBe("INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH");
    expect(entry?.verifyOperation).toBe("INSTAGRAM_GET_IG_MEDIA");
    expect(publishRegistry().instagram.publishOperation).toBe(
      "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH",
    );
    // The wrong slugs from the pre-evidence registry are
    // gone entirely: INSTAGRAM_CREATE_POST is deprecated
    // (and publish-step-only), INSTAGRAM_GET_POST does not
    // exist in the catalog.
    const allOperations = Object.values(publishRegistry()).flatMap((registered) => [
      registered.createOperation,
      registered.publishOperation,
      registered.verifyOperation,
    ]);
    expect(allOperations).not.toContain("INSTAGRAM_CREATE_POST");
    expect(allOperations).not.toContain("INSTAGRAM_GET_POST");
  });

  it("refuses to execute a non-admitted entry — no provider call happens", async () => {
    const { client, calls } = fakeClient();
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("admission_pending");
    expect(calls.execute).toBe(0);
    expect(isPublishSuccess(outcome)).toBe(false);
  });
});

describe("CONN-RW-CLASS cross-check: the read path refuses publish-registered operations", () => {
  it("drops a publish-registered slug from the approved reads even when an operator configures it as a read", () => {
    vi.stubEnv(
      "ORBA_COMPOSIO_APPROVED_READS",
      JSON.stringify({ instagram: "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH" }),
    );
    const reads = approvedReadOperations();
    expect(Object.values(reads)).not.toContain("INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH");
    expect(reads).not.toHaveProperty("instagram");
    // Genuine reads are unaffected by the cross-check.
    expect(reads.gmail).toBe("GMAIL_FETCH_EMAILS");
  });

  it("still refuses the publish slug when it is admitted for publishing at the same time", () => {
    admitInstagram();
    vi.stubEnv(
      "ORBA_COMPOSIO_APPROVED_READS",
      JSON.stringify({ instagram: "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH" }),
    );
    const reads = approvedReadOperations();
    expect(Object.values(reads)).not.toContain("INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH");
  });
});

describe("scoped publishing authorization (five-field scope, revocation)", () => {
  it("asks when no policy covers the scope, and a policy for one account/platform says nothing about another", () => {
    const scope = { platform: "instagram" as const, operationClass: "publish" as const };
    expect(checkSocialPublishAuthorization(identity, { ...scope, accountId: ACCOUNT })).toBe("ask");
    allowPublishing(ACCOUNT);
    expect(checkSocialPublishAuthorization(identity, { ...scope, accountId: ACCOUNT })).toBe(
      "allow",
    );
    expect(checkSocialPublishAuthorization(identity, { ...scope, accountId: OTHER_ACCOUNT })).toBe(
      "ask",
    );
    expect(
      checkSocialPublishAuthorization(identity, {
        platform: "facebook",
        accountId: ACCOUNT,
        operationClass: "publish",
      }),
    ).toBe("ask");
    expect(
      checkSocialPublishAuthorization(
        { tenantId: "tenant-a", userId: "user-b" },
        { ...scope, accountId: ACCOUNT },
      ),
    ).toBe("ask");
  });

  it("revocation removes the authorization immediately; the account itself is untouched", () => {
    allowPublishing(ACCOUNT);
    expect(
      revokeSocialPublishPolicy(identity, {
        platform: "instagram",
        accountId: ACCOUNT,
        operationClass: "publish",
      }),
    ).toBe(true);
    expect(
      checkSocialPublishAuthorization(identity, {
        platform: "instagram",
        accountId: ACCOUNT,
        operationClass: "publish",
      }),
    ).toBe("ask");
    // A second revocation has nothing to remove.
    expect(
      revokeSocialPublishPolicy(identity, {
        platform: "instagram",
        accountId: ACCOUNT,
        operationClass: "publish",
      }),
    ).toBe(false);
  });

  it("an expired policy no longer authorizes", () => {
    setSocialPublishPolicy({
      identity,
      platform: "instagram",
      accountId: ACCOUNT,
      operationClass: "publish",
      mode: "allow",
      expiresAt: Date.now() - 1_000,
    });
    expect(
      checkSocialPublishAuthorization(identity, {
        platform: "instagram",
        accountId: ACCOUNT,
        operationClass: "publish",
      }),
    ).toBe("ask");
  });
});

describe("executeSocialPublish", () => {
  it("requires authorization before any provider call", async () => {
    admitInstagram();
    revokeSocialPublishPolicy(identity, {
      platform: "instagram",
      accountId: ACCOUNT,
      operationClass: "publish",
    });
    const { client, calls } = fakeClient();
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("authorization_required");
    expect(calls.execute).toBe(0);
  });

  it("a scoped deny ends the attempt — no execution, no fallback", async () => {
    admitInstagram();
    setSocialPublishPolicy({
      identity,
      platform: "instagram",
      accountId: ACCOUNT,
      operationClass: "publish",
      mode: "deny",
    });
    const { client, calls } = fakeClient();
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("denied");
    expect(calls.execute).toBe(0);
    revokeSocialPublishPolicy(identity, {
      platform: "instagram",
      accountId: ACCOUNT,
      operationClass: "publish",
    });
  });

  it("publishes and verifies by read-back: the genuine link comes from the read-back", async () => {
    admitInstagram();
    allowPublishing();
    const { client, calls } = fakeClient({ verifyUrl: "https://www.instagram.com/p/xyz789/" });
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("verified");
    expect(isPublishSuccess(outcome)).toBe(true);
    if (outcome.status !== "verified") throw new Error("expected verified");
    expect(outcome.url).toBe("https://www.instagram.com/p/xyz789/");
    expect(calls.execute).toBe(1);
    expect(calls.verify).toBe(1);
  });

  it("idempotency: the same authorized attempt executes once; a repeat returns the recorded outcome", async () => {
    admitInstagram();
    allowPublishing();
    const { client, calls } = fakeClient();
    const input = publishInput(client);
    const first = await executeSocialPublish(input);
    expect(first.status).toBe("verified");
    const second = await executeSocialPublish(input);
    expect(second.status).toBe("already_recorded");
    if (second.status !== "already_recorded") throw new Error("expected already_recorded");
    expect(second.record.status).toBe("verified");
    expect(calls.execute).toBe(1);
    // A genuinely new attempt (new intent) with identical
    // content is a different key and executes again.
    const third = await executeSocialPublish({ ...input, clientIntentId: "socint_test_new" });
    expect(third.status).toBe("verified");
    expect(calls.execute).toBe(2);
  });

  it("an unverifiable publish is NOT reported as success", async () => {
    admitInstagram();
    allowPublishing();
    const { client, calls } = fakeClient({ verifyUrl: null });
    const input = publishInput(client);
    const outcome = await executeSocialPublish(input);
    expect(outcome.status).toBe("published_unverified");
    expect(isPublishSuccess(outcome)).toBe(false);
    expect(calls.execute).toBe(1);
    const key = socialPublishIdempotencyKey({
      tenantId: identity.tenantId,
      userId: identity.userId,
      platform: "instagram",
      accountId: ACCOUNT,
      publishOperation: "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH",
      args: input.args,
      clientIntentId: input.clientIntentId,
    });
    const record = getSocialPublication(identity, key);
    expect(record?.status).toBe("published_unverified");
    expect(record?.providerObjectId).toBe("ig_post_123");
    expect(record?.verifiedUrl).toBeNull();
  });

  it("a read-back that throws also leaves the publish unverified, never successful", async () => {
    admitInstagram();
    allowPublishing();
    const { client } = fakeClient({ verifyThrows: true });
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("published_unverified");
    expect(isPublishSuccess(outcome)).toBe(false);
  });

  it("a provider rejection is recorded as failed, with nothing posted", async () => {
    admitInstagram();
    allowPublishing();
    const { client } = fakeClient({ executeThrows: true });
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("failed");
    expect(isPublishSuccess(outcome)).toBe(false);
  });
});

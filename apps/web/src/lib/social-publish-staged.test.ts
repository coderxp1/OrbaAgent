import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { approvedReadOperations } from "./managed-apps";
import {
  SOCIAL_CONTAINER_TTL_MS,
  SocialProviderAlreadyPublishedError,
  type SocialProviderClient,
  executeSocialPublish,
  isPublishSuccess,
  socialPublishIdempotencyKey,
} from "./social-publish";
import { publishEntryFor, publishRegisteredOperations } from "./social-publish-policy";
import {
  claimSocialPublication,
  getSocialPublication,
  journalSocialPublicationStage,
  setSocialPublishPolicy,
} from "./social-publish-store";

/**
 * Blueprint §1 slice 4: the corrected Instagram operation
 * model (SOCIAL-ADMISSION-INSTAGRAM.md §6). The provider is
 * a fake implementing the LIVE CATALOG schemas: resolution
 * via INSTAGRAM_GET_USER_INFO, container creation via
 * INSTAGRAM_POST_IG_USER_MEDIA (which requires the numeric
 * IG user id and refuses anything else — including the
 * Composio connected-account id), publication via
 * INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH (409 on a double
 * publish), read-back via INSTAGRAM_GET_IG_MEDIA addressed
 * by ig_media_id. No live provider calls.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };
const ACCOUNT = "ca_ig_1";
const IG_USER_ID = "17841405309211844";
const MEDIA_ID = "ig_media_456";
const PERMALINK = "https://www.instagram.com/p/xyz789/";

const CREATE_OP = "INSTAGRAM_POST_IG_USER_MEDIA";
const PUBLISH_OP = "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH";
const VERIFY_OP = "INSTAGRAM_GET_IG_MEDIA";

let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-social-staged-"));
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
  vi.restoreAllMocks();
});

/** Admits Instagram with the pack's recommended value
 *  (SOCIAL-ADMISSION-INSTAGRAM.md §4): the three-operation
 *  schema, nothing else. */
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

function allowPublishing() {
  setSocialPublishPolicy({
    identity,
    platform: "instagram",
    accountId: ACCOUNT,
    operationClass: "publish",
    mode: "allow",
  });
}

interface CatalogBehavior {
  resolve?: "ok" | "throws" | "empty";
  publish?: "ok" | "already" | "already-no-id";
  verifyUrl?: string | null;
  containerId?: string;
}

function catalogFake(behavior: CatalogBehavior = {}) {
  const containerId = behavior.containerId ?? "container_789";
  const stages: string[] = [];
  const seen: {
    resolveOperation?: string;
    createArgs?: Record<string, unknown>;
    publishArgs?: Record<string, unknown>;
    verifyIdArgument?: string;
    verifyObjectId?: string;
  } = {};
  const client: SocialProviderClient = {
    async resolveProviderUserId({ operation }) {
      stages.push("resolve");
      seen.resolveOperation = operation;
      if (behavior.resolve === "throws") throw new Error("resolution unavailable");
      return { providerUserId: behavior.resolve === "empty" ? "" : IG_USER_ID };
    },
    async createPublishContainer({ args }) {
      stages.push("create");
      seen.createArgs = args;
      // Catalog schema (§1.1): ig_user_id is required and is
      // the numeric IG id. Anything else — above all the
      // Composio connected-account id — is refused, the way
      // the real operation refuses it.
      if (args.ig_user_id !== IG_USER_ID) throw new Error("invalid ig_user_id");
      return { containerId };
    },
    async executePublish({ args }) {
      stages.push("publish");
      seen.publishArgs = args;
      if (args.ig_user_id !== IG_USER_ID) throw new Error("invalid ig_user_id");
      if (args.creation_id !== containerId) throw new Error("unknown container");
      if (behavior.publish === "already") throw new SocialProviderAlreadyPublishedError(MEDIA_ID);
      if (behavior.publish === "already-no-id") throw new SocialProviderAlreadyPublishedError(null);
      return { providerObjectId: MEDIA_ID };
    },
    async verifyPublication({ providerObjectId, idArgument }) {
      stages.push("verify");
      seen.verifyIdArgument = idArgument;
      seen.verifyObjectId = providerObjectId;
      return behavior.verifyUrl === null ? null : { url: behavior.verifyUrl ?? PERMALINK };
    },
  };
  return { client, stages, seen };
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
    clientIntentId: `socint_staged_${intentCounter}`,
  };
}

/** Leaves behind exactly the durable state a process crash
 *  between the create and publish stages leaves: the claim,
 *  the resolved user id, and the journaled container. */
function crashedAttempt(input: {
  args: Record<string, unknown>;
  clientIntentId: string;
  containerCreatedAt: number;
}) {
  const key = socialPublishIdempotencyKey({
    tenantId: identity.tenantId,
    userId: identity.userId,
    platform: "instagram",
    accountId: ACCOUNT,
    publishOperation: PUBLISH_OP,
    args: input.args,
    clientIntentId: input.clientIntentId,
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
    containerCreatedAt: input.containerCreatedAt,
  });
  return key;
}

describe("staged Instagram publish (catalog-shaped fake provider)", () => {
  it("runs resolve → create → publish → verify with the catalog argument shapes", async () => {
    admitInstagram();
    allowPublishing();
    const { client, stages, seen } = catalogFake();
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("verified");
    expect(isPublishSuccess(outcome)).toBe(true);
    if (outcome.status !== "verified") throw new Error("expected verified");
    expect(outcome.url).toBe(PERMALINK);
    expect(stages).toEqual(["resolve", "create", "publish", "verify"]);
    // Resolution ran the catalog's resolution operation.
    expect(seen.resolveOperation).toBe("INSTAGRAM_GET_USER_INFO");
    // Create received the RESOLVED numeric IG id — never the
    // connected-account id — alongside the content arguments.
    expect(seen.createArgs?.ig_user_id).toBe(IG_USER_ID);
    expect(seen.createArgs?.ig_user_id).not.toBe(ACCOUNT);
    expect(seen.createArgs?.image_url).toBe("https://example.com/photo.jpg");
    expect(seen.createArgs?.caption).toBe("Launch day");
    // Publish addressed the SAME resolved id and the
    // container the create stage produced.
    expect(seen.publishArgs?.ig_user_id).toBe(IG_USER_ID);
    expect(seen.publishArgs?.creation_id).toBe("container_789");
    // Verification read back the published media id under
    // the catalog's argument name, not { id }.
    expect(seen.verifyIdArgument).toBe("ig_media_id");
    expect(seen.verifyObjectId).toBe(MEDIA_ID);
    // The journal carries the whole staged operation.
    const record = outcome.record;
    expect(record.createOperation).toBe(CREATE_OP);
    expect(record.containerId).toBe("container_789");
    expect(record.providerUserId).toBe(IG_USER_ID);
    expect(record.providerObjectId).toBe(MEDIA_ID);
  });

  it("a caller-supplied ig_user_id can never override the resolved identity", async () => {
    admitInstagram();
    allowPublishing();
    const { client, seen } = catalogFake();
    const outcome = await executeSocialPublish(
      publishInput(client, {
        image_url: "https://example.com/photo.jpg",
        ig_user_id: "99999999999999999",
      }),
    );
    expect(outcome.status).toBe("verified");
    expect(seen.createArgs?.ig_user_id).toBe(IG_USER_ID);
    expect(seen.publishArgs?.ig_user_id).toBe(IG_USER_ID);
  });

  it("passes an extended processing wait for video containers, none for images", async () => {
    admitInstagram();
    allowPublishing();
    const video = catalogFake();
    const videoOutcome = await executeSocialPublish(
      publishInput(video.client, { video_url: "https://example.com/clip.mp4" }),
    );
    expect(videoOutcome.status).toBe("verified");
    expect(video.seen.publishArgs?.max_wait_seconds).toBe(120);
    const image = catalogFake();
    const imageOutcome = await executeSocialPublish(publishInput(image.client));
    expect(imageOutcome.status).toBe("verified");
    expect(image.seen.publishArgs?.max_wait_seconds).toBeUndefined();
  });

  it("one claim spans the whole three-stage operation: a repeat executes nothing again", async () => {
    admitInstagram();
    allowPublishing();
    const { client, stages } = catalogFake();
    const input = publishInput(client);
    const first = await executeSocialPublish(input);
    expect(first.status).toBe("verified");
    const second = await executeSocialPublish(input);
    expect(second.status).toBe("already_recorded");
    expect(stages).toEqual(["resolve", "create", "publish", "verify"]);
  });

  it("resolution failure is a pre-execution refusal: no create call, nothing posted", async () => {
    admitInstagram();
    allowPublishing();
    const { client, stages } = catalogFake({ resolve: "throws" });
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("failed");
    expect(isPublishSuccess(outcome)).toBe(false);
    if (outcome.status !== "failed") throw new Error("expected failed");
    expect(outcome.reason).toContain("could not be resolved");
    expect(stages).toEqual(["resolve"]);
  });

  it("a resolution that returns no user id refuses before any create call", async () => {
    admitInstagram();
    allowPublishing();
    const { client, stages } = catalogFake({ resolve: "empty" });
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("failed");
    expect(stages).toEqual(["resolve"]);
  });
});

describe("two-step execution journal: crash, expiry, double-publish", () => {
  it("a crash between create and publish resumes at publish with the SAME container, exactly once", async () => {
    admitInstagram();
    allowPublishing();
    const args = { image_url: "https://example.com/photo.jpg", caption: "Launch day" };
    const clientIntentId = "socint_crashed_1";
    const key = crashedAttempt({ args, clientIntentId, containerCreatedAt: Date.now() });
    const { client, stages, seen } = catalogFake({ containerId: "container_original" });
    const outcome = await executeSocialPublish({
      client,
      identity,
      platform: "instagram",
      accountId: ACCOUNT,
      args,
      clientIntentId,
    });
    expect(outcome.status).toBe("verified");
    // No second resolution, NO second container: the resume
    // went straight to publishing the journaled container.
    expect(stages).toEqual(["publish", "verify"]);
    expect(seen.publishArgs?.creation_id).toBe("container_original");
    expect(seen.publishArgs?.ig_user_id).toBe(IG_USER_ID);
    const record = getSocialPublication(identity, key);
    expect(record?.status).toBe("verified");
    expect(record?.containerId).toBe("container_original");
    // And the completed attempt never executes again.
    const repeat = await executeSocialPublish({
      client,
      identity,
      platform: "instagram",
      accountId: ACCOUNT,
      args,
      clientIntentId,
    });
    expect(repeat.status).toBe("already_recorded");
    expect(stages).toEqual(["publish", "verify"]);
  });

  it("an expired container on resumption is an honest failure — never retried into a duplicate", async () => {
    admitInstagram();
    allowPublishing();
    const args = { image_url: "https://example.com/photo.jpg", caption: "Launch day" };
    const clientIntentId = "socint_expired_1";
    const key = crashedAttempt({
      args,
      clientIntentId,
      containerCreatedAt: Date.now() - SOCIAL_CONTAINER_TTL_MS - 60_000,
    });
    const { client, stages } = catalogFake({ containerId: "container_original" });
    const input = {
      client,
      identity,
      platform: "instagram" as const,
      accountId: ACCOUNT,
      args,
      clientIntentId,
    };
    const outcome = await executeSocialPublish(input);
    expect(outcome.status).toBe("failed");
    if (outcome.status !== "failed") throw new Error("expected failed");
    expect(outcome.reason).toContain("expired");
    // Nothing was published and no replacement container was
    // created: the provider was never called at all.
    expect(stages).toEqual([]);
    expect(getSocialPublication(identity, key)?.status).toBe("failed");
    // The recorded failure is terminal for this attempt.
    const repeat = await executeSocialPublish(input);
    expect(repeat.status).toBe("already_recorded");
    expect(stages).toEqual([]);
  });

  it("the provider's 409 double-publish protection routes to verification, never to a retry", async () => {
    admitInstagram();
    allowPublishing();
    const { client, stages, seen } = catalogFake({ publish: "already" });
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("verified");
    if (outcome.status !== "verified") throw new Error("expected verified");
    expect(outcome.url).toBe(PERMALINK);
    // Publish was attempted exactly once; the 409 became the
    // verification input (the media id it carried).
    expect(stages).toEqual(["resolve", "create", "publish", "verify"]);
    expect(seen.verifyObjectId).toBe(MEDIA_ID);
    expect(seen.verifyIdArgument).toBe("ig_media_id");
  });

  it("a 409 carrying no media id is honestly unverified — not a success, not a failure, not retried", async () => {
    admitInstagram();
    allowPublishing();
    const { client, stages } = catalogFake({ publish: "already-no-id" });
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("published_unverified");
    expect(isPublishSuccess(outcome)).toBe(false);
    if (outcome.status !== "published_unverified") throw new Error("expected published_unverified");
    expect(outcome.providerObjectId).toBeNull();
    expect(outcome.record.status).toBe("published_unverified");
    // No verification is possible without the media id, and
    // the publish was not retried.
    expect(stages).toEqual(["resolve", "create", "publish"]);
  });
});

describe("admission parser: the three-operation schema", () => {
  it("refuses the old two-slot shape for instagram with a warning; other platforms are unaffected", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv(
      "ORBA_COMPOSIO_APPROVED_PUBLISHES",
      JSON.stringify({
        instagram: { publishOperation: PUBLISH_OP, verifyOperation: VERIFY_OP },
        tiktok: { publishOperation: "TIKTOK_CREATE_VIDEO", verifyOperation: "TIKTOK_GET_VIDEO" },
      }),
    );
    // Instagram's admission is refused: the built-in
    // non-admitted entry stays in effect.
    expect(publishEntryFor("instagram")?.admission).toBe("to-verify");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("instagram"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("createOperation"));
    // The two-slot shape remains a valid admission for a
    // platform whose flow is single-step.
    expect(publishEntryFor("tiktok")?.admission).toBe("admitted");
    // And nothing executes for instagram under the refused
    // shape.
    allowPublishing();
    const { client, stages } = catalogFake();
    const outcome = await executeSocialPublish(publishInput(client));
    expect(outcome.status).toBe("admission_pending");
    expect(stages).toEqual([]);
  });

  it("the admitted entry inherits the verified execution shape from the built-in entry", () => {
    admitInstagram();
    const entry = publishEntryFor("instagram");
    expect(entry?.admission).toBe("admitted");
    expect(entry?.createOperation).toBe(CREATE_OP);
    // The pack's admission value names only the three
    // operations; the argument shapes it does not name are
    // inherited, not lost.
    expect(entry?.verifyIdArgument).toBe("ig_media_id");
    expect(entry?.resolveUserOperation).toBe("INSTAGRAM_GET_USER_INFO");
    expect(entry?.providerUserIdArgument).toBe("ig_user_id");
    expect(entry?.containerIdArgument).toBe("creation_id");
  });

  it("registers the create operation as a publish operation for the read-path cross-check", () => {
    const registered = publishRegisteredOperations();
    expect(registered.publish.has(CREATE_OP)).toBe(true);
    expect(registered.publish.has(PUBLISH_OP)).toBe(true);
    expect(registered.verify.has(VERIFY_OP)).toBe(true);
    expect(registered.publish.has(VERIFY_OP)).toBe(false);
    // CONN-RW-CLASS: an operator configuring the create
    // operation as a READ is refused by the cross-check —
    // creating a container is a provider write.
    vi.stubEnv("ORBA_COMPOSIO_APPROVED_READS", JSON.stringify({ instagram: CREATE_OP }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const reads = approvedReadOperations();
    expect(Object.values(reads)).not.toContain(CREATE_OP);
    expect(reads).not.toHaveProperty("instagram");
    expect(warn).toHaveBeenCalled();
  });
});

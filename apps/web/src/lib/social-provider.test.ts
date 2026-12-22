import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composioClient } from "@/lib/composio-platform";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { socialProviderClient } from "./social-provider";
import { executeSocialPublish, isPublishSuccess } from "./social-publish";
import { publishEntryFor } from "./social-publish-policy";
import { setSocialPublishPolicy } from "./social-publish-store";

vi.mock("@/lib/composio-platform", () => ({ composioClient: vi.fn() }));

/**
 * Blueprint §1, Facebook §6 item 1 (SOCIAL-ADMISSION-
 * FACEBOOK.md): the verified-URL extraction fix.
 *
 * The publish-path suites inject fake SocialProviderClients,
 * so they never exercise the production adapter in
 * social-provider.ts. This suite does the opposite: it
 * drives the REAL adapter (socialProviderClient) through
 * executeSocialPublish, with only the Composio transport
 * faked — catalog-shaped, per operation. No live provider
 * calls; the mocked composioClient is the only transport.
 *
 * The gap being closed: FACEBOOK_GET_POST carries the
 * post's genuine link as `permalink_url` (the Graph API
 * spelling, in the operation's default field set), which
 * the adapter's generic field list (permalink, url, link)
 * never read — so no Facebook publication could ever reach
 * verified. The registry entry now names the platform's
 * field (verifyUrlField, the response-side twin of
 * verifyIdArgument), the publish path threads it through,
 * and the adapter treats it as authoritative for that
 * platform. Instagram names no field: its extraction is the
 * generic list, unchanged.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };

const FB_ACCOUNT = "ca_fb_1";
const FB_PAGE_ID = "123456789012345";
const FB_POST_ID = `${FB_PAGE_ID}_987654321`;
const FB_URL = `https://www.facebook.com/${FB_PAGE_ID}/posts/987654321`;
const FB_PUBLISH_OP = "FACEBOOK_CREATE_POST";
const FB_VERIFY_OP = "FACEBOOK_GET_POST";

const IG_ACCOUNT = "ca_ig_1";
const IG_USER_ID = "17841405309211844";
const IG_MEDIA_ID = "ig_media_456";
const IG_PERMALINK = "https://www.instagram.com/p/xyz789/";
const IG_CREATE_OP = "INSTAGRAM_POST_IG_USER_MEDIA";
const IG_PUBLISH_OP = "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH";
const IG_VERIFY_OP = "INSTAGRAM_GET_IG_MEDIA";

let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-social-provider-"));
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
  vi.clearAllMocks();
});

type ExecuteResult = { successful: boolean; data?: unknown };
type ExecuteHandler = (args: Record<string, unknown>) => ExecuteResult;

/** A catalog-shaped fake of the Composio client: retrieve
 *  answers the spec validation the adapter performs (exact
 *  slug, not deprecated, toolkit matching the slug prefix),
 *  execute dispatches to the per-operation handler and
 *  records the arguments it was called with. */
function composioFake(handlers: Record<string, ExecuteHandler>) {
  const calls: { operation: string; args: Record<string, unknown> }[] = [];
  const fake = {
    tools: {
      async retrieve(slug: string) {
        return {
          slug,
          is_deprecated: false,
          toolkit: { slug: slug.split("_")[0]?.toLowerCase() ?? "" },
          version: "test-version",
        };
      },
      async execute(operation: string, input: { arguments: Record<string, unknown> }) {
        calls.push({ operation, args: input.arguments });
        const handler = handlers[operation];
        if (!handler) throw new Error(`unexpected operation ${operation}`);
        return handler(input.arguments);
      },
    },
  };
  vi.mocked(composioClient).mockReturnValue(fake as unknown as ReturnType<typeof composioClient>);
  return { calls };
}

/** The admission value SOCIAL-ADMISSION-FACEBOOK.md §4
 *  proposes, stubbed per-test only — the built-in entry
 *  stays to-verify; nothing here admits anything for real. */
function admitFacebook() {
  vi.stubEnv(
    "ORBA_COMPOSIO_APPROVED_PUBLISHES",
    JSON.stringify({
      facebook: {
        publishOperation: FB_PUBLISH_OP,
        verifyOperation: FB_VERIFY_OP,
        verifyIdArgument: "post_id",
      },
    }),
  );
}

function admitInstagram() {
  vi.stubEnv(
    "ORBA_COMPOSIO_APPROVED_PUBLISHES",
    JSON.stringify({
      instagram: {
        createOperation: IG_CREATE_OP,
        publishOperation: IG_PUBLISH_OP,
        verifyOperation: IG_VERIFY_OP,
      },
    }),
  );
}

function allowPublishing(platform: "facebook" | "instagram", accountId: string) {
  setSocialPublishPolicy({
    identity,
    platform,
    accountId,
    operationClass: "publish",
    mode: "allow",
  });
}

let intentCounter = 0;
function publishInput(
  platform: "facebook" | "instagram",
  accountId: string,
  args: Record<string, unknown>,
) {
  intentCounter += 1;
  const client = socialProviderClient(identity);
  if (!client) throw new Error("expected the production adapter to resolve");
  return {
    client,
    identity,
    platform,
    accountId,
    args,
    clientIntentId: `socint_provider_${intentCounter}`,
  };
}

describe("registry: the platform's verify URL field", () => {
  it("names permalink_url on the Facebook entry and leaves Instagram's unset", () => {
    expect(publishEntryFor("facebook")?.verifyUrlField).toBe("permalink_url");
    expect(publishEntryFor("instagram")?.verifyUrlField).toBeUndefined();
  });

  it("is inherited by an operator admission that omits it, like verifyIdArgument", () => {
    admitFacebook();
    const entry = publishEntryFor("facebook");
    expect(entry?.admission).toBe("admitted");
    expect(entry?.verifyUrlField).toBe("permalink_url");
  });
});

describe("Facebook verification through the production adapter (§6 item 1)", () => {
  it("reaches verified with the permalink_url from the GET_POST read-back", async () => {
    admitFacebook();
    allowPublishing("facebook", FB_ACCOUNT);
    const { calls } = composioFake({
      [FB_PUBLISH_OP]: () => ({ successful: true, data: { id: FB_POST_ID } }),
      // The catalog's default field set for FACEBOOK_GET_POST
      // (§1.3): id, message, created_time, permalink_url, …
      [FB_VERIFY_OP]: () => ({
        successful: true,
        data: { id: FB_POST_ID, message: "Launch day", permalink_url: FB_URL },
      }),
    });
    const outcome = await executeSocialPublish(
      publishInput("facebook", FB_ACCOUNT, { page_id: FB_PAGE_ID, message: "Launch day" }),
    );
    expect(outcome.status).toBe("verified");
    expect(isPublishSuccess(outcome)).toBe(true);
    if (outcome.status !== "verified") throw new Error("expected verified");
    expect(outcome.url).toBe(FB_URL);
    expect(outcome.record.verifiedUrl).toBe(FB_URL);
    // The read-back addressed the post under the catalog's
    // argument name, with the composite id the publish
    // returned.
    const verifyCall = calls.find((call) => call.operation === FB_VERIFY_OP);
    expect(verifyCall?.args).toEqual({ post_id: FB_POST_ID });
  });

  it("reads permalink_url when the post object sits one level down in the envelope", async () => {
    admitFacebook();
    allowPublishing("facebook", FB_ACCOUNT);
    composioFake({
      [FB_PUBLISH_OP]: () => ({ successful: true, data: { id: FB_POST_ID } }),
      // The read-back's exact nesting under the execution
      // envelope is a test-account confirmation item (§7);
      // the extraction tolerates the wrap the same way the
      // object-id extraction does.
      [FB_VERIFY_OP]: () => ({
        successful: true,
        data: { data: { id: FB_POST_ID, permalink_url: FB_URL } },
      }),
    });
    const outcome = await executeSocialPublish(
      publishInput("facebook", FB_ACCOUNT, { page_id: FB_PAGE_ID, message: "Launch day" }),
    );
    expect(outcome.status).toBe("verified");
    if (outcome.status !== "verified") throw new Error("expected verified");
    expect(outcome.url).toBe(FB_URL);
  });

  it("stays honestly unverified when the read-back carries no permalink_url — a shared link is not the post's link", async () => {
    admitFacebook();
    allowPublishing("facebook", FB_ACCOUNT);
    composioFake({
      [FB_PUBLISH_OP]: () => ({ successful: true, data: { id: FB_POST_ID } }),
      // No permalink_url. The `link` field names the URL
      // this post SHARES — accepting it would report the
      // shared URL as the publication's verified link.
      [FB_VERIFY_OP]: () => ({
        successful: true,
        data: { id: FB_POST_ID, message: "Launch day", link: "https://example.com/launch" },
      }),
    });
    const outcome = await executeSocialPublish(
      publishInput("facebook", FB_ACCOUNT, {
        page_id: FB_PAGE_ID,
        message: "Launch day",
        link: "https://example.com/launch",
      }),
    );
    expect(outcome.status).toBe("published_unverified");
    expect(isPublishSuccess(outcome)).toBe(false);
    if (outcome.status !== "published_unverified") throw new Error("expected unverified");
    expect(outcome.record.status).toBe("published_unverified");
    expect(outcome.record.verifiedUrl).toBeNull();
  });
});

describe("Instagram verification through the production adapter (unchanged)", () => {
  it("reaches verified with the permalink from the GET_IG_MEDIA read-back, exactly as before", async () => {
    admitInstagram();
    allowPublishing("instagram", IG_ACCOUNT);
    const { calls } = composioFake({
      INSTAGRAM_GET_USER_INFO: () => ({
        successful: true,
        data: { id: IG_USER_ID, username: "orba.test" },
      }),
      INSTAGRAM_GET_IG_USER_CONTENT_PUBLISHING_LIMIT: () => ({
        successful: true,
        data: { data: [{ quota_usage: 1, config: { quota_total: 100 } }] },
      }),
      [IG_CREATE_OP]: () => ({ successful: true, data: { id: "container_789" } }),
      [IG_PUBLISH_OP]: () => ({ successful: true, data: { id: IG_MEDIA_ID } }),
      [IG_VERIFY_OP]: () => ({
        successful: true,
        data: { id: IG_MEDIA_ID, permalink: IG_PERMALINK },
      }),
    });
    const outcome = await executeSocialPublish(
      publishInput("instagram", IG_ACCOUNT, {
        image_url: "https://example.com/photo.jpg",
        caption: "Launch day",
      }),
    );
    expect(outcome.status).toBe("verified");
    if (outcome.status !== "verified") throw new Error("expected verified");
    expect(outcome.url).toBe(IG_PERMALINK);
    const verifyCall = calls.find((call) => call.operation === IG_VERIFY_OP);
    expect(verifyCall?.args).toEqual({ ig_media_id: IG_MEDIA_ID });
  });

  it("the generic extraction did not gain permalink_url: an Instagram read-back carrying only that field still does not verify", async () => {
    composioFake({
      [IG_VERIFY_OP]: () => ({
        successful: true,
        data: { id: IG_MEDIA_ID, permalink_url: "https://example.com/not-an-ig-field" },
      }),
    });
    const client = socialProviderClient(identity);
    if (!client) throw new Error("expected the production adapter to resolve");
    // No urlField is passed for Instagram — the publish path
    // passes the entry's verifyUrlField, which Instagram
    // does not set — so this is the pre-fix code path,
    // byte for byte.
    const readBack = await client.verifyPublication({
      operation: IG_VERIFY_OP,
      accountId: IG_ACCOUNT,
      providerObjectId: IG_MEDIA_ID,
      idArgument: "ig_media_id",
    });
    expect(readBack).toBeNull();
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallerIdentity } from "@orbaagent/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { approvedReadOperations } from "./managed-apps";
import { listSocialIntents } from "./social-intents";
import {
  type SocialProviderClient,
  executeSocialPublish,
  isPublishSuccess,
  socialPublishIdempotencyKey,
} from "./social-publish";
import { validateSocialPublishArgs } from "./social-publish-contract";
import {
  isPublishRegisteredOperation,
  publishEntryFor,
  publishRegisteredOperations,
} from "./social-publish-policy";
import { getSocialPublication, setSocialPublishPolicy } from "./social-publish-store";
import { socialPublishTool } from "./social-publish-tool";
import type { SocialAccountLister } from "./social-return";

/**
 * Blueprint §1, Facebook (§2): the registry extension built
 * on the Facebook admission evidence pack
 * (SOCIAL-ADMISSION-FACEBOOK.md, live Composio catalog,
 * 2026-12-12).
 *
 * Facebook's verified publish flow is SINGLE-STEP — the
 * catalog has no container/staging model for it:
 * FACEBOOK_CREATE_POST publishes the feed post directly and
 * returns the post id, and FACEBOOK_GET_POST reads it back
 * by its composite "{page_id}_{post_id}" id (taken under
 * `post_id`). The entry is registered with admission
 * "to-verify": the test-account proof is outstanding, so
 * every publish attempt must refuse with admission_pending
 * and execute NOTHING — no provider call, no claim, no
 * journal entry.
 *
 * The argument contract is the CREATE_POST catalog schema
 * as data: at least one of message/link non-empty (the two
 * may combine — a link post with a message is one post), a
 * link must be an http(s) URL, the message must be a
 * string, and NO length cap, because the Facebook catalog
 * states none (Instagram's 2,200 is Instagram's figure).
 *
 * Everything runs against fakes. No live provider calls.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };
const callerIdentity = {
  authenticated: true,
  tenantId: "tenant-a",
  userId: "user-a",
} as CallerIdentity;
const ACCOUNT = "ca_fb_1";
const PAGE_ID = "123456789012345";
const PUBLISH_OP = "FACEBOOK_CREATE_POST";
const VERIFY_OP = "FACEBOOK_GET_POST";
const conversationId = "session_1700000012000";

let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-social-facebook-"));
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

/** A provider fake that counts EVERY method the publish
 *  path could call, staged or single-step, so a refusal test
 *  proves nothing executed — not merely that the publish
 *  call was skipped. */
function countingClient() {
  const calls = { execute: 0, verify: 0, resolve: 0, create: 0, quota: 0 };
  const client: SocialProviderClient = {
    async executePublish() {
      calls.execute += 1;
      return { providerObjectId: `${PAGE_ID}_987654321` };
    },
    async verifyPublication() {
      calls.verify += 1;
      return { url: "https://www.facebook.com/123456789012345/posts/987654321" };
    },
    async resolveProviderUserId() {
      calls.resolve += 1;
      return { providerUserId: "should-never-be-used" };
    },
    async createPublishContainer() {
      calls.create += 1;
      return { containerId: "should-never-exist" };
    },
    async readPublishQuota() {
      calls.quota += 1;
      return { usage: 0, total: 100 };
    },
  };
  return { client, calls };
}

const NO_CALLS = { execute: 0, verify: 0, resolve: 0, create: 0, quota: 0 };

let intentCounter = 0;
function publishInput(client: SocialProviderClient) {
  intentCounter += 1;
  return {
    client,
    identity,
    platform: "facebook" as const,
    accountId: ACCOUNT,
    args: { page_id: PAGE_ID, message: "Launch day" },
    clientIntentId: `socint_fb_${intentCounter}`,
  };
}

describe("Facebook registry entry (single-step, separately classified tier)", () => {
  it("registers the live-catalog-verified single-step operation set with admission to-verify", () => {
    const entry = publishEntryFor("facebook");
    expect(entry?.platform).toBe("facebook");
    expect(entry?.operationClass).toBe("publish");
    expect(entry?.admission).toBe("to-verify");
    expect(entry?.publishOperation).toBe(PUBLISH_OP);
    expect(entry?.verifyOperation).toBe(VERIFY_OP);
    expect(entry?.verifyIdArgument).toBe("post_id");
    // Single-step: no staged-flow fields at all. The
    // catalog's container model is Instagram's, not
    // Facebook's, and there is no Facebook quota operation.
    expect(entry?.createOperation).toBeUndefined();
    expect(entry?.resolveUserOperation).toBeUndefined();
    expect(entry?.providerUserIdArgument).toBeUndefined();
    expect(entry?.containerIdArgument).toBeUndefined();
    expect(entry?.quotaOperation).toBeUndefined();
    // The contract carries the CREATE_POST content model.
    expect(entry?.argumentContract?.mediaSourceArguments).toEqual([]);
    expect(entry?.argumentContract?.contentArguments).toEqual(["message", "link"]);
    expect(entry?.argumentContract?.urlArguments).toEqual(["link"]);
  });

  it("registers FACEBOOK_CREATE_POST as a publish operation and FACEBOOK_GET_POST as its verify read", () => {
    const registered = publishRegisteredOperations();
    expect(registered.publish.has(PUBLISH_OP)).toBe(true);
    expect(registered.verify.has(VERIFY_OP)).toBe(true);
    expect(isPublishRegisteredOperation(PUBLISH_OP)).toBe(true);
    expect(isPublishRegisteredOperation(VERIFY_OP)).toBe(false);
  });

  it("admits through the operator mechanism with the single-step shape, inheriting the built-in contract", () => {
    // The exact value SOCIAL-ADMISSION-FACEBOOK.md §4
    // proposes. Facebook is not a staged platform, so the
    // two-operation shape is its correct admission schema —
    // no createOperation is required (contrast Instagram,
    // where the same shape is refused).
    vi.stubEnv(
      "ORBA_COMPOSIO_APPROVED_PUBLISHES",
      JSON.stringify({
        facebook: { publishOperation: PUBLISH_OP, verifyOperation: VERIFY_OP },
      }),
    );
    const entry = publishEntryFor("facebook");
    expect(entry?.admission).toBe("admitted");
    expect(entry?.createOperation).toBeUndefined();
    // The execution-shape field and the argument contract
    // are inherited from the built-in entry: an admission
    // value cannot drop or widen them.
    expect(entry?.verifyIdArgument).toBe("post_id");
    expect(entry?.argumentContract?.contentArguments).toEqual(["message", "link"]);
  });
});

describe("Facebook admission refusal — the publish path executes nothing", () => {
  it("refuses with admission_pending and makes no provider call, even with a scoped allow in place", async () => {
    // Admission is checked before authorization, so even a
    // fully authorized account cannot publish while the
    // entry is to-verify.
    setSocialPublishPolicy({
      identity,
      platform: "facebook",
      accountId: ACCOUNT,
      operationClass: "publish",
      mode: "allow",
    });
    const { client, calls } = countingClient();
    const input = publishInput(client);
    const outcome = await executeSocialPublish(input);
    expect(outcome.status).toBe("admission_pending");
    expect(isPublishSuccess(outcome)).toBe(false);
    expect(calls).toEqual(NO_CALLS);
    // The refusal precedes the idempotency claim too: no
    // publication record exists for this attempt.
    const key = socialPublishIdempotencyKey({
      tenantId: identity.tenantId,
      userId: identity.userId,
      platform: "facebook",
      accountId: ACCOUNT,
      publishOperation: PUBLISH_OP,
      args: input.args,
      clientIntentId: input.clientIntentId,
    });
    expect(getSocialPublication(identity, key)).toBeNull();
  });
});

describe("CONN-RW-CLASS cross-check: the read path refuses the Facebook publish operation", () => {
  it("drops FACEBOOK_CREATE_POST from the approved reads even when an operator configures it as a read", () => {
    vi.stubEnv(
      "ORBA_COMPOSIO_APPROVED_READS",
      JSON.stringify({ facebook: "FACEBOOK_CREATE_POST" }),
    );
    const reads = approvedReadOperations();
    expect(Object.values(reads)).not.toContain("FACEBOOK_CREATE_POST");
    expect(reads).not.toHaveProperty("facebook");
    // Genuine reads are unaffected by the cross-check.
    expect(reads.gmail).toBe("GMAIL_FETCH_EMAILS");
  });
});

describe("Facebook argument contract — the CREATE_POST catalog schema as data", () => {
  const contract = publishEntryFor("facebook")?.argumentContract;

  it("requires at least one non-empty content argument", () => {
    expect(validateSocialPublishArgs(contract!, {})).toEqual([
      { field: "content", constraint: expect.stringContaining("at least one content argument") },
    ]);
    // An empty string is not content (the catalog: omitting
    // both, or emptying both, is a validation error).
    expect(validateSocialPublishArgs(contract!, { message: "" })).toEqual([
      { field: "content", constraint: expect.stringContaining("at least one content argument") },
    ]);
    expect(validateSocialPublishArgs(contract!, { message: "", link: "" })).toEqual([
      { field: "content", constraint: expect.stringContaining("at least one content argument") },
    ]);
  });

  it("accepts a message alone, a link alone, and the two combined", () => {
    expect(validateSocialPublishArgs(contract!, { message: "Launch day" })).toEqual([]);
    expect(validateSocialPublishArgs(contract!, { link: "https://example.com/launch" })).toEqual(
      [],
    );
    // Combined is one post, not an ambiguity — the
    // deliberate difference from the media exactly-one rule.
    expect(
      validateSocialPublishArgs(contract!, {
        message: "Launch day",
        link: "https://example.com/launch",
      }),
    ).toEqual([]);
  });

  it("requires a link to be a publicly fetchable http(s) URL", () => {
    expect(validateSocialPublishArgs(contract!, { link: "not a url" })).toEqual([
      { field: "link", constraint: expect.stringContaining("http(s) URL") },
    ]);
    expect(validateSocialPublishArgs(contract!, { link: "ftp://example.com/x" })).toEqual([
      { field: "link", constraint: expect.stringContaining("http(s) URL") },
    ]);
    expect(validateSocialPublishArgs(contract!, { link: 42 })).toEqual([
      { field: "link", constraint: expect.stringContaining("must be a URL string") },
    ]);
  });

  it("requires the message to be a string, and imposes no length cap the catalog does not state", () => {
    expect(validateSocialPublishArgs(contract!, { message: 42 })).toEqual([
      { field: "message", constraint: "must be a string" },
    ]);
    // The Facebook catalog states no message length limit;
    // a long message passes the contract. (Instagram's
    // 2,200-character cap is Instagram's catalog figure and
    // must not leak into this platform's contract.)
    expect(validateSocialPublishArgs(contract!, { message: "x".repeat(5000) })).toEqual([]);
  });
});

describe("Facebook — the publish tool refuses before any provider call", () => {
  function toolWithFakes(listerAccounts: Array<{ id: string; label: null }>) {
    const { client, calls } = countingClient();
    let listerCalls = 0;
    const lister: SocialAccountLister = {
      async listAccounts() {
        listerCalls += 1;
        return listerAccounts;
      },
    };
    const tool = socialPublishTool(callerIdentity, { client, lister });
    return { tool, calls, listerCalls: () => listerCalls };
  }

  const context = {
    workspaceDir: "/tmp",
    tenantId: "tenant-a",
    userId: "user-a",
    agentRunId: "run-fb",
    conversationId,
  };
  let callCounter = 0;
  function toolCall(
    tool: NonNullable<ReturnType<typeof socialPublishTool>>,
    args: Record<string, unknown>,
  ) {
    callCounter += 1;
    return tool.execute({ _toolCallId: `fb-call-${callCounter}`, ...args }, { ...context });
  }

  it("describe reports the registered operations and the to-verify admission", async () => {
    const { tool } = toolWithFakes([]);
    const result = await toolCall(tool!, { platform: "facebook", action: "describe" });
    expect(result.success).toBe(true);
    const payload = JSON.parse(result.output) as Record<string, unknown>;
    expect(payload.publishOperation).toBe(PUBLISH_OP);
    expect(payload.verifyOperation).toBe(VERIFY_OP);
    expect(payload.createOperation).toBeUndefined();
    expect(payload.admission).toBe("to-verify");
  });

  it("a valid publish attempt is refused as admission_pending with zero provider calls", async () => {
    const { tool, calls } = toolWithFakes([{ id: ACCOUNT, label: null }]);
    const result = await toolCall(tool!, {
      platform: "facebook",
      action: "publish",
      parameters: { page_id: PAGE_ID, message: "Launch day" },
    });
    expect(result.success).toBe(false);
    const payload = JSON.parse(result.output) as { status: string };
    expect(payload.status).toBe("admission_pending");
    expect(calls).toEqual(NO_CALLS);
  });

  it("a contract violation is a precise refusal: no provider call, no account listing, no intent", async () => {
    const { tool, calls, listerCalls } = toolWithFakes([{ id: ACCOUNT, label: null }]);
    const result = await toolCall(tool!, {
      platform: "facebook",
      action: "publish",
      parameters: { page_id: PAGE_ID },
    });
    expect(result.success).toBe(false);
    const payload = JSON.parse(result.output) as {
      status: string;
      violations: Array<{ field: string; constraint: string }>;
    };
    expect(payload.status).toBe("invalid_arguments");
    expect(payload.violations).toEqual([
      { field: "content", constraint: expect.stringContaining("at least one content argument") },
    ]);
    expect(calls).toEqual(NO_CALLS);
    expect(listerCalls()).toBe(0);
    expect(listSocialIntents(callerIdentity, { conversationId })).toHaveLength(0);
  });

  it("a caller-named unregistered operation is refused by name before anything else", async () => {
    const { tool, calls, listerCalls } = toolWithFakes([{ id: ACCOUNT, label: null }]);
    const result = await toolCall(tool!, {
      platform: "facebook",
      action: "publish",
      // A real catalog publish operation — but not the one
      // the registry carries for Facebook. The registry,
      // not the catalog, governs what this tool executes.
      operation: "FACEBOOK_CREATE_PHOTO_POST",
      parameters: { page_id: PAGE_ID, message: "Launch day" },
    });
    expect(result.success).toBe(false);
    expect(result.output).toContain("FACEBOOK_CREATE_PHOTO_POST");
    expect(result.output).toContain("is not the registered publish operation");
    expect(calls).toEqual(NO_CALLS);
    expect(listerCalls()).toBe(0);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type SocialIntentRecord,
  claimSocialIntentDispatch,
  consumeSocialIntent,
  createSocialIntent,
  getSocialIntent,
} from "./social-intents";
import type { SocialProviderClient } from "./social-publish";
import {
  getSocialPublishArgs,
  revokeSocialPublishPolicy,
  setSocialPublishPolicy,
  storeSocialPublishArgs,
} from "./social-publish-store";
import {
  type SocialResumptionDeps,
  defaultSocialResumptionDeps,
  dispatchSocialIntent,
  sweepSocialIntents,
  sweepSocialIntentsOnStartup,
} from "./social-resumption";
import { type SocialAccountLister, handleSocialReturn } from "./social-return";

/**
 * Blueprint §1 slice 3: the social resumption dispatcher
 * (SOCIAL-DESIGN §2.4, modeled on permission-resumption).
 *
 * Exactly-once is the property under test: a consumed intent
 * is re-dispatched at most once — across duplicate OAuth
 * callbacks, duplicate dispatch calls and racing sweeps —
 * and every dispatch outcome (dispatched, failed, unknown)
 * is journaled on the intent and as a conversation note.
 * The provider is an injected fake; the stores and the
 * publish path are the real ones.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };
const ACCOUNT = "ca_ig_1";
const conversationId = "session_1700000000000";

let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-social-resumption-"));
  previousDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
});

afterAll(() => {
  if (previousDb === undefined) Reflect.deleteProperty(process.env, "ORBA_PROJECT_WORKER_STATE_DB");
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousDb;
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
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
});

afterEach(() => {
  vi.unstubAllEnvs();
});

interface FakeCalls {
  execute: number;
  verify: number;
  lastAccountId: string | null;
}

function fakeClient(): { client: SocialProviderClient; calls: FakeCalls } {
  const calls: FakeCalls = { execute: 0, verify: 0, lastAccountId: null };
  const client: SocialProviderClient = {
    // Instagram is staged: resolution and container creation
    // precede the publish stage counted as `execute`.
    async resolveProviderUserId() {
      return { providerUserId: "17841405309211844" };
    },
    async createPublishContainer() {
      return { containerId: "container_123" };
    },
    async executePublish({ accountId }) {
      calls.execute += 1;
      calls.lastAccountId = accountId;
      return { providerObjectId: "ig_post_123" };
    },
    async verifyPublication() {
      calls.verify += 1;
      return { url: "https://www.instagram.com/p/abc123/" };
    },
  };
  return { client, calls };
}

function makeDeps(client: SocialProviderClient) {
  const notes: Array<{ intentId: string; text: string }> = [];
  const deps = defaultSocialResumptionDeps({
    providerClient: () => client,
    postNote: (record, text) => {
      notes.push({ intentId: record.id, text });
    },
  });
  return { deps, notes };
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

/** Creates an intent whose taskRef points at really stored
 *  publish args, then consumes it with ACCOUNT — the state
 *  the return route leaves behind. */
function makeConsumedIntent(args: Record<string, unknown> = { caption: "Launch day" }) {
  const ref = storeSocialPublishArgs({
    identity,
    platform: "instagram",
    operationClass: "publish",
    args,
  });
  const intent = createSocialIntent({
    identity,
    conversationId,
    platform: "instagram",
    operationClass: "publish",
    taskRef: {
      runId: "run-1",
      toolCallId: "call-1",
      summary: "Publish a post to Instagram",
      publishArgsRef: ref,
    },
  });
  const consumed = consumeSocialIntent(identity, intent.id, ACCOUNT);
  expect(consumed).not.toBeNull();
  return consumed as SocialIntentRecord;
}

describe("social resumption dispatcher", () => {
  it("re-dispatches a consumed intent once: publishes with the bound account and journals the note", async () => {
    allowPublishing();
    const { client, calls } = fakeClient();
    const { deps, notes } = makeDeps(client);
    const intent = makeConsumedIntent();

    const status = await dispatchSocialIntent(identity, intent.id, deps);
    expect(status).toBe("dispatched");
    expect(calls.execute).toBe(1);
    expect(calls.lastAccountId).toBe(ACCOUNT);
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toContain("https://www.instagram.com/p/abc123/");
    const stored = getSocialIntent(identity, intent.id);
    expect(stored?.dispatchStatus).toBe("dispatched");
    expect(stored?.dispatchOutcome).toContain("verified");

    // Never again: a second dispatch attempt and a sweep both
    // find nothing to do, and nothing executes twice.
    expect(await dispatchSocialIntent(identity, intent.id, deps)).toBeNull();
    expect(await sweepSocialIntents(identity, {}, deps)).toBe(0);
    expect(calls.execute).toBe(1);
  });

  it("is exactly-once under a duplicate callback plus duplicate resume attempts", async () => {
    allowPublishing();
    const { client, calls } = fakeClient();
    const { deps } = makeDeps(client);
    const ref = storeSocialPublishArgs({
      identity,
      platform: "instagram",
      operationClass: "publish",
      args: { caption: "Launch day" },
    });
    const intent = createSocialIntent({
      identity,
      conversationId,
      platform: "instagram",
      operationClass: "publish",
      taskRef: {
        runId: "run-1",
        toolCallId: "call-1",
        summary: "Publish a post to Instagram",
        publishArgsRef: ref,
      },
    });
    const lister: SocialAccountLister = {
      async listAccounts() {
        return [{ id: ACCOUNT, label: null }];
      },
    };
    const first = await handleSocialReturn({ lister, identity, intentId: intent.id });
    expect(first.status).toBe("consumed");
    // The duplicate callback (refresh, double redirect) cannot
    // consume again.
    const duplicate = await handleSocialReturn({ lister, identity, intentId: intent.id });
    expect(duplicate.status).toBe("already_consumed");
    expect(getSocialIntent(identity, intent.id)?.consumedAt).toBe(
      (first as { intent: SocialIntentRecord }).intent.consumedAt,
    );

    // Duplicate resume attempts (return route + sweeps racing):
    // exactly one dispatch, exactly one provider execution.
    const results = await Promise.all([
      dispatchSocialIntent(identity, intent.id, deps),
      dispatchSocialIntent(identity, intent.id, deps),
    ]);
    expect(results.filter((status) => status !== null)).toHaveLength(1);
    expect(await sweepSocialIntents(identity, {}, deps)).toBe(0);
    expect(calls.execute).toBe(1);
    // The stored args the dispatcher resolved are the original
    // assignment's, unchanged.
    expect(getSocialPublishArgs(identity, ref)?.args).toEqual({ caption: "Launch day" });
  });

  it("journals a failed dispatch and never consumes or dispatches twice", async () => {
    const { client, calls } = fakeClient();
    const { deps, notes } = makeDeps(client);
    // An intent whose stored publish arguments are gone: the
    // dispatch cannot be carried out — a definite failure,
    // journaled, terminal.
    const intent = createSocialIntent({
      identity,
      conversationId,
      platform: "instagram",
      operationClass: "publish",
      taskRef: {
        runId: "run-1",
        toolCallId: "call-1",
        summary: "Publish a post to Instagram",
        publishArgsRef: "socargs_missing",
      },
    });
    expect(consumeSocialIntent(identity, intent.id, ACCOUNT)).not.toBeNull();

    const status = await dispatchSocialIntent(identity, intent.id, deps);
    expect(status).toBe("failed");
    expect(calls.execute).toBe(0);
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toContain("no longer available");
    const stored = getSocialIntent(identity, intent.id);
    // The intent stays consumed (consumption is the return's
    // fact, not the dispatch's to undo) and the dispatch is
    // terminal: no second attempt is possible.
    expect(stored?.status).toBe("consumed");
    expect(stored?.dispatchStatus).toBe("failed");
    expect(await dispatchSocialIntent(identity, intent.id, deps)).toBeNull();
    expect(calls.execute).toBe(0);
  });

  it("records an unknowable dispatch outcome as unknown and never retries it", async () => {
    const intent = makeConsumedIntent();
    let executions = 0;
    const notes: string[] = [];
    const deps: SocialResumptionDeps = {
      async execute() {
        executions += 1;
        throw new Error("transport died mid-publish");
      },
      postNote: (_record, text) => {
        notes.push(text);
      },
    };
    expect(await dispatchSocialIntent(identity, intent.id, deps)).toBe("unknown");
    expect(notes[0]).toContain("outcome is unknown");
    expect(getSocialIntent(identity, intent.id)?.dispatchStatus).toBe("unknown");
    // Not retried by a later dispatch, a sweep, or startup
    // reconciliation.
    expect(await dispatchSocialIntent(identity, intent.id, deps)).toBeNull();
    await sweepSocialIntentsOnStartup(deps);
    expect(executions).toBe(1);
  });

  it("startup reconciliation marks an orphaned claim unknown without executing it", async () => {
    const intent = makeConsumedIntent();
    // A previous process claimed the dispatch and died.
    expect(claimSocialIntentDispatch(intent.id)).not.toBeNull();
    let executions = 0;
    const deps: SocialResumptionDeps = {
      async execute() {
        executions += 1;
        return { status: "dispatched", text: "should not happen" };
      },
      postNote: () => {},
    };
    await sweepSocialIntentsOnStartup(deps);
    expect(executions).toBe(0);
    expect(getSocialIntent(identity, intent.id)?.dispatchStatus).toBe("unknown");
  });

  it("revocation takes effect on the very next resumed publish: denied at the authorization step", async () => {
    allowPublishing();
    const { client, calls } = fakeClient();
    const { deps, notes } = makeDeps(client);
    const first = makeConsumedIntent({ caption: "First post" });
    expect(await dispatchSocialIntent(identity, first.id, deps)).toBe("dispatched");
    expect(calls.execute).toBe(1);

    // Revoke the scoped authorization (the Settings action).
    expect(
      revokeSocialPublishPolicy(identity, {
        platform: "instagram",
        accountId: ACCOUNT,
        operationClass: "publish",
      }),
    ).toBe(true);

    const second = makeConsumedIntent({ caption: "Second post" });
    const status = await dispatchSocialIntent(identity, second.id, deps);
    expect(status).toBe("dispatched");
    // The publish path stopped at the authorization step: no
    // second provider execution happened.
    expect(calls.execute).toBe(1);
    const note = notes.find((entry) => entry.intentId === second.id);
    expect(note?.text).toContain("needs your authorization");
    expect(note?.text).toContain("nothing was posted");
  });

  it("an authorization_required dispatch is terminal: granting later does not silently re-dispatch", async () => {
    const { client, calls } = fakeClient();
    const { deps } = makeDeps(client);
    const intent = makeConsumedIntent();
    expect(await dispatchSocialIntent(identity, intent.id, deps)).toBe("dispatched");
    expect(calls.execute).toBe(0);
    // The user then allows publishing in Settings. The old
    // intent does NOT fire on its own — its dispatch already
    // ended with a journaled answer; a new ask is a new task.
    allowPublishing();
    expect(await sweepSocialIntents(identity, {}, deps)).toBe(0);
    expect(calls.execute).toBe(0);
  });
});

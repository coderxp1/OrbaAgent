import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type SocialTaskRef, createSocialIntent, getSocialIntent } from "./social-intents";
import { type SocialAccountLister, handleSocialReturn } from "./social-return";

/**
 * Blueprint §1 slice 2: the social OAuth return handler.
 * Proof before consumption (SOCIAL-DESIGN §2.4): the intent is
 * consumed exactly once only when a server-side re-list shows
 * an ACTIVE account for the platform. All provider interaction
 * is the injected fake lister — no live calls.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };
const otherIdentity = { tenantId: "tenant-a", userId: "user-b" };
const conversationId = "session_1796994996854";

const taskRef: SocialTaskRef = {
  runId: "run_123",
  toolCallId: "call_abc",
  summary: "Publish the launch photo to Instagram",
  publishArgsRef: "perm_payload_1",
};

let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-social-return-"));
  previousDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
});

afterAll(() => {
  if (previousDb === undefined) Reflect.deleteProperty(process.env, "ORBA_PROJECT_WORKER_STATE_DB");
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousDb;
  rmSync(dir, { recursive: true, force: true });
});

function listerReturning(accounts: { id: string; label?: string | null }[]): SocialAccountLister {
  return { listAccounts: async () => accounts };
}

function makeIntent() {
  return createSocialIntent({
    identity,
    conversationId,
    platform: "instagram",
    operationClass: "publish",
    taskRef,
  });
}

describe("handleSocialReturn", () => {
  it("cannot consume the intent when the return has no real connection behind it", async () => {
    const intent = makeIntent();
    const outcome = await handleSocialReturn({
      lister: listerReturning([]),
      identity,
      intentId: intent.id,
    });
    expect(outcome.status).toBe("not_completed");
    // The intent is untouched: still pending, never consumed.
    const after = getSocialIntent(identity, intent.id);
    expect(after?.status).toBe("pending");
    expect(after?.consumedAt).toBeNull();
    expect(after?.consumedAccountId).toBeNull();
  });

  it("consumes exactly once when a real account now exists; a duplicate return cannot consume again", async () => {
    const intent = makeIntent();
    const lister = listerReturning([{ id: "ca_ig_1", label: "@orba" }]);
    const first = await handleSocialReturn({ lister, identity, intentId: intent.id });
    expect(first.status).toBe("consumed");
    if (first.status !== "consumed") throw new Error("expected consumed");
    expect(first.accountId).toBe("ca_ig_1");
    const consumedAt = first.intent.consumedAt;

    const duplicate = await handleSocialReturn({ lister, identity, intentId: intent.id });
    expect(duplicate.status).toBe("already_consumed");
    const after = getSocialIntent(identity, intent.id);
    expect(after?.status).toBe("consumed");
    expect(after?.consumedAccountId).toBe("ca_ig_1");
    // The duplicate did not re-stamp the consumption.
    expect(after?.consumedAt).toBe(consumedAt);
  });

  it("requires an explicit selection when several accounts are connected, then consumes with the selected one", async () => {
    const intent = makeIntent();
    const lister = listerReturning([{ id: "ca_ig_1" }, { id: "ca_ig_2" }]);
    const first = await handleSocialReturn({ lister, identity, intentId: intent.id });
    expect(first.status).toBe("account_selection_required");
    expect(getSocialIntent(identity, intent.id)?.status).toBe("pending");

    const second = await handleSocialReturn({
      lister,
      identity,
      intentId: intent.id,
      selectedAccountId: "ca_ig_2",
    });
    expect(second.status).toBe("consumed");
    if (second.status !== "consumed") throw new Error("expected consumed");
    expect(second.accountId).toBe("ca_ig_2");
  });

  it("fails closed when the bound account is no longer connected — no silent fallback to another account", async () => {
    const intent = createSocialIntent({
      identity,
      conversationId,
      platform: "instagram",
      operationClass: "publish",
      taskRef,
      accountId: "ca_ig_gone",
    });
    const outcome = await handleSocialReturn({
      lister: listerReturning([{ id: "ca_ig_other" }]),
      identity,
      intentId: intent.id,
    });
    expect(outcome.status).toBe("not_completed");
    expect(getSocialIntent(identity, intent.id)?.status).toBe("pending");
  });

  it("does not reveal or consume another identity's intent", async () => {
    const intent = makeIntent();
    const outcome = await handleSocialReturn({
      lister: listerReturning([{ id: "ca_ig_1" }]),
      identity: otherIdentity,
      intentId: intent.id,
    });
    expect(outcome.status).toBe("not_found");
    expect(getSocialIntent(identity, intent.id)?.status).toBe("pending");
  });
});

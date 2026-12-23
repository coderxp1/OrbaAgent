import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SOCIAL_INTENT_TTL_MS,
  type SocialTaskRef,
  cancelSocialIntent,
  consumeSocialIntent,
  createSocialIntent,
  expireStaleSocialIntents,
  findPendingSocialIntent,
  getSocialIntent,
  listSocialIntents,
  socialIntentTaskRef,
} from "./social-intents";

/**
 * Blueprint §1 (Workstream B), first slice: the pending social
 * intent store. A task blocked on a missing connection leaves a
 * durable intent; the connect card is raised from it; after OAuth
 * the intent is consumed exactly once and the task resumes.
 * Semantics mirror the permission store: join-on-create
 * (cycle 127), exactly-once claim (cycle 126), lazy TTL expiry.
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
  dir = mkdtempSync(join(tmpdir(), "orba-social-intents-"));
  previousDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
});

afterAll(() => {
  if (previousDb === undefined) Reflect.deleteProperty(process.env, "ORBA_PROJECT_WORKER_STATE_DB");
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousDb;
  rmSync(dir, { recursive: true, force: true });
});

function makeIntent(overrides: Partial<Parameters<typeof createSocialIntent>[0]> = {}) {
  return createSocialIntent({
    identity,
    conversationId,
    platform: "instagram",
    operationClass: "publish",
    taskRef,
    ...overrides,
  });
}

/** Ages a row past (or inside) the TTL by rewriting created_at
 *  directly — the store's own clock is real time. */
function ageIntent(id: string, ageMs: number) {
  const db = new DatabaseSync(join(dir, "state.db"));
  try {
    db.prepare("UPDATE social_pending_intents SET created_at = ? WHERE id = ?").run(
      Date.now() - ageMs,
      id,
    );
  } finally {
    db.close();
  }
}

describe("create + read", () => {
  it("creates a pending intent with a derived expiry and a round-tripping task ref", () => {
    const record = makeIntent();
    expect(record.id).toMatch(/^socint_/);
    expect(record.status).toBe("pending");
    expect(record.expiresAt).toBe(record.createdAt + SOCIAL_INTENT_TTL_MS);
    expect(record.accountId).toBeNull();
    expect(record.consumedAt).toBeNull();

    const fetched = getSocialIntent(identity, record.id);
    expect(fetched).not.toBeNull();
    expect(socialIntentTaskRef(fetched!)).toEqual(taskRef);
  });

  it("does not leak intents across identities", () => {
    const record = makeIntent({ conversationId: "session_isolation" });
    expect(getSocialIntent(otherIdentity, record.id)).toBeNull();
    expect(listSocialIntents(otherIdentity, { conversationId: "session_isolation" })).toEqual([]);
  });

  it("rejects an unknown platform and an unknown operation class", () => {
    expect(() => makeIntent({ platform: "myspace" as never })).toThrow(TypeError);
    expect(() => makeIntent({ operationClass: "delete" as never })).toThrow(TypeError);
  });

  it("returns null from socialIntentTaskRef for a corrupted stored ref", () => {
    const record = makeIntent({ conversationId: "session_corrupt" });
    const db = new DatabaseSync(join(dir, "state.db"));
    try {
      db.prepare("UPDATE social_pending_intents SET task_ref_json = ? WHERE id = ?").run(
        "{not json",
        record.id,
      );
    } finally {
      db.close();
    }
    const fetched = getSocialIntent(identity, record.id);
    expect(fetched).not.toBeNull();
    expect(socialIntentTaskRef(fetched!)).toBeNull();
  });
});

describe("join on create (cycle 127 semantics)", () => {
  it("returns the existing pending intent instead of creating a duplicate", () => {
    const first = makeIntent({ conversationId: "session_join" });
    const second = makeIntent({ conversationId: "session_join" });
    expect(second.id).toBe(first.id);
    expect(listSocialIntents(identity, { conversationId: "session_join" })).toHaveLength(1);
    expect(
      findPendingSocialIntent(identity, {
        conversationId: "session_join",
        platform: "instagram",
        operationClass: "publish",
      })?.id,
    ).toBe(first.id);
  });

  it("does not join across platform, conversation or operation class", () => {
    const base = makeIntent({ conversationId: "session_nojoin" });
    const otherPlatform = makeIntent({ conversationId: "session_nojoin", platform: "facebook" });
    const otherConversation = makeIntent({ conversationId: "session_nojoin_2" });
    const otherClass = makeIntent({ conversationId: "session_nojoin", operationClass: "read" });
    expect(otherPlatform.id).not.toBe(base.id);
    expect(otherConversation.id).not.toBe(base.id);
    expect(otherClass.id).not.toBe(base.id);
  });

  it("does not join a consumed intent — a later block creates a fresh one", () => {
    const first = makeIntent({ conversationId: "session_rejoin" });
    expect(consumeSocialIntent(identity, first.id, "acct_1")).not.toBeNull();
    const second = makeIntent({ conversationId: "session_rejoin" });
    expect(second.id).not.toBe(first.id);
    expect(second.status).toBe("pending");
  });
});

describe("consume (exactly once)", () => {
  it("consumes a pending intent and stamps the satisfying account", () => {
    const record = makeIntent({ conversationId: "session_consume" });
    const consumed = consumeSocialIntent(identity, record.id, "acct_42");
    expect(consumed).not.toBeNull();
    expect(consumed!.status).toBe("consumed");
    expect(consumed!.consumedAccountId).toBe("acct_42");
    expect(consumed!.consumedAt).not.toBeNull();
  });

  it("refuses a second consume of the same intent", () => {
    const record = makeIntent({ conversationId: "session_consume_twice" });
    expect(consumeSocialIntent(identity, record.id, "acct_1")).not.toBeNull();
    expect(consumeSocialIntent(identity, record.id, "acct_1")).toBeNull();
    const fetched = getSocialIntent(identity, record.id);
    expect(fetched!.status).toBe("consumed");
    expect(fetched!.consumedAccountId).toBe("acct_1");
  });

  it("refuses a consume by a different identity and leaves the intent pending", () => {
    const record = makeIntent({ conversationId: "session_consume_isolation" });
    expect(consumeSocialIntent(otherIdentity, record.id, "acct_9")).toBeNull();
    expect(getSocialIntent(identity, record.id)!.status).toBe("pending");
  });
});

describe("cancel", () => {
  it("cancels a pending intent, which then can never be consumed", () => {
    const record = makeIntent({ conversationId: "session_cancel" });
    const cancelled = cancelSocialIntent(identity, record.id);
    expect(cancelled!.status).toBe("cancelled");
    expect(consumeSocialIntent(identity, record.id, "acct_1")).toBeNull();
  });

  it("leaves a consumed intent consumed (terminal states are final)", () => {
    const record = makeIntent({ conversationId: "session_cancel_late" });
    expect(consumeSocialIntent(identity, record.id, "acct_1")).not.toBeNull();
    const after = cancelSocialIntent(identity, record.id);
    expect(after!.status).toBe("consumed");
  });

  it("returns null for an unknown id", () => {
    expect(cancelSocialIntent(identity, "socint_missing")).toBeNull();
    expect(getSocialIntent(identity, "socint_missing")).toBeNull();
  });
});

describe("expiry (24 h TTL, lazy)", () => {
  it("expires a stale pending intent on read and reports the transition once", () => {
    const record = makeIntent({ conversationId: "session_expire" });
    ageIntent(record.id, SOCIAL_INTENT_TTL_MS + 1_000);

    const transitioned = expireStaleSocialIntents(identity, { conversationId: "session_expire" });
    expect(transitioned.map((r) => r.id)).toEqual([record.id]);
    expect(transitioned[0].status).toBe("expired");
    // The sweep is idempotent: a second call transitions nothing.
    expect(expireStaleSocialIntents(identity)).toEqual([]);
    expect(getSocialIntent(identity, record.id)!.status).toBe("expired");
  });

  it("refuses to consume an intent that aged past the TTL", () => {
    const record = makeIntent({ conversationId: "session_expire_consume" });
    ageIntent(record.id, SOCIAL_INTENT_TTL_MS + 1_000);
    expect(consumeSocialIntent(identity, record.id, "acct_1")).toBeNull();
    expect(getSocialIntent(identity, record.id)!.status).toBe("expired");
  });

  it("does not join an expired intent — a re-issued block creates a fresh one", () => {
    const first = makeIntent({ conversationId: "session_expire_join" });
    ageIntent(first.id, SOCIAL_INTENT_TTL_MS + 1_000);
    const second = makeIntent({ conversationId: "session_expire_join" });
    expect(second.id).not.toBe(first.id);
    expect(second.status).toBe("pending");
  });

  it("keeps an intent inside the TTL pending and consumable", () => {
    const record = makeIntent({ conversationId: "session_fresh" });
    ageIntent(record.id, SOCIAL_INTENT_TTL_MS - 60_000);
    expect(getSocialIntent(identity, record.id)!.status).toBe("pending");
    expect(consumeSocialIntent(identity, record.id, "acct_1")).not.toBeNull();
  });
});

describe("list", () => {
  it("filters by conversation and status, newest first", () => {
    const a = makeIntent({ conversationId: "session_list" });
    const b = makeIntent({ conversationId: "session_list", platform: "threads" });
    consumeSocialIntent(identity, b.id, "acct_7");

    const all = listSocialIntents(identity, { conversationId: "session_list" });
    expect(all.map((r) => r.id)).toEqual([b.id, a.id]);
    const pending = listSocialIntents(identity, {
      conversationId: "session_list",
      status: "pending",
    });
    expect(pending.map((r) => r.id)).toEqual([a.id]);
  });
});

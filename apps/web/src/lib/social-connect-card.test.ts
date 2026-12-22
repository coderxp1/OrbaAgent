import { describe, expect, it } from "vitest";
import {
  deriveSocialConnectCardView,
  socialConnectDataPart,
} from "./social-connect-card";
import type { SocialIntentRecord } from "./social-intents";

/**
 * Blueprint §1 slice 2: the connect-card data part and its
 * state derivation. The data-part carries ONLY the intent id;
 * every state the card can show is derived from live state
 * with truthful copy (SOCIAL-DESIGN §2.3).
 */

function intent(overrides: Partial<SocialIntentRecord> = {}): SocialIntentRecord {
  const createdAt = Date.now();
  return {
    id: "socint_test",
    tenantId: "tenant-a",
    userId: "user-a",
    conversationId: "session_1796994996854",
    platform: "instagram",
    operationClass: "publish",
    taskRefJson: JSON.stringify({
      runId: "run_1",
      toolCallId: "call_1",
      summary: "Publish the launch photo to Instagram",
      publishArgsRef: null,
    }),
    accountId: null,
    status: "pending",
    createdAt,
    expiresAt: createdAt + 24 * 60 * 60_000,
    consumedAt: null,
    consumedAccountId: null,
    dispatchStatus: null,
    dispatchOutcome: null,
    dispatchAt: null,
    ...overrides,
  };
}

describe("socialConnectDataPart", () => {
  it("carries ONLY the intent id — no platform copy, no account data, no credential fields", () => {
    const part = socialConnectDataPart("socint_abc");
    expect(part).toEqual({
      type: "data-social-connect-required",
      data: { intentId: "socint_abc" },
    });
    expect(Object.keys(part.data)).toEqual(["intentId"]);
  });
});

describe("deriveSocialConnectCardView", () => {
  it("pending with no connected accounts is awaiting connection, and says Orba never asks for a password", () => {
    const view = deriveSocialConnectCardView({
      intent: intent(),
      accounts: [],
      publishPolicyAllows: false,
    });
    expect(view.state).toBe("awaiting_connection");
    expect(view.message).toContain("never asks for your password");
    expect(view.summary).toBe("Publish the launch photo to Instagram");
  });

  it("pending with several connected accounts is account selection, and nothing is published yet", () => {
    const view = deriveSocialConnectCardView({
      intent: intent(),
      accounts: [{ id: "ca_1" }, { id: "ca_2" }],
      publishPolicyAllows: false,
    });
    expect(view.state).toBe("account_selection");
    expect(view.accounts).toHaveLength(2);
    expect(view.message).toContain("Nothing is published until you choose");
  });

  it("consumed with a live scoped publish authorization is authorized", () => {
    const view = deriveSocialConnectCardView({
      intent: intent({ status: "consumed", consumedAccountId: "ca_1", consumedAt: Date.now() }),
      accounts: [],
      publishPolicyAllows: true,
    });
    expect(view.state).toBe("authorized");
    expect(view.accountId).toBe("ca_1");
  });

  it("consumed without the authorization is consumed — it does not claim publishing is approved", () => {
    const view = deriveSocialConnectCardView({
      intent: intent({ status: "consumed", consumedAccountId: "ca_1", consumedAt: Date.now() }),
      accounts: [],
      publishPolicyAllows: false,
    });
    expect(view.state).toBe("consumed");
    expect(view.message).toContain("may ask for your approval");
  });

  it("expired and cancelled render their truthful terminal states", () => {
    const expired = deriveSocialConnectCardView({
      intent: intent({ status: "expired" }),
      accounts: [],
      publishPolicyAllows: false,
    });
    expect(expired.state).toBe("expired");
    expect(expired.message).toContain("expired");
    const cancelled = deriveSocialConnectCardView({
      intent: intent({ status: "cancelled" }),
      accounts: [],
      publishPolicyAllows: false,
    });
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.message).toContain("will not resume");
  });
});

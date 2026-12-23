import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type SocialPublishPolicy,
  checkSocialPublishAuthorization,
  listSocialPublishPolicies,
  revokeSocialPublishPoliciesForAccount,
  revokeSocialPublishPolicy,
  setSocialPublishPolicy,
} from "./social-publish-store";
import { deriveSocialPolicyView, groupSocialPolicyViews } from "./social-settings";

/**
 * Blueprint §1 slice 3: the Settings revocation surface's
 * derivation (SOCIAL-DESIGN §4/§8). The UI is a thin renderer
 * over these views; the properties under test are the
 * truthful states (an expired policy is shown expired, a
 * deny is shown blocked) and the store-level effect the UI
 * relies on: revocation deletes the row and the very next
 * authorization check asks again.
 */

const identity = { tenantId: "tenant-a", userId: "user-a" };
const ACCOUNT = "ca_ig_1";
const OTHER_ACCOUNT = "ca_ig_2";
const NOW = 1_700_000_000_000;

let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-social-settings-"));
  previousDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
});

afterAll(() => {
  if (previousDb === undefined) Reflect.deleteProperty(process.env, "ORBA_PROJECT_WORKER_STATE_DB");
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousDb;
  rmSync(dir, { recursive: true, force: true });
});

function policy(overrides: Partial<SocialPublishPolicy> = {}): SocialPublishPolicy {
  return {
    tenantId: identity.tenantId,
    userId: identity.userId,
    platform: "instagram",
    accountId: ACCOUNT,
    operationClass: "publish",
    mode: "allow",
    expiresAt: null,
    isDefaultAccount: false,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("deriveSocialPolicyView", () => {
  it("renders a live allow as active with its plain-language effect", () => {
    const view = deriveSocialPolicyView(policy(), NOW);
    expect(view.state).toBe("active");
    expect(view.modeLabel).toBe("Always allow");
    expect(view.effect).toContain("may publish");
    expect(view.platformLabel).toBe("Instagram");
  });

  it("renders a deny as blocked, not softened", () => {
    const view = deriveSocialPolicyView(policy({ mode: "deny" }), NOW);
    expect(view.state).toBe("active");
    expect(view.modeLabel).toBe("Blocked");
    expect(view.effect).toContain("is blocked");
  });

  it("renders an expired policy as expired — it authorizes nothing", () => {
    const view = deriveSocialPolicyView(policy({ expiresAt: NOW - 1 }), NOW);
    expect(view.state).toBe("expired");
    expect(view.effect).toContain("Expired");
    expect(view.effect).toContain("asks again");
  });

  it("a policy expiring in the future is still active, with its expiry carried through", () => {
    const view = deriveSocialPolicyView(policy({ expiresAt: NOW + 60_000 }), NOW);
    expect(view.state).toBe("active");
    expect(view.expiresAt).toBe(NOW + 60_000);
  });
});

describe("groupSocialPolicyViews", () => {
  it("groups scopes by platform and account, in stable order", () => {
    const groups = groupSocialPolicyViews(
      [
        policy({ accountId: OTHER_ACCOUNT }),
        policy({ accountId: ACCOUNT, mode: "deny" }),
        policy({ platform: "facebook", accountId: ACCOUNT }),
      ],
      NOW,
    );
    expect(groups.map((group) => `${group.platform}:${group.accountId}`)).toEqual([
      "facebook:ca_ig_1",
      "instagram:ca_ig_1",
      "instagram:ca_ig_2",
    ]);
    expect(groups[1].scopes).toHaveLength(1);
    expect(groups[1].scopes[0].mode).toBe("deny");
  });
});

describe("settings revocation against the store", () => {
  it("lists what Settings shows, and per-scope revocation removes exactly that row", () => {
    setSocialPublishPolicy({
      identity,
      platform: "instagram",
      accountId: ACCOUNT,
      operationClass: "publish",
      mode: "allow",
    });
    setSocialPublishPolicy({
      identity,
      platform: "instagram",
      accountId: OTHER_ACCOUNT,
      operationClass: "publish",
      mode: "allow",
    });
    expect(listSocialPublishPolicies(identity)).toHaveLength(2);
    expect(
      checkSocialPublishAuthorization(identity, {
        platform: "instagram",
        accountId: ACCOUNT,
        operationClass: "publish",
      }),
    ).toBe("allow");

    expect(
      revokeSocialPublishPolicy(identity, {
        platform: "instagram",
        accountId: ACCOUNT,
        operationClass: "publish",
      }),
    ).toBe(true);
    // Effective immediately: the next check for this scope
    // asks; the other account's policy is untouched.
    expect(
      checkSocialPublishAuthorization(identity, {
        platform: "instagram",
        accountId: ACCOUNT,
        operationClass: "publish",
      }),
    ).toBe("ask");
    expect(
      checkSocialPublishAuthorization(identity, {
        platform: "instagram",
        accountId: OTHER_ACCOUNT,
        operationClass: "publish",
      }),
    ).toBe("allow");
    expect(listSocialPublishPolicies(identity)).toHaveLength(1);
  });

  it("per-account revocation removes every scope for that account only", () => {
    expect(
      revokeSocialPublishPoliciesForAccount(identity, {
        platform: "instagram",
        accountId: OTHER_ACCOUNT,
      }),
    ).toBe(1);
    expect(listSocialPublishPolicies(identity)).toHaveLength(0);
  });
});

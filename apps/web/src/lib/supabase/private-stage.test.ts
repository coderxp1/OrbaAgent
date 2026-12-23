import { describe, expect, it } from "vitest";
import { isPrivateStageAccount, readPrivateStageUserIds } from "./env";
import { allowsPrivateStageAccount } from "./identity";

describe("private stage admission", () => {
  it("is open when no private stage is configured", () => {
    expect(readPrivateStageUserIds({})).toBeNull();
    expect(isPrivateStageAccount("anyone", {})).toBe(true);
    expect(allowsPrivateStageAccount("anyone", {})).toBe(true);
  });

  it("admits only the owner when no test list is set", () => {
    const env = { ORBA_PRIVATE_STAGE_USER_ID: "owner" };
    expect(readPrivateStageUserIds(env)).toEqual(["owner"]);
    expect(isPrivateStageAccount("owner", env)).toBe(true);
    expect(isPrivateStageAccount("tester", env)).toBe(false);
  });

  it("admits listed test identities in addition to the owner", () => {
    const env = {
      ORBA_PRIVATE_STAGE_USER_ID: "owner",
      ORBA_STAGE_TEST_USER_IDS: " tester , , owner ,second ",
    };
    expect(readPrivateStageUserIds(env)).toEqual(["owner", "tester", "second"]);
    expect(allowsPrivateStageAccount("tester", env)).toBe(true);
    expect(allowsPrivateStageAccount("second", env)).toBe(true);
    expect(allowsPrivateStageAccount("stranger", env)).toBe(false);
  });

  it("ignores a test list when no owner is configured (gate off)", () => {
    const env = { ORBA_STAGE_TEST_USER_IDS: "tester" };
    expect(readPrivateStageUserIds(env)).toBeNull();
    expect(isPrivateStageAccount("anyone", env)).toBe(true);
  });
});

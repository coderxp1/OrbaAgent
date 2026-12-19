import { describe, expect, it } from "vitest";
import {
  DEFAULT_USER_PREFERENCES,
  normalizeUserPreferences,
  shouldSendOnKey,
  type UserPreferences,
} from "./preferences";

describe("normalizeUserPreferences", () => {
  it("returns the product defaults for absent or garbage input", () => {
    expect(normalizeUserPreferences(undefined)).toEqual(DEFAULT_USER_PREFERENCES);
    expect(normalizeUserPreferences(null)).toEqual(DEFAULT_USER_PREFERENCES);
    expect(normalizeUserPreferences("junk")).toEqual(DEFAULT_USER_PREFERENCES);
    expect(normalizeUserPreferences({})).toEqual(DEFAULT_USER_PREFERENCES);
  });

  it("keeps valid values and drops invalid ones field by field", () => {
    expect(
      normalizeUserPreferences({
        defaultProfile: "light",
        defaultReasoning: "maximum",
        sendBehavior: "ctrlEnter",
      }),
    ).toEqual({ defaultProfile: "light", defaultReasoning: "maximum", sendBehavior: "ctrlEnter" });
    expect(
      normalizeUserPreferences({
        defaultProfile: "video",
        defaultReasoning: "bogus",
        sendBehavior: "sometimes",
      }),
    ).toEqual(DEFAULT_USER_PREFERENCES);
  });

  it("never accepts a media profile as the conversation default", () => {
    expect(normalizeUserPreferences({ defaultProfile: "image" }).defaultProfile).toBe("pro");
    expect(normalizeUserPreferences({ defaultProfile: "video" }).defaultProfile).toBe("pro");
  });
});

describe("shouldSendOnKey", () => {
  const enterPrefs: UserPreferences = { ...DEFAULT_USER_PREFERENCES, sendBehavior: "enter" };
  const ctrlPrefs: UserPreferences = { ...DEFAULT_USER_PREFERENCES, sendBehavior: "ctrlEnter" };
  const key = (over: Partial<{ key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }>) => ({
    key: "Enter",
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    ...over,
  });

  it("enter mode: plain Enter sends, Shift+Enter and Ctrl+Enter do not", () => {
    expect(shouldSendOnKey(key({}), enterPrefs)).toBe(true);
    expect(shouldSendOnKey(key({ shiftKey: true }), enterPrefs)).toBe(false);
    expect(shouldSendOnKey(key({ ctrlKey: true }), enterPrefs)).toBe(false);
    expect(shouldSendOnKey(key({ key: "a" }), enterPrefs)).toBe(false);
  });

  it("ctrlEnter mode: Ctrl/Cmd+Enter sends, plain Enter does not", () => {
    expect(shouldSendOnKey(key({ ctrlKey: true }), ctrlPrefs)).toBe(true);
    expect(shouldSendOnKey(key({ metaKey: true }), ctrlPrefs)).toBe(true);
    expect(shouldSendOnKey(key({}), ctrlPrefs)).toBe(false);
    expect(shouldSendOnKey(key({ ctrlKey: true, shiftKey: true }), ctrlPrefs)).toBe(false);
  });
});

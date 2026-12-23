import { describe, expect, it } from "vitest";
import { isSensitiveField, redactExtractedFields } from "./page-safety";

describe("isSensitiveField", () => {
  it("flags password inputs and password-like names", () => {
    expect(isSensitiveField({ type: "password" })).toBe(true);
    expect(isSensitiveField({ type: "text", name: "user_password" })).toBe(true);
    expect(isSensitiveField({ type: "text", id: "passcode" })).toBe(true);
    expect(isSensitiveField({ type: "text", name: "otp" })).toBe(true);
  });

  it("flags credential autocomplete tokens", () => {
    expect(isSensitiveField({ type: "text", autocomplete: "current-password" })).toBe(true);
    expect(isSensitiveField({ type: "text", autocomplete: "new-password" })).toBe(true);
    expect(isSensitiveField({ type: "text", autocomplete: "one-time-code" })).toBe(true);
    expect(isSensitiveField({ type: "text", autocomplete: "cc-number" })).toBe(true);
    expect(isSensitiveField({ type: "text", name: "card", autocomplete: "cc-csc" })).toBe(true);
  });

  it("does not flag ordinary fields, including token near-misses", () => {
    expect(isSensitiveField({ type: "text", name: "shipping_address" })).toBe(false);
    expect(isSensitiveField({ type: "email", name: "email", autocomplete: "email" })).toBe(false);
    expect(isSensitiveField({ type: "text", name: "coupon" })).toBe(false);
    expect(isSensitiveField({ type: "text", name: "passport_number" })).toBe(false);
    expect(isSensitiveField({ type: "search", id: "q" })).toBe(false);
  });
});

describe("redactExtractedFields", () => {
  it("strips values from sensitive and hidden fields, keeps the rest", () => {
    const out = redactExtractedFields([
      { type: "text", name: "city", value: "Lisbon" },
      { type: "password", name: "pw", value: "hunter2" },
      { type: "hidden", name: "csrf", value: "tok123" },
      { type: "text", name: "otp", value: "123456" },
    ]);
    expect(out[0].value).toBe("Lisbon");
    expect(out[1].value).toBeUndefined();
    expect(out[2].value).toBeUndefined();
    expect(out[3].value).toBeUndefined();
    // Shape is preserved: the agent can still see the fields exist.
    expect(out.map((f) => f.name)).toEqual(["city", "pw", "csrf", "otp"]);
  });
});

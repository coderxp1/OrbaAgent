import { describe, expect, it } from "vitest";
import {
  PLANS,
  denyFeature,
  entitlementsForPlan,
  featureForToolCall,
  hasFeature,
} from "./entitlements.js";

describe("entitlements", () => {
  it("keeps media generation off the Free plan and on Pro/Enterprise", () => {
    expect(hasFeature(entitlementsForPlan("free"), "media.image.generate")).toBe(false);
    expect(hasFeature(entitlementsForPlan("pro"), "media.video.generate")).toBe(true);
    expect(hasFeature(entitlementsForPlan("enterprise"), "org.manage")).toBe(true);
    expect(hasFeature(entitlementsForPlan("pro"), "org.manage")).toBe(false);
  });
  it("degrades an expired plan to Free", () => {
    const e = entitlementsForPlan("pro", { source: "manual", expiresAt: "2000-01-01T00:00:00Z" });
    expect(e.plan).toBe("free");
    expect(e.features).toEqual(PLANS.free.features);
  });
  it("maps tool calls to the precise feature", () => {
    expect(featureForToolCall("media_image_generate", {})).toBe("media.image.generate");
    expect(featureForToolCall("media_image_generate", { mode: "edit" })).toBe("media.image.edit");
    expect(featureForToolCall("media_image_generate", { mode: "upscale4k" })).toBe(
      "media.image.upscale4k",
    );
    expect(featureForToolCall("media_video_generate", {})).toBe("media.video.generate");
    expect(featureForToolCall("read_file", {})).toBeNull();
  });
  it("produces a stable denial", () => {
    const d = denyFeature(entitlementsForPlan("free"), "media.video.generate");
    expect(d.code).toBe("ENTITLEMENT_REQUIRED");
    expect(d.requiredPlans).toEqual(["pro", "enterprise"]);
    expect(d.message).toContain("Pro or Enterprise");
  });
});

import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { technicalFindingsForLayout, verifiedGeneratedPhoto } from "./project-visual-review";

const bytes = Buffer.from("verified-photo-bytes");
const digest = createHash("sha256").update(bytes).digest("hex");
const canonical = new Map([[`assets/orba-image-${digest}.webp`, bytes]]);
const legacy = new Map([[`orba-image-${digest}.webp`, bytes]]);

it("accepts the canonical assets/ form when the resolved file's digest matches its name", () => {
  expect(verifiedGeneratedPhoto(`/assets/orba-image-${digest}.webp`, canonical)).toBe(true);
});

it("still accepts the legacy workspace-root form, which resolves in the review renderer", () => {
  expect(verifiedGeneratedPhoto(`/orba-image-${digest}.webp`, legacy)).toBe(true);
});

it("rejects mismatched digests, missing files and unrelated paths", () => {
  expect(verifiedGeneratedPhoto(`/assets/orba-image-${digest}.webp`, legacy)).toBe(false);
  expect(verifiedGeneratedPhoto(`/assets/orba-image-${"0".repeat(64)}.webp`, canonical)).toBe(false);
  expect(verifiedGeneratedPhoto(`/assets/orba-image-${digest}.webp`,
    new Map([[`assets/orba-image-${digest}.webp`, Buffer.from("tampered")]]))).toBe(false);
  expect(verifiedGeneratedPhoto("/images/hero.webp", canonical)).toBe(false);
  expect(verifiedGeneratedPhoto(undefined, canonical)).toBe(false);
  expect(verifiedGeneratedPhoto(42, canonical)).toBe(false);
});

it("classifies page errors, failed requests and undecodable images as technical findings", () => {
  const findings = technicalFindingsForLayout({
    pageErrors: ["ReferenceError: startCheckout is not defined"],
    consoleErrors: ["Failed to load resource: the server responded with a status of 404"],
    failedRequests: ["http://127.0.0.1/assets/hero.webp (HTTP 404)"],
    brokenImages: 2,
    horizontalOverflow: true,
  }, 390);
  expect(findings).toHaveLength(5);
  expect(findings[0]).toContain("JavaScript page errors at 390px");
  expect(findings[0]).toContain("startCheckout is not defined");
  expect(findings[1]).toContain("Console errors at 390px");
  expect(findings[2]).toContain("Failed requests at 390px");
  expect(findings[2]).toContain("hero.webp");
  expect(findings[3]).toContain("Broken or undecodable visible images at 390px");
  expect(findings[4]).toContain("Horizontal overflow at 390px");
});

it("reports no technical findings for a clean viewport, with or without error lists", () => {
  expect(technicalFindingsForLayout({ brokenImages: 0, horizontalOverflow: false,
    pageErrors: [], consoleErrors: [], failedRequests: [] }, 1440)).toEqual([]);
  expect(technicalFindingsForLayout({ brokenImages: 0, horizontalOverflow: false }, 1440)).toEqual([]);
});

it("rejects malformed measured error evidence instead of treating it as clean", () => {
  expect(() => technicalFindingsForLayout({ pageErrors: [42] }, 768)).toThrow("Invalid measured viewport evidence");
  expect(() => technicalFindingsForLayout({ failedRequests: "oops" }, 768)).toThrow("Invalid measured viewport evidence");
});

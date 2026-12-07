import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  isPlaceholderImageReference,
  placeholderPhotographyReferences,
  snapshotHasVerifiedPhotography,
  technicalFindingsForLayout,
  verifiedGeneratedPhoto,
} from "./project-visual-review";
import { validateProjectReferences } from "./project-reference-validation";

// A genuine WebP container, as the generation path's re-encode produces.
const webp = (payload: string) => {
  const body = Buffer.from(payload);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(body.length + 4, 4);
  header.write("WEBP", 8, "ascii");
  return Buffer.concat([header, body]);
};
const bytes = webp("verified-photo-bytes");
const digest = createHash("sha256").update(bytes).digest("hex");
const canonical = new Map([[`assets/orba-image-${digest}.webp`, bytes]]);
const legacy = new Map([[`orba-image-${digest}.webp`, bytes]]);
const page = (body: string) =>
  Buffer.from(`<!doctype html>\n<html><head><title>t</title></head><body>${body}</body></html>`);

it("accepts the canonical assets/ form when the resolved file's digest matches its name", () => {
  expect(verifiedGeneratedPhoto(`/assets/orba-image-${digest}.webp`, canonical)).toBe(true);
});

it("rejects the legacy workspace-root form, which carries no generation provenance", () => {
  expect(verifiedGeneratedPhoto(`/orba-image-${digest}.webp`, legacy)).toBe(false);
});

it("rejects mismatched digests, missing files and unrelated paths", () => {
  expect(verifiedGeneratedPhoto(`/assets/orba-image-${digest}.webp`, legacy)).toBe(false);
  expect(verifiedGeneratedPhoto(`/assets/orba-image-${"0".repeat(64)}.webp`, canonical)).toBe(false);
  expect(verifiedGeneratedPhoto(`/assets/orba-image-${digest}.webp`,
    new Map([[`assets/orba-image-${digest}.webp`, webp("tampered")]]))).toBe(false);
  expect(verifiedGeneratedPhoto("/images/hero.webp", canonical)).toBe(false);
  expect(verifiedGeneratedPhoto(undefined, canonical)).toBe(false);
  expect(verifiedGeneratedPhoto(42, canonical)).toBe(false);
});

it("rejects a non-WebP graphic wearing a digest-bound generated name", () => {
  // An SVG placeholder saved under the canonical generated name, with the
  // name digest computed over the SVG bytes themselves: the digest matches
  // and the file still has no generation provenance, because the generation
  // path only ever installs genuine WebP re-encodes.
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="100%" height="100%" fill="#e0e0e0"/><text x="50%" y="50%" fill="#666" font-size="24">Fashion Photo 1</text></svg>`);
  const svgDigest = createHash("sha256").update(svg).digest("hex");
  const files = new Map([[`assets/orba-image-${svgDigest}.webp`, svg]]);
  expect(verifiedGeneratedPhoto(`/assets/orba-image-${svgDigest}.webp`, files)).toBe(false);
});

it("disqualifies placeholder-service references by host, including subdomains", () => {
  expect(isPlaceholderImageReference("https://via.placeholder.com/600x800?text=Product+1")).toBe(true);
  expect(isPlaceholderImageReference("//placehold.co/600x800")).toBe(true);
  expect(isPlaceholderImageReference("https://cdn.dummyimage.com/600x800")).toBe(true);
  expect(isPlaceholderImageReference("https://picsum.photos/600/800")).toBe(true);
  expect(isPlaceholderImageReference("https://loremflickr.com/600/800/fashion")).toBe(true);
  expect(isPlaceholderImageReference("https://example.com/photos/hero.jpg")).toBe(false);
  expect(isPlaceholderImageReference(`assets/orba-image-${digest}.webp`)).toBe(false);
  expect(isPlaceholderImageReference(undefined)).toBe(false);
});

// Regression fixtures built from the recovered Form & Fold snapshot facts.
it("fails photography verification for via.placeholder.com product images that pass reference resolution", () => {
  const files = new Map([
    ["index.html", page(
      `<img src="https://via.placeholder.com/600x800?text=Product+1" alt="Linen dress">` +
      `<img src="https://via.placeholder.com/600x800?text=Product+2" alt="Cashmere sweater">` +
      `<img src="https://via.placeholder.com/600x800?text=Product+3" alt="Tailored jacket">`)],
    ["style.css", Buffer.from(".gallery { display: grid; }")],
  ]);
  // External references are exempt from local reference resolution...
  expect(validateProjectReferences(files)).toEqual([]);
  // ...but placeholder imagery never qualifies as original photography.
  expect(placeholderPhotographyReferences(files)).toHaveLength(3);
  expect(snapshotHasVerifiedPhotography(files)).toBe(false);
});

it("fails photography verification for an SVG-content file named .jpg without provenance", () => {
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><text x="50%" y="50%">Fashion Photo 1</text></svg>`);
  const files = new Map([
    ["index.html", page(`<img src="product1.jpg" alt="Fashion photo">`)],
    ["product1.jpg", svg],
  ]);
  expect(verifiedGeneratedPhoto("/product1.jpg", files)).toBe(false);
  expect(snapshotHasVerifiedPhotography(files)).toBe(false);
});

it("verifies snapshot photography referenced from root and nested pages", () => {
  const files = new Map([
    ["index.html", page(`<img src="assets/orba-image-${digest}.webp" alt="Hero">`)],
    ["pages/about.html", page(`<img src="../assets/orba-image-${digest}.webp" alt="Hero">`)],
    [`assets/orba-image-${digest}.webp`, bytes],
  ]);
  expect(snapshotHasVerifiedPhotography(files)).toBe(true);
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

import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { verifiedGeneratedPhoto } from "./project-visual-review";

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

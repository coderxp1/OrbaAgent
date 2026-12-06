import { expect, it } from "vitest";
import { LANGDOCK_DELIVERY_LIMITS, parseLangdockDelivery } from "./langdock-delivery.js";

const valid = {
  summary: "Built the landing page.",
  files: [
    { path: "index.html", content: "<!doctype html>\n<html><body><img src=\"assets/hero.jpg\" alt=\"Hero\"></body></html>" },
    { path: "pages/about.html", content: "<!doctype html>\n<html><body>About</body></html>" },
  ],
  assets: [{ name: "hero.jpg", sourceUrl: "https://cdn.example.com/hero.jpg" }],
  notes: "",
};

it("accepts a complete delivery within the contract bounds", () => {
  const delivery = parseLangdockDelivery(valid);
  expect(delivery.files).toHaveLength(2);
  expect(delivery.assets).toEqual([{ name: "hero.jpg", sourceUrl: "https://cdn.example.com/hero.jpg" }]);
});

it("rejects path escapes, absolute paths and direct assets/ writes as a whole", () => {
  for (const path of ["../secret.txt", "pages/../../secret.txt", "/etc/passwd", "assets/hero.jpg", "assets", "a\\b.txt", ".git/config"]) {
    expect(() => parseLangdockDelivery({ ...valid, files: [{ path, content: "x" }] }), path)
      .toThrow("LANGDOCK_DELIVERY_INVALID_PATH");
  }
});

it("rejects oversized files, oversized totals and too many files", () => {
  const big = "x".repeat(LANGDOCK_DELIVERY_LIMITS.maxFileBytes + 1);
  expect(() => parseLangdockDelivery({ ...valid, files: [{ path: "a.txt", content: big }] }))
    .toThrow("LANGDOCK_DELIVERY_TOO_LARGE");
  const chunk = "x".repeat(LANGDOCK_DELIVERY_LIMITS.maxFileBytes);
  const files = Array.from({ length: 17 }, (_, i) => ({ path: `f${i}.txt`, content: chunk }));
  expect(() => parseLangdockDelivery({ ...valid, files })).toThrow("LANGDOCK_DELIVERY_TOO_LARGE");
  const many = Array.from({ length: LANGDOCK_DELIVERY_LIMITS.maxFiles + 1 }, (_, i) => ({ path: `f${i}.txt`, content: "x" }));
  expect(() => parseLangdockDelivery({ ...valid, files: many })).toThrow("LANGDOCK_DELIVERY_TOO_LARGE");
});

it("rejects duplicate paths, duplicate asset names and non-https or credentialed asset URLs", () => {
  expect(() => parseLangdockDelivery({
    ...valid,
    files: [{ path: "a.txt", content: "1" }, { path: "a.txt", content: "2" }],
  })).toThrow("LANGDOCK_DELIVERY_INVALID");
  expect(() => parseLangdockDelivery({
    ...valid,
    assets: [
      { name: "hero.jpg", sourceUrl: "https://cdn.example.com/a.jpg" },
      { name: "HERO.jpg", sourceUrl: "https://cdn.example.com/b.jpg" },
    ],
  })).toThrow("LANGDOCK_DELIVERY_INVALID_ASSET");
  for (const sourceUrl of ["http://cdn.example.com/a.jpg", "https://user:pass@cdn.example.com/a.jpg", "not a url"]) {
    expect(() => parseLangdockDelivery({ ...valid, assets: [{ name: "a.jpg", sourceUrl }] }), sourceUrl)
      .toThrow("LANGDOCK_DELIVERY_INVALID_ASSET");
  }
});

it("rejects unknown keys and malformed shapes", () => {
  expect(() => parseLangdockDelivery({ ...valid, extra: true })).toThrow("LANGDOCK_DELIVERY_INVALID");
  expect(() => parseLangdockDelivery({ ...valid, files: [{ path: "a.txt", content: "x", mode: "w" }] }))
    .toThrow("LANGDOCK_DELIVERY_INVALID");
  expect(() => parseLangdockDelivery(null)).toThrow("LANGDOCK_DELIVERY_INVALID");
  expect(() => parseLangdockDelivery("delivery")).toThrow("LANGDOCK_DELIVERY_INVALID");
});

it("enforces the assets-only variant for the visual route", () => {
  expect(() => parseLangdockDelivery(valid, { assetsOnly: true })).toThrow("LANGDOCK_DELIVERY_INVALID");
  const delivery = parseLangdockDelivery({ ...valid, files: [] }, { assetsOnly: true });
  expect(delivery.files).toEqual([]);
  expect(delivery.assets).toHaveLength(1);
});

import { describe, expect, it } from "vitest";
import { inferContentType, resolveByteRange } from "./media";

describe("inferContentType", () => {
  it("types .avif as image/avif", () => {
    expect(inferContentType("photo.avif")).toBe("image/avif");
    expect(inferContentType("PHOTO.AVIF")).toBe("image/avif");
  });

  it("keeps the existing mappings intact", () => {
    expect(inferContentType("a.png")).toBe("image/png");
    expect(inferContentType("a.jpg")).toBe("image/jpeg");
    expect(inferContentType("a.webp")).toBe("image/webp");
    expect(inferContentType("a.mp4")).toBe("video/mp4");
    expect(inferContentType("a.webm")).toBe("video/webm");
    expect(inferContentType("a.bin")).toBe("application/octet-stream");
  });
});

describe("resolveByteRange", () => {
  const SIZE = 100;

  it("ignores a missing or empty header", () => {
    expect(resolveByteRange(null, SIZE)).toEqual({ kind: "ignore" });
    expect(resolveByteRange(undefined, SIZE)).toEqual({ kind: "ignore" });
    expect(resolveByteRange("", SIZE)).toEqual({ kind: "ignore" });
  });

  it("resolves a mid-file range", () => {
    expect(resolveByteRange("bytes=10-19", SIZE)).toEqual({ kind: "range", start: 10, end: 19 });
  });

  it("resolves a range from offset 0", () => {
    expect(resolveByteRange("bytes=0-9", SIZE)).toEqual({ kind: "range", start: 0, end: 9 });
    expect(resolveByteRange("bytes=0-", SIZE)).toEqual({ kind: "range", start: 0, end: 99 });
  });

  it("resolves an open-ended range to the end of the body", () => {
    expect(resolveByteRange("bytes=90-", SIZE)).toEqual({ kind: "range", start: 90, end: 99 });
  });

  it("resolves a suffix range", () => {
    expect(resolveByteRange("bytes=-15", SIZE)).toEqual({ kind: "range", start: 85, end: 99 });
  });

  it("clamps a suffix longer than the body to the whole body", () => {
    expect(resolveByteRange("bytes=-250", SIZE)).toEqual({ kind: "range", start: 0, end: 99 });
  });

  it("clamps an end beyond the body", () => {
    expect(resolveByteRange("bytes=95-500", SIZE)).toEqual({ kind: "range", start: 95, end: 99 });
  });

  it("reports a start at or beyond the body as unsatisfiable", () => {
    expect(resolveByteRange("bytes=100-", SIZE)).toEqual({ kind: "unsatisfiable" });
    expect(resolveByteRange("bytes=150-200", SIZE)).toEqual({ kind: "unsatisfiable" });
  });

  it("reports a zero suffix as unsatisfiable", () => {
    expect(resolveByteRange("bytes=-0", SIZE)).toEqual({ kind: "unsatisfiable" });
  });

  it("reports any range against an empty body as unsatisfiable", () => {
    expect(resolveByteRange("bytes=0-", 0)).toEqual({ kind: "unsatisfiable" });
    expect(resolveByteRange("bytes=-5", 0)).toEqual({ kind: "unsatisfiable" });
  });

  it("ignores multi-ranges, foreign units and malformed values", () => {
    expect(resolveByteRange("bytes=0-9,20-29", SIZE)).toEqual({ kind: "ignore" });
    expect(resolveByteRange("items=0-9", SIZE)).toEqual({ kind: "ignore" });
    expect(resolveByteRange("bytes=abc-def", SIZE)).toEqual({ kind: "ignore" });
    expect(resolveByteRange("bytes=-", SIZE)).toEqual({ kind: "ignore" });
    expect(resolveByteRange("bytes=50-40", SIZE)).toEqual({ kind: "ignore" });
  });
});

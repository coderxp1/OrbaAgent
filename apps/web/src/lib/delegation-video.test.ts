import { describe, expect, it } from "vitest";
import { videoUrlsInRunOutput } from "./delegation";

describe("videoUrlsInRunOutput", () => {
  it("extracts mp4 URLs from summaries and tool results, deduped and capped", () => {
    const urls = videoUrlsInRunOutput([
      'Render complete: https://cdn.heygen.com/videos/abc/hero.mp4?sig=xyz ready.',
      '{"video_url":"https://cdn.heygen.com/videos/abc/hero.mp4?sig=xyz"}',
      "no video here, just an image https://x.test/poster.png",
      "second https://cdn.test/b.mp4",
    ]);
    expect(urls).toEqual([
      "https://cdn.heygen.com/videos/abc/hero.mp4?sig=xyz",
      "https://cdn.test/b.mp4",
    ]);
  });
  it("also extracts webm and mov URLs", () => {
    const urls = videoUrlsInRunOutput([
      "clip https://cdn.test/a.webm and https://cdn.test/b.mov?x=1",
    ]);
    expect(urls).toEqual(["https://cdn.test/a.webm", "https://cdn.test/b.mov?x=1"]);
  });
  it("returns nothing for empty or videoless output", () => {
    expect(videoUrlsInRunOutput([undefined, "", "text only"])).toEqual([]);
  });
});

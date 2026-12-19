import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "@orbaagent/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inlineArtifactImages } from "./inlineArtifactImages.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "inline-img-"));
  await mkdir(join(root, "tenant-a", "upload_1"), { recursive: true });
  await writeFile(join(root, "tenant-a", "upload_1", "photo.png"), png);
  await mkdir(join(root, "tenant-b", "upload_9"), { recursive: true });
  await writeFile(join(root, "tenant-b", "upload_9", "secret.png"), png);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("inlineArtifactImages", () => {
  it("inlines same-tenant protected artifacts as data URLs for the provider and keeps the original", async () => {
    const messages: ChatMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "turn this photo into a video" },
          {
            type: "image_url",
            image_url: { url: "https://orbaagent.dev/api/artifacts/tenant-a/upload_1/photo.png" },
          },
        ],
      },
    ];
    const out = await inlineArtifactImages(messages, { tenantId: "tenant-a", uploadDir: root });
    const part = (out[0].content as Array<{ type: string; image_url?: { url: string } }>)[1];
    expect(part.type).toBe("image_url");
    expect(part.image_url?.url).toBe(`data:image/png;base64,${png.toString("base64")}`);
    expect(JSON.stringify(out)).not.toContain("/api/artifacts/");
    // Original request still carries the artifact link for the intent router and tools.
    expect(JSON.stringify(messages)).toContain("/api/artifacts/tenant-a/upload_1/photo.png");
  });

  it("never reads or forwards another tenant's artifact", async () => {
    const out = await inlineArtifactImages(
      [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: "/api/artifacts/tenant-b/upload_9/secret.png" },
            },
          ],
        },
      ],
      { tenantId: "tenant-a", uploadDir: root },
    );
    expect(out[0].content).toEqual([{ type: "text", text: "[attached image unavailable]" }]);
  });

  it("rejects traversal and leaves non-artifact parts untouched", async () => {
    const out = await inlineArtifactImages(
      [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: "/api/artifacts/tenant-a/../tenant-b/upload_9/secret.png" },
            },
            { type: "image_url", image_url: { url: "https://example.com/public.png" } },
            { type: "text", text: "hi" },
          ],
        },
        { role: "assistant", content: "ok" },
      ],
      { tenantId: "tenant-a", uploadDir: root },
    );
    const parts = out[0].content as Array<Record<string, unknown>>;
    expect(parts[0]).toEqual({ type: "text", text: "[attached image unavailable]" });
    expect(parts[1]).toEqual({
      type: "image_url",
      image_url: { url: "https://example.com/public.png" },
    });
    expect(out[1]).toEqual({ role: "assistant", content: "ok" });
  });
});

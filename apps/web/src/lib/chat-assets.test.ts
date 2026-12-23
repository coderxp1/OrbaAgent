import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatAssetName, listChatAssets, orbaVideoFileName, persistChatImage, persistChatMedia, readChatAsset } from "./chat-assets";

const roots: string[] = [];
function env() {
  const root = mkdtempSync(join(tmpdir(), "orba-chat-assets-"));
  roots.push(root);
  return { ORBA_CHAT_ASSETS_DIR: root } as unknown as NodeJS.ProcessEnv;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const identity = { tenantId: "tenant-1", userId: "user-1" };
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

function fetchOf(bytes: Buffer, contentType = "image/png"): typeof fetch {
  return (async () =>
    new Response(new Uint8Array(bytes), {
      status: 200,
      headers: { "content-type": contentType },
    })) as unknown as typeof fetch;
}

describe("chatAssetName", () => {
  it("sanitizes and guarantees an image extension", () => {
    expect(chatAssetName("My Photo!.png")).toBe("My_Photo_.png");
    expect(chatAssetName("hero")).toBe("hero.png");
    expect(chatAssetName("hero", "image/jpeg")).toBe("hero.jpg");
    expect(chatAssetName("a/b/c.webp")).toBe("c.webp");
    expect(chatAssetName(undefined)).toBe("generated.png");
  });
});

describe("persistChatMedia (video)", () => {
  it("stores a finished video under an Orba name and serves it as video/mp4", async () => {
    const testEnv = env();
    const mp4Bytes = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 1, 2, 3]);
    const url = "https://cdn.example/renders/5e847faa-clip.mp4?sig=y";
    const stored = await persistChatMedia({
      identity,
      conversationId: "session_1796828825006",
      url,
      fetchImpl: fetchOf(mp4Bytes, "video/mp4"),
      env: testEnv,
    });
    expect(stored).toMatch(/^orba_[A-Za-z0-9]{6}\.mp4$/);
    expect(stored).toBe(orbaVideoFileName(url, "mp4"));
    // Persisting the same render again lands on the same name (the
    // delivery pass runs more than once per run) — no duplicate file.
    const again = await persistChatMedia({
      identity,
      conversationId: "session_1796828825006",
      url,
      fetchImpl: fetchOf(mp4Bytes, "video/mp4"),
      env: testEnv,
    });
    expect(again).toBe(stored);
    const read = await readChatAsset({
      identity,
      conversationId: "session_1796828825006",
      name: stored!,
      env: testEnv,
    });
    expect(read?.contentType).toBe("video/mp4");
    expect(read?.bytes.equals(mp4Bytes)).toBe(true);
  });
});

describe("persistChatImage + readChatAsset", () => {
  it("round-trips an image for its owner only", async () => {
    const testEnv = env();
    const stored = await persistChatImage({
      identity,
      conversationId: "session_1796819754019",
      name: "lighthouse.png",
      url: "https://signed.example/lighthouse.png?sig=x",
      fetchImpl: fetchOf(pngBytes),
      env: testEnv,
    });
    expect(stored).toBe("lighthouse.png");
    const read = await readChatAsset({ identity, conversationId: "session_1796819754019", name: "lighthouse.png", env: testEnv });
    expect(read?.contentType).toBe("image/png");
    expect(read?.bytes.equals(pngBytes)).toBe(true);
    // Another user cannot read it: their directory is empty.
    const stranger = await readChatAsset({
      identity: { tenantId: "tenant-1", userId: "user-2" },
      conversationId: "session_1796819754019",
      name: "lighthouse.png",
      env: testEnv,
    });
    expect(stranger).toBeUndefined();
  });

  it("keeps both images when a same-name image differs", async () => {
    const testEnv = env();
    const first = await persistChatImage({
      identity, conversationId: "session_1", name: "hero.png",
      url: "https://signed.example/1", fetchImpl: fetchOf(pngBytes), env: testEnv,
    });
    const second = await persistChatImage({
      identity, conversationId: "session_1", name: "hero.png",
      url: "https://signed.example/2", fetchImpl: fetchOf(Buffer.from([9, 9, 9])), env: testEnv,
    });
    expect(first).toBe("hero.png");
    expect(second).toMatch(/^hero-[0-9a-f]{8}\.png$/);
    // Re-persisting identical bytes keeps the original name.
    const again = await persistChatImage({
      identity, conversationId: "session_1", name: "hero.png",
      url: "https://signed.example/1", fetchImpl: fetchOf(pngBytes), env: testEnv,
    });
    expect(again).toBe("hero.png");
  });

  it("refuses non-image responses and traversal names", async () => {
    const testEnv = env();
    const stored = await persistChatImage({
      identity, conversationId: "session_1", name: "x.png",
      url: "https://signed.example/x", fetchImpl: fetchOf(Buffer.from("<html>"), "text/html"), env: testEnv,
    });
    expect(stored).toBeUndefined();
    const traversal = await readChatAsset({
      identity, conversationId: "session_1", name: "../secret.png", env: testEnv,
    });
    expect(traversal).toBeUndefined();
  });

  it("returns undefined when storage is not configured", async () => {
    const stored = await persistChatImage({
      identity, conversationId: "session_1", name: "x.png",
      url: "https://signed.example/x", fetchImpl: fetchOf(pngBytes), env: {} as unknown as NodeJS.ProcessEnv,
    });
    expect(stored).toBeUndefined();
  });
});

describe("listChatAssets (cycle 105)", () => {
  it("lists the conversation's delivered media newest-first with kinds and owner URLs", async () => {
    const e = env();
    const mp4 = Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]);
    await persistChatMedia({ identity, conversationId: "session_1796828825006", url: "https://cdn.example.com/a/clip.mp4", fetchImpl: fetchOf(mp4, "video/mp4"), env: e });
    await persistChatMedia({ identity, conversationId: "session_1796828825006", name: "still.png", url: "https://cdn.example.com/a/still", fetchImpl: fetchOf(pngBytes), env: e });
    const media = await listChatAssets({ identity, conversationId: "session_1796828825006", env: e });
    expect(media).toHaveLength(2);
    expect(media.map((m) => m.kind).sort()).toEqual(["image", "video"]);
    const video = media.find((m) => m.kind === "video")!;
    expect(video.name).toMatch(/^orba_[A-Za-z0-9]{6}\.mp4$/);
    expect(video.url).toContain("/api/chat/asset?");
    expect(video.url).toContain(`n=${video.name}`);
    // Another owner sees nothing of this conversation.
    expect(await listChatAssets({ identity: { tenantId: "t2", userId: "u2" }, conversationId: "session_1796828825006", env: e })).toEqual([]);
  });
});

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HeyGenStatusError,
  type HeyGenStatusTransport,
  createHeyGenStatusClient,
  heygenStatusAuthorization,
} from "./heygen-status-client";

const readTools = [{ name: "get_video_agent_session" }, { name: "get_video" }];

function fakeTransport(
  reply: { isError?: boolean; text?: string; structuredContent?: Record<string, unknown> },
  advertised: Array<{ name: string }> = [
    ...readTools,
    { name: "create_video_agent" },
    { name: "create_video_from_avatar" },
  ],
) {
  const transport: HeyGenStatusTransport = {
    listTools: vi.fn(async () => advertised),
    callTool: vi.fn(async () => ({
      isError: reply.isError ?? false,
      content: [{ type: "text", text: reply.text ?? "" }],
      ...(reply.structuredContent ? { structuredContent: reply.structuredContent } : {}),
    })),
    disconnect: vi.fn(async () => {}),
  };
  return transport;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("HeyGen status client allowlist", () => {
  it.each([
    "create_video_agent",
    "create_video_from_avatar",
    "create_video_from_avatar_v2",
    "upload_asset",
    "heygen_video_generate",
    "list_videos",
  ])("rejects %s before any network call", async (name) => {
    const createTransport = vi.fn(async () => {
      throw new Error("transport must not be constructed for a forbidden tool");
    });
    const client = createHeyGenStatusClient(createTransport);
    const error = await client.callReadTool(name, {}).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HeyGenStatusError);
    expect(error).toMatchObject({ code: "HEYGEN_STATUS_TOOL_NOT_PERMITTED" });
    expect(createTransport).not.toHaveBeenCalled();
  });

  it("invokes exactly the named read tool with the provider's argument shape", async () => {
    const transport = fakeTransport({
      text: JSON.stringify({ session_id: "s-1", status: "processing" }),
    });
    const client = createHeyGenStatusClient(async () => transport);
    await expect(client.readSession("s-1")).resolves.toMatchObject({ status: "processing" });
    expect(transport.callTool).toHaveBeenCalledTimes(1);
    expect(transport.callTool).toHaveBeenCalledWith("get_video_agent_session", {
      session_id: "s-1",
    });
    await client.readVideo("v-1").catch(() => undefined);
    expect(transport.callTool).toHaveBeenCalledTimes(2);
    expect(transport.callTool).toHaveBeenLastCalledWith("get_video", { video_id: "v-1" });
    const calledNames = vi.mocked(transport.callTool).mock.calls.map(([name]) => name);
    expect(calledNames).toEqual(["get_video_agent_session", "get_video"]);
  });

  it("does not call a read tool the server does not advertise", async () => {
    const transport = fakeTransport({ text: "{}" }, [{ name: "get_video_agent_session" }]);
    const client = createHeyGenStatusClient(async () => transport);
    const error = await client.readVideo("v-1").catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "HEYGEN_STATUS_TOOL_UNAVAILABLE" });
    expect(transport.callTool).not.toHaveBeenCalled();
  });
});

describe("HeyGen status client reply handling", () => {
  it("unwraps a data envelope", async () => {
    const transport = fakeTransport({
      text: JSON.stringify({ data: { video_id: "v-2", status: "completed" } }),
    });
    const client = createHeyGenStatusClient(async () => transport);
    await expect(client.readVideo("v-2")).resolves.toMatchObject({
      video_id: "v-2",
      status: "completed",
    });
  });

  it("prefers structured content over text", async () => {
    const transport = fakeTransport({
      text: "not json",
      structuredContent: { session_id: "s-9", status: "pending" },
    });
    const client = createHeyGenStatusClient(async () => transport);
    await expect(client.readSession("s-9")).resolves.toMatchObject({ status: "pending" });
  });

  it("surfaces the provider error code from an error payload", async () => {
    const transport = fakeTransport({
      text: JSON.stringify({
        error_code: "heygen_quota_exceeded",
        error_message: "Quota exhausted",
      }),
    });
    const client = createHeyGenStatusClient(async () => transport);
    const error = await client.readVideo("v-3").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HeyGenStatusError);
    expect(error).toMatchObject({ code: "heygen_quota_exceeded", message: "Quota exhausted" });
  });

  it("maps a bare tool error to the lookup failure code", async () => {
    const transport = fakeTransport({ isError: true, text: "upstream exploded" });
    const client = createHeyGenStatusClient(async () => transport);
    const error = await client.readSession("s-2").catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "HEYGEN_STATUS_LOOKUP_FAILED" });
  });

  it("throws unverified for an unparseable reply", async () => {
    const transport = fakeTransport({ text: "The video is still rendering." });
    const client = createHeyGenStatusClient(async () => transport);
    const error = await client.readVideo("v-4").catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "HEYGEN_STATUS_UNVERIFIED" });
  });
});

describe("heygenStatusAuthorization", () => {
  it("rejects when the key file is not configured", async () => {
    vi.stubEnv("ORBA_HEYGEN_STATUS_KEY_FILE", "");
    await expect(heygenStatusAuthorization()).rejects.toThrow("HeyGen status key unavailable");
  });

  it("rejects a relative key file path", async () => {
    vi.stubEnv("ORBA_HEYGEN_STATUS_KEY_FILE", "relative/key");
    await expect(heygenStatusAuthorization()).rejects.toThrow("HeyGen status key unavailable");
  });

  it("reads a mode-0400 key file and rejects looser permissions", async () => {
    const directory = mkdtempSync(join(tmpdir(), "orba-heygen-key-"));
    const path = join(directory, "key");
    try {
      writeFileSync(path, "status-key-fixture-1234\n");
      chmodSync(path, 0o600);
      vi.stubEnv("ORBA_HEYGEN_STATUS_KEY_FILE", path);
      await expect(heygenStatusAuthorization()).rejects.toThrow(
        "HeyGen status key permissions are invalid",
      );
      chmodSync(path, 0o400);
      await expect(heygenStatusAuthorization()).resolves.toBe("Bearer status-key-fixture-1234");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

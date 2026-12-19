import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ dns: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ resolve4: mocks.dns }));
vi.mock("node:https", () => ({ request: mocks.request }));
import { createPublicHttpsPost } from "./http.js";
const endpoint = "https://mcp.example.com/mcp";
function response(status: number, type: string, chunks: string[], end = true) {
  const req = Object.assign(new EventEmitter(), { destroy: vi.fn(), end: vi.fn() });
  mocks.request.mockImplementation((_url, options, callback) => {
    expect(options.family).toBe(4);
    expect(options.agent).toBe(false);
    const lookup = vi.fn();
    options.lookup("ignored", {}, lookup);
    expect(lookup).toHaveBeenCalledWith(null, "1.1.1.1", 4);
    req.end.mockImplementation(() =>
      queueMicrotask(() => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: status,
          headers: { "content-type": type },
          setEncoding: vi.fn(),
        });
        callback(res);
        for (const chunk of chunks) res.emit("data", chunk);
        if (end) res.emit("end");
      }),
    );
    return req;
  });
  return req;
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.dns.mockResolvedValue(["1.1.1.1"]);
});
describe("bounded HTTPS transport", () => {
  it("parses a JSON response using pinned public DNS", async () => {
    response(200, "application/json", ['{"ok":true}']);
    expect((await createPublicHttpsPost([endpoint])(endpoint, {}, "{}")).body).toEqual({
      ok: true,
    });
  });
  it("handles SSE CRLF split across chunks without awaiting stream closure", async () => {
    const req = response(
      200,
      "text/event-stream",
      [
        ": heartbeat\r",
        "\n\r",
        '\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\r',
        "\n\r",
        "\n",
      ],
      false,
    );
    const reply = await createPublicHttpsPost([endpoint], 100)(endpoint, {}, "{}", 7);
    expect(reply.body).toHaveProperty("result.ok", true);
    expect(req.destroy).toHaveBeenCalled();
  });
  it("rejects redirects instead of forwarding credentials", async () => {
    response(302, "text/html", ["secret-body"]);
    await expect(
      createPublicHttpsPost([endpoint])(endpoint, { Authorization: "secret" }, "{}"),
    ).rejects.toThrow("HTTP_302");
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
  it("rejects mixed public/private DNS before opening a connection", async () => {
    mocks.dns.mockResolvedValue(["1.1.1.1", "169.254.169.254"]);
    await expect(createPublicHttpsPost([endpoint])(endpoint, {}, "{}")).rejects.toThrow(
      "PRIVATE_DESTINATION_BLOCKED",
    );
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("bounds response size", async () => {
    response(200, "application/json", [JSON.stringify("a".repeat(200))]);
    await expect(createPublicHttpsPost([endpoint], 100, 100)(endpoint, {}, "{}")).rejects.toThrow(
      "RESPONSE_TOO_LARGE",
    );
  });
  it("bounds unclosed streams", async () => {
    response(200, "text/event-stream", [":keepalive\n\n"], false);
    await expect(createPublicHttpsPost([endpoint], 10)(endpoint, {}, "{}", 1)).rejects.toThrow(
      "TRANSPORT_TIMEOUT",
    );
  });
  it("bounds DNS resolution and performs no retry", async () => {
    mocks.dns.mockImplementation(() => new Promise(() => {}));
    await expect(createPublicHttpsPost([endpoint], 10)(endpoint, {}, "{}")).rejects.toThrow(
      "DNS_FAILED",
    );
    expect(mocks.dns).toHaveBeenCalledTimes(1);
  });
});

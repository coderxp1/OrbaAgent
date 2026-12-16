import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * SSRF containment for persistChatMedia's DEFAULT download path (the
 * one production callers use — no fetchImpl seam). The transport is a
 * scripted fake: node:dns/promises resolve4 answers from a table and
 * node:https request serves per-host scripted responses, recording
 * every connection the code attempts and the address the DNS-pinning
 * lookup override hands to the socket. A test can therefore prove not
 * just that storage refused a destination, but that no connection to
 * it was ever attempted.
 */
const harness = vi.hoisted(() => ({
  dnsAnswers: new Map<string, string[]>(),
  routes: new Map<string, { status: number; headers?: Record<string, string>; body?: Buffer }>(),
  requests: [] as Array<{ url: string; pinnedAddress?: string }>,
}));

vi.mock("node:dns/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...original,
    resolve4: async (hostname: string) => {
      const answers = harness.dnsAnswers.get(hostname);
      if (!answers) {
        const error = new Error(`getaddrinfo ENOTFOUND ${hostname}`) as Error & { code?: string };
        error.code = "ENOTFOUND";
        throw error;
      }
      return [...answers];
    },
  };
});

vi.mock("node:https", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:https")>();
  return {
    ...original,
    request: (url: URL, options: Record<string, unknown>, callback: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & {
        end: () => void;
        destroy: () => void;
      };
      req.destroy = () => undefined;
      req.end = () => {
        let pinnedAddress: string | undefined;
        const lookup = options.lookup as
          | ((host: string, opts: unknown, cb: (e: unknown, a: string, f: number) => void) => void)
          | undefined;
        if (typeof lookup === "function") {
          lookup(url.hostname, {}, (_error, address) => {
            pinnedAddress = address;
          });
        }
        harness.requests.push({ url: url.toString(), pinnedAddress });
        const route = harness.routes.get(url.hostname);
        queueMicrotask(() => {
          if (!route) {
            req.emit("error", new Error(`no scripted route for ${url.hostname}`));
            return;
          }
          const res = new EventEmitter() as EventEmitter & {
            statusCode: number;
            headers: Record<string, string>;
          };
          res.statusCode = route.status;
          res.headers = route.headers ?? {};
          callback(res);
          if (route.status >= 200 && route.status < 300) {
            queueMicrotask(() => {
              if (route.body) res.emit("data", route.body);
              res.emit("end");
            });
          }
        });
      };
      return req;
    },
  };
});

import { persistChatMedia, readChatAsset } from "./chat-assets";
import { downloadPublicHttps } from "./media-jobs/langdock-video-ingest";

const roots: string[] = [];
function env() {
  const root = mkdtempSync(join(tmpdir(), "orba-chat-assets-sec-"));
  roots.push(root);
  return { ORBA_CHAT_ASSETS_DIR: root } as unknown as NodeJS.ProcessEnv;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  harness.dnsAnswers.clear();
  harness.routes.clear();
  harness.requests.length = 0;
});

const identity = { tenantId: "tenant-1", userId: "user-1" };
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const PUBLIC_A = "93.184.216.34";
const PUBLIC_B = "93.184.216.35";

describe("persistChatMedia default download — destination hygiene", () => {
  it("refuses a hostname that resolves to a private address, before any connection", async () => {
    harness.dnsAnswers.set("internal.example.test", ["10.0.0.5"]);
    const stored = await persistChatMedia({
      identity,
      conversationId: "session_1",
      url: "https://internal.example.test/x.png",
      env: env(),
    });
    expect(stored).toBeUndefined();
    expect(harness.requests).toEqual([]);
  });

  it("refuses a mixed answer set (one public, one private), before any connection", async () => {
    harness.dnsAnswers.set("mixed.example.test", [PUBLIC_A, "192.168.0.1"]);
    const stored = await persistChatMedia({
      identity,
      conversationId: "session_1",
      url: "https://mixed.example.test/x.png",
      env: env(),
    });
    expect(stored).toBeUndefined();
    expect(harness.requests).toEqual([]);
  });

  it("refuses the cloud metadata address given as a literal IP", async () => {
    const stored = await persistChatMedia({
      identity,
      conversationId: "session_1",
      url: "https://169.254.169.254/latest/meta-data/x.png",
      env: env(),
    });
    expect(stored).toBeUndefined();
    expect(harness.requests).toEqual([]);
  });

  it("refuses a plain-HTTP source URL without connecting", async () => {
    harness.dnsAnswers.set("media.example.test", [PUBLIC_A]);
    const stored = await persistChatMedia({
      identity,
      conversationId: "session_1",
      url: "http://media.example.test/x.png",
      env: env(),
    });
    expect(stored).toBeUndefined();
    expect(harness.requests).toEqual([]);
  });
});

describe("persistChatMedia default download — redirect handling", () => {
  it("refuses a redirect to the metadata address over http; the target is never requested", async () => {
    harness.dnsAnswers.set("media.example.test", [PUBLIC_A]);
    harness.routes.set("media.example.test", {
      status: 302,
      headers: { location: "http://169.254.169.254/latest/meta-data" },
    });
    const stored = await persistChatMedia({
      identity,
      conversationId: "session_1",
      url: "https://media.example.test/x.png",
      env: env(),
    });
    expect(stored).toBeUndefined();
    expect(harness.requests.map((r) => r.url)).toEqual(["https://media.example.test/x.png"]);
  });

  it("refuses a redirect to a loopback HTTPS address; the target is never requested", async () => {
    harness.dnsAnswers.set("media.example.test", [PUBLIC_A]);
    harness.routes.set("media.example.test", {
      status: 302,
      headers: { location: "https://127.0.0.1/admin.png" },
    });
    const stored = await persistChatMedia({
      identity,
      conversationId: "session_1",
      url: "https://media.example.test/x.png",
      env: env(),
    });
    expect(stored).toBeUndefined();
    expect(harness.requests.map((r) => r.url)).toEqual(["https://media.example.test/x.png"]);
  });

  it("refuses a redirect whose target hostname resolves to a private address", async () => {
    harness.dnsAnswers.set("media.example.test", [PUBLIC_A]);
    harness.dnsAnswers.set("sneaky.example.test", ["172.16.0.9"]);
    harness.routes.set("media.example.test", {
      status: 302,
      headers: { location: "https://sneaky.example.test/x.png" },
    });
    const stored = await persistChatMedia({
      identity,
      conversationId: "session_1",
      url: "https://media.example.test/x.png",
      env: env(),
    });
    expect(stored).toBeUndefined();
    expect(harness.requests.map((r) => r.url)).toEqual(["https://media.example.test/x.png"]);
  });

  it("follows a redirect to another public HTTPS host, re-validating and pinning the second hop", async () => {
    harness.dnsAnswers.set("media.example.test", [PUBLIC_A]);
    harness.dnsAnswers.set("edge.example.test", [PUBLIC_B]);
    harness.routes.set("media.example.test", {
      status: 302,
      headers: { location: "https://edge.example.test/img.png" },
    });
    harness.routes.set("edge.example.test", {
      status: 200,
      headers: { "content-type": "image/png" },
      body: pngBytes,
    });
    const testEnv = env();
    const stored = await persistChatMedia({
      identity,
      conversationId: "session_1",
      url: "https://media.example.test/start.png",
      env: testEnv,
    });
    expect(stored).toBe("start.png");
    expect(harness.requests).toHaveLength(2);
    expect(harness.requests[0]).toMatchObject({
      url: "https://media.example.test/start.png",
      pinnedAddress: PUBLIC_A,
    });
    expect(harness.requests[1]).toMatchObject({
      url: "https://edge.example.test/img.png",
      pinnedAddress: PUBLIC_B,
    });
    const read = await readChatAsset({
      identity,
      conversationId: "session_1",
      name: "start.png",
      env: testEnv,
    });
    expect(read?.bytes.equals(pngBytes)).toBe(true);
  });

  it("refuses a redirect chain longer than the bound, even when every hop is public", async () => {
    const hosts = [
      "h0.example.test",
      "h1.example.test",
      "h2.example.test",
      "h3.example.test",
      "h4.example.test",
    ];
    hosts.forEach((host, index) => {
      harness.dnsAnswers.set(host, [`93.184.216.${40 + index}`]);
      if (index < hosts.length - 1) {
        harness.routes.set(host, {
          status: 302,
          headers: { location: `https://${hosts[index + 1]}/x.png` },
        });
      }
    });
    const stored = await persistChatMedia({
      identity,
      conversationId: "session_1",
      url: "https://h0.example.test/x.png",
      env: env(),
    });
    expect(stored).toBeUndefined();
    // Initial request + the bounded number of followed hops.
    expect(harness.requests).toHaveLength(4);
  });
});

describe("persistChatMedia default download — legitimate media and failure semantics", () => {
  it("persists a normal public media URL end to end", async () => {
    harness.dnsAnswers.set("cdn.example.test", [PUBLIC_A]);
    harness.routes.set("cdn.example.test", {
      status: 200,
      headers: { "content-type": "image/png" },
      body: pngBytes,
    });
    const testEnv = env();
    const stored = await persistChatMedia({
      identity,
      conversationId: "session_1",
      name: "hero.png",
      url: "https://cdn.example.test/hero.png?sig=y",
      env: testEnv,
    });
    expect(stored).toBe("hero.png");
    const read = await readChatAsset({
      identity,
      conversationId: "session_1",
      name: "hero.png",
      env: testEnv,
    });
    expect(read?.contentType).toBe("image/png");
    expect(read?.bytes.equals(pngBytes)).toBe(true);
  });

  it("resolves undefined (never throws) on a 404, a non-media content type, and an oversize body", async () => {
    harness.dnsAnswers.set("cdn.example.test", [PUBLIC_A]);
    harness.routes.set("cdn.example.test", { status: 404, headers: {} });
    await expect(
      persistChatMedia({
        identity,
        conversationId: "session_1",
        url: "https://cdn.example.test/missing.png",
        env: env(),
      }),
    ).resolves.toBeUndefined();

    harness.routes.set("cdn.example.test", {
      status: 200,
      headers: { "content-type": "text/html" },
      body: Buffer.from("<html>"),
    });
    await expect(
      persistChatMedia({
        identity,
        conversationId: "session_1",
        url: "https://cdn.example.test/page.png",
        env: env(),
      }),
    ).resolves.toBeUndefined();

    harness.routes.set("cdn.example.test", {
      status: 200,
      headers: { "content-type": "image/png" },
      body: Buffer.alloc(25 * 1024 * 1024 + 1),
    });
    await expect(
      persistChatMedia({
        identity,
        conversationId: "session_1",
        url: "https://cdn.example.test/huge.png",
        env: env(),
      }),
    ).resolves.toBeUndefined();
  });
});

describe("persistChatMedia failure logging", () => {
  it("logs the downloader's error code and media kind, and no part of the URL, when a download is refused", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      harness.dnsAnswers.set("internal.example.test", ["10.0.0.5"]);
      const stored = await persistChatMedia({
        identity,
        conversationId: "session_1",
        url: "https://internal.example.test/secret-path.png?sig=zzz",
        env: env(),
      });
      expect(stored).toBeUndefined();
      expect(harness.requests).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain("PRIVATE_DESTINATION_BLOCKED");
      expect(line).toContain("image");
      expect(line).not.toContain("internal.example.test");
      expect(line).not.toContain("secret-path");
      expect(line).not.toContain("sig=zzz");
    } finally {
      warn.mockRestore();
    }
  });

  it("logs no failure line when a public download succeeds", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      harness.dnsAnswers.set("cdn.example.test", [PUBLIC_A]);
      harness.routes.set("cdn.example.test", {
        status: 200,
        headers: { "content-type": "image/png" },
        body: pngBytes,
      });
      const stored = await persistChatMedia({
        identity,
        conversationId: "session_1",
        url: "https://cdn.example.test/ok.png",
        env: env(),
      });
      expect(stored).toBe("ok.png");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("downloadPublicHttps — ingest behaviour unchanged by the shared refactor", () => {
  it("still refuses a redirect outright (no following) for the ingest callers", async () => {
    harness.dnsAnswers.set("media.example.test", [PUBLIC_A]);
    harness.dnsAnswers.set("edge.example.test", [PUBLIC_B]);
    harness.routes.set("media.example.test", {
      status: 302,
      headers: { location: "https://edge.example.test/v.mp4" },
    });
    harness.routes.set("edge.example.test", {
      status: 200,
      headers: { "content-type": "video/mp4" },
      body: Buffer.from([0, 0, 0, 24]),
    });
    await expect(
      downloadPublicHttps("https://media.example.test/v.mp4", 1024),
    ).rejects.toMatchObject({ code: "HTTP_302" });
    expect(harness.requests.map((r) => r.url)).toEqual(["https://media.example.test/v.mp4"]);
  });
});

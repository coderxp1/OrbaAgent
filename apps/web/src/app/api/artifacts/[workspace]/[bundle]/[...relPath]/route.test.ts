import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET } from "./route";

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const API_KEY = "orba_sk_live_abc";

let baseDir: string;
const savedEnv = { ...process.env };

function ctx(workspace: string, bundle: string, relPath: string[]) {
  return { params: Promise.resolve({ workspace, bundle, relPath }) };
}

function request(auth?: string): Request {
  return new Request("https://orbaagent.dev/api/artifacts/x/y/z.png", {
    headers: auth ? { authorization: auth } : {},
  });
}

function rangeRequest(range: string, auth?: string): Request {
  return new Request("https://orbaagent.dev/api/artifacts/x/y/z.png", {
    headers: { ...(auth ? { authorization: auth } : {}), range },
  });
}

// 100 bytes where byte i holds value i, so slices are self-describing.
const CLIP = Buffer.from(Array.from({ length: 100 }, (_, i) => i));

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), "orba-artifact-"));
  mkdirSync(join(baseDir, "acme", "bundle"), { recursive: true });
  mkdirSync(join(baseDir, "victim", "bundle"), { recursive: true });
  writeFileSync(join(baseDir, "acme", "bundle", "ok.png"), "acme-bytes");
  writeFileSync(join(baseDir, "victim", "bundle", "secret.png"), "victim-bytes");
  writeFileSync(join(baseDir, "acme", "bundle", "clip.mp4"), CLIP);
  writeFileSync(join(baseDir, "acme", "bundle", "photo.avif"), Buffer.from([0x00, 0x00, 0x00, 0x20]));

  process.env.ORBA_UPLOAD_DIR = baseDir;
  process.env.ORBA_TENANT_ID = "";
  process.env.ORBA_API_KEYS = JSON.stringify({
    [digest(API_KEY)]: { tenantId: "acme", userId: "u7" },
  });
});

afterEach(() => {
  rmSync(baseDir, { recursive: true, force: true });
  for (const key of ["ORBA_UPLOAD_DIR", "ORBA_TENANT_ID", "ORBA_API_KEYS", "ORBA_SESSIONS"]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe("GET /api/artifacts/[workspace]/[bundle]/[...relPath]", () => {
  it("serves an artifact to an authenticated caller in its own tenant", async () => {
    const res = await GET(request(`Bearer ${API_KEY}`), ctx("acme", "bundle", ["ok.png"]));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("acme-bytes");
  });

  it("rejects an unauthenticated caller once credentials are configured", async () => {
    const res = await GET(request(), ctx("acme", "bundle", ["ok.png"]));
    expect(res.status).toBe(401);
  });

  it("rejects an invalid credential", async () => {
    const res = await GET(request("Bearer orba_sk_wrong"), ctx("acme", "bundle", ["ok.png"]));
    expect(res.status).toBe(401);
  });

  it("denies cross-tenant artifact access", async () => {
    const res = await GET(request(`Bearer ${API_KEY}`), ctx("victim", "bundle", ["secret.png"]));
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("victim-bytes");
  });

  it("denies cross-tenant access even for an anonymous caller in permissive mode", async () => {
    process.env.ORBA_API_KEYS = "";
    const res = await GET(request(), ctx("victim", "bundle", ["secret.png"]));
    expect(res.status).toBe(403);
  });

  it("still serves the deployment tenant when no credentials are configured", async () => {
    process.env.ORBA_API_KEYS = "";
    process.env.ORBA_TENANT_ID = "acme";
    const res = await GET(request(), ctx("acme", "bundle", ["ok.png"]));
    expect(res.status).toBe(200);
  });

  it("rejects a traversal attempt", async () => {
    const res = await GET(
      request(`Bearer ${API_KEY}`),
      ctx("acme", "bundle", ["..", "..", "victim", "bundle", "secret.png"]),
    );
    expect(res.status).toBe(403);
  });

  it("returns 404 for a missing file in the caller's own tenant", async () => {
    const res = await GET(request(`Bearer ${API_KEY}`), ctx("acme", "bundle", ["nope.png"]));
    expect(res.status).toBe(404);
  });
});

it.each(["file", "bundle", "tenant"])(
  "denies a %s symlink crossing the tenant boundary",
  async (kind) => {
    if (kind === "file")
      symlinkSync(
        join(baseDir, "victim", "bundle", "secret.png"),
        join(baseDir, "acme", "bundle", "link.png"),
      );
    if (kind === "bundle")
      symlinkSync(join(baseDir, "victim", "bundle"), join(baseDir, "acme", "link"));
    if (kind === "tenant") {
      rmSync(join(baseDir, "acme"), { recursive: true });
      symlinkSync(join(baseDir, "victim"), join(baseDir, "acme"));
    }
    const res = await GET(
      request(`Bearer ${API_KEY}`),
      ctx("acme", kind === "bundle" ? "link" : "bundle", [
        kind === "file" ? "link.png" : "secret.png",
      ]),
    );
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("victim-bytes");
  },
);
describe("range requests and media typing", () => {
  it("serves the full body with Accept-Ranges when no Range is sent", async () => {
    const res = await GET(request(`Bearer ${API_KEY}`), ctx("acme", "bundle", ["clip.mp4"]));
    expect(res.status).toBe(200);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-range")).toBeNull();
    expect(res.headers.get("content-length")).toBe("100");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(CLIP);
  });

  it("serves a mid-file range with 206 and Content-Range", async () => {
    const res = await GET(
      rangeRequest("bytes=10-19", `Bearer ${API_KEY}`),
      ctx("acme", "bundle", ["clip.mp4"]),
    );
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 10-19/100");
    expect(res.headers.get("content-length")).toBe("10");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(CLIP.subarray(10, 20));
  });

  it("serves a range from offset 0", async () => {
    const res = await GET(
      rangeRequest("bytes=0-9", `Bearer ${API_KEY}`),
      ctx("acme", "bundle", ["clip.mp4"]),
    );
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 0-9/100");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(CLIP.subarray(0, 10));
  });

  it("serves a suffix range", async () => {
    const res = await GET(
      rangeRequest("bytes=-15", `Bearer ${API_KEY}`),
      ctx("acme", "bundle", ["clip.mp4"]),
    );
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 85-99/100");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(CLIP.subarray(85));
  });

  it("answers 416 with Content-Range */size for an unsatisfiable range", async () => {
    const res = await GET(
      rangeRequest("bytes=100-", `Bearer ${API_KEY}`),
      ctx("acme", "bundle", ["clip.mp4"]),
    );
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */100");
  });

  it("does not serve bytes to an unauthenticated range request", async () => {
    const res = await GET(rangeRequest("bytes=10-19"), ctx("acme", "bundle", ["clip.mp4"]));
    expect(res.status).toBe(401);
  });

  it("types an .avif artifact as image/avif", async () => {
    const res = await GET(request(`Bearer ${API_KEY}`), ctx("acme", "bundle", ["photo.avif"]));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/avif");
  });
});

it("does not cache authenticated artifact bytes after logout", async () => {
  const res = await GET(request(`Bearer ${API_KEY}`), ctx("acme", "bundle", ["ok.png"]));
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength("acme-bytes")));
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

vi.mock("@/lib/auth/guard", () => ({
  authorize: vi.fn(() => null),
  resolveRequestIdentity: vi.fn(),
}));

/**
 * Range support on /api/chat/asset (desktop video seeking) and .avif
 * typing. The route is exercised with the REAL chat-asset storage rooted
 * in a temp dir; only identity resolution is mocked, to a fixed owner.
 */

const identity = { tenantId: "tenant-1", userId: "user-1" };
const CONVERSATION = "conv-1";
// 100 bytes where byte i holds value i, so slices are self-describing.
const CLIP = Buffer.from(Array.from({ length: 100 }, (_, i) => i));

let root: string;
let savedAssetsDir: string | undefined;

function request(name: string, range?: string): Request {
  return new Request(`https://example.test/api/chat/asset?c=${CONVERSATION}&n=${name}`, {
    headers: range ? { range } : {},
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orba-asset-route-"));
  savedAssetsDir = process.env.ORBA_CHAT_ASSETS_DIR;
  process.env.ORBA_CHAT_ASSETS_DIR = root;
  const dir = join(root, identity.tenantId, identity.userId, CONVERSATION);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "clip.mp4"), CLIP);
  writeFileSync(join(dir, "pic.avif"), Buffer.from([0x00, 0x00, 0x00, 0x20]));
  vi.mocked(resolveRequestIdentity).mockResolvedValue({
    identity: { ...identity, authenticated: true },
    mode: "required",
  } as never);
  vi.mocked(authorize).mockReturnValue(null);
});

afterEach(() => {
  if (savedAssetsDir === undefined) delete process.env.ORBA_CHAT_ASSETS_DIR;
  else process.env.ORBA_CHAT_ASSETS_DIR = savedAssetsDir;
  rmSync(root, { recursive: true, force: true });
});

describe("GET /api/chat/asset", () => {
  it("serves the full body with Accept-Ranges when no Range is sent", async () => {
    const res = await GET(request("clip.mp4"));
    expect(res.status).toBe(200);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-range")).toBeNull();
    expect(res.headers.get("content-length")).toBe("100");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(CLIP);
  });

  it("serves a mid-file range with 206 and Content-Range", async () => {
    const res = await GET(request("clip.mp4", "bytes=10-19"));
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 10-19/100");
    expect(res.headers.get("content-length")).toBe("10");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(CLIP.subarray(10, 20));
  });

  it("serves a range from offset 0", async () => {
    const res = await GET(request("clip.mp4", "bytes=0-9"));
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 0-9/100");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(CLIP.subarray(0, 10));
  });

  it("serves a suffix range", async () => {
    const res = await GET(request("clip.mp4", "bytes=-15"));
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 85-99/100");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(CLIP.subarray(85));
  });

  it("answers 416 with Content-Range */size for an unsatisfiable range", async () => {
    const res = await GET(request("clip.mp4", "bytes=100-"));
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */100");
  });

  it("types an .avif asset as image/avif", async () => {
    const res = await GET(request("pic.avif"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/avif");
  });

  it("runs authorization before any range handling", async () => {
    vi.mocked(authorize).mockReturnValue(new Response(null, { status: 401 }));
    const res = await GET(request("clip.mp4", "bytes=10-19"));
    expect(res.status).toBe(401);
  });
});

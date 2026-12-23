import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
import { POST as ingest } from "../internal/media/ingest/route";
import { POST } from "./route";
let root: string;
const secret = "synthetic-ingest-secret-32-characters-long";
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orba-write-boundary-"));
  vi.stubEnv("ORBA_UPLOAD_DIR", root);
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv("ORBA_TENANT_ID", "a");
  vi.stubEnv("ORBA_INTERNAL_INGEST_TOKEN", secret);
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({ [digest("key")]: { tenantId: "a", userId: "alice" } }),
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
function request(bundle = "bundle", name = "file.txt", key = "key", bytes = "hello") {
  const form = new FormData();
  form.append("bundle", bundle);
  form.append("files", new File([bytes], name));
  return new Request("https://orbaagent.dev/api/uploads", {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: form,
  });
}
describe("bounded authenticated exclusive artifact writes", () => {
  it("stores valid files in the authenticated tenant", async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect((await readFile(join(root, "a", "bundle", "file.txt"))).toString()).toBe("hello");
  });
  it.each(["../../victim", "../b", "/tmp/escape", "%2e%2e", "a/b", "a\\b"])(
    "rejects unsafe bundle %s before writing",
    async (bundle) => {
      expect((await POST(request(bundle))).status).toBe(400);
      expect(await readdir(root)).toEqual([]);
    },
  );
  it("authenticates before reading multipart bytes", async () => {
    const req = request("bundle", "file.txt", "bad");
    const spy = vi.spyOn(req.body!, "getReader");
    expect((await POST(req)).status).toBe(401);
    expect(spy).not.toHaveBeenCalled();
  });
  it("refuses overwriting an existing artifact", async () => {
    expect((await POST(request())).status).toBe(200);
    expect((await POST(request("bundle", "file.txt", "key", "replacement"))).status).toBe(409);
    expect((await readFile(join(root, "a", "bundle", "file.txt"))).toString()).toBe("hello");
  });
  it.each(["tenant", "bundle"])("rejects %s symlinks", async (kind) => {
    await mkdir(join(root, "victim"));
    if (kind === "tenant") await symlink(join(root, "victim"), join(root, "a"));
    else {
      await mkdir(join(root, "a"));
      await symlink(join(root, "victim"), join(root, "a", "bundle"));
    }
    expect((await POST(request())).status).toBe(403);
    expect(await readdir(join(root, "victim"))).toEqual([]);
  });
  it("caps streamed bytes even without Content-Length", async () => {
    vi.stubEnv("ORBA_MAX_ARTIFACT_BYTES", "32");
    const req = new Request("https://orbaagent.dev/api/uploads", {
      method: "POST",
      headers: { authorization: "Bearer key", "content-type": "multipart/form-data; boundary=x" },
      body: new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(70000));
          c.close();
        },
      }),
      duplex: "half",
    } as RequestInit & { duplex: string });
    expect((await POST(req)).status).toBe(413);
    expect(await readdir(root)).toEqual([]);
  });
  it("rejects excessive declared size without consuming the body", async () => {
    const req = request();
    req.headers.set("content-length", String(1024 ** 3));
    const spy = vi.spyOn(req.body!, "getReader");
    expect((await POST(req)).status).toBe(413);
    expect(spy).not.toHaveBeenCalled();
  });
  it.each(["short", " padded-secret-xxxxxxxxxxxxxxxxxxxxxxxx "])(
    "rejects invalid configured ingest secret",
    async (value) => {
      vi.stubEnv("ORBA_INTERNAL_INGEST_TOKEN", value);
      const response = await ingest(
        new Request("https://orbaagent.dev/api/internal/media/ingest", {
          method: "POST",
          headers: { authorization: `Bearer ${value.trim()}` },
          body: "invalid",
        }),
      );
      expect(response.status).toBe(503);
    },
  );
  it("prevents worker ingest through a tenant symlink", async () => {
    await mkdir(join(root, "victim"));
    await symlink(join(root, "victim"), join(root, "a"));
    const form = new FormData();
    form.append("workspace", "a");
    form.append("file", new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "image.png"));
    const response = await ingest(
      new Request("https://orbaagent.dev/api/internal/media/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: form,
      }),
    );
    expect(response.status).toBe(403);
    expect(await readdir(join(root, "victim"))).toEqual([]);
  });
});

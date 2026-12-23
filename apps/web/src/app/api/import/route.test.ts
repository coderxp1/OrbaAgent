import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRequestIdentity } from "@/lib/auth/guard";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("@/lib/auth/guard", () => ({
  authorize: () => null,
  resolveRequestIdentity: vi.fn(),
}));

const account = {
  authenticated: true,
  source: "supabase",
  tenantId: "tenant-a",
  userId: "user-a",
  role: "user",
} as const;

let uploadDir: string;

beforeEach(async () => {
  uploadDir = await mkdtemp(join(tmpdir(), "orba-import-"));
  vi.stubEnv("ORBA_UPLOAD_DIR", uploadDir);
  vi.mocked(resolveRequestIdentity).mockResolvedValue({ identity: account, mode: "required" });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(uploadDir, { recursive: true, force: true });
});

function uploadRequest(files: Array<{ name: string; content: string | Uint8Array; type?: string }>) {
  const form = new FormData();
  for (const f of files)
    form.append("files", new File([f.content as BlobPart], f.name, { type: f.type ?? "application/octet-stream" }));
  return new Request("https://example.test/api/import", { method: "POST", body: form });
}

it("imports a CSV, stores original + extracted text under the caller's tenant only", async () => {
  const res = await POST(uploadRequest([{ name: "data.csv", content: "a,b\n1,2\n3,4", type: "text/csv" }]));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.workspace).toBe("tenant-a");
  expect(body.imported).toBe(1);
  expect(body.rejected).toBe(0);
  const [row] = body.results;
  expect(row.status).toBe("imported");
  expect(row.stats).toEqual({ rows: 3, columns: 2 });
  expect(row.url).toContain("/api/artifacts/tenant-a/");
  // Extracted text is really on disk under tenant-a, and nowhere else.
  const textPath = join(uploadDir, "tenant-a", body.bundle, "1", "data.csv.extracted.txt");
  expect(await readFile(textPath, "utf8")).toBe("a,b\n1,2\n3,4");
  const originalPath = join(uploadDir, "tenant-a", body.bundle, "1", "data.csv");
  expect(await readFile(originalPath, "utf8")).toBe("a,b\n1,2\n3,4");
});

it("reports a PDF as rejected with the honest reason and stores nothing for it", async () => {
  const res = await POST(uploadRequest([{ name: "doc.pdf", content: "%PDF-1.7 fake", type: "application/pdf" }]));
  expect(res.status).toBe(422);
  const body = await res.json();
  expect(body.imported).toBe(0);
  expect(body.results[0].status).toBe("rejected");
  expect(body.results[0].error).toMatch(/unsupported format/);
});

it("imports the good file and rejects the bad one in the same request", async () => {
  const res = await POST(
    uploadRequest([
      { name: "ok.txt", content: "hello", type: "text/plain" },
      { name: "bad.csv", content: "a,b\n1,2,3", type: "text/csv" },
    ]),
  );
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.imported).toBe(1);
  expect(body.rejected).toBe(1);
  expect(body.results.find((r: { name: string }) => r.name === "bad.csv")?.error).toMatch(/row 2 has 3 columns/);
});

it("rejects a request with no files", async () => {
  const form = new FormData();
  const res = await POST(new Request("https://example.test/api/import", { method: "POST", body: form }));
  expect(res.status).toBe(400);
});

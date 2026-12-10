import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  EmptySnapshotError,
  SnapshotRefusedError,
  fetchProjectSnapshot,
  snapshotDigest,
  verifySnapshot,
} from "./project-worker-snapshot";
import { dispatchProjectOverSsh } from "./project-worker-ssh";

vi.mock("./project-worker-ssh", () => ({ dispatchProjectOverSsh: vi.fn() }));

it("binds review to the entire source tree independently of worker enumeration order", () => {
  const page=Buffer.from("<h1>Review me</h1>");
  const css=Buffer.from("h1 {color: navy}");
  const first=new Map([["index.html", page],["styles.css",css]]);
  expect(snapshotDigest(first)).toBe(snapshotDigest(new Map([["styles.css",css],["index.html",page]])));
  expect(snapshotDigest(first)).not.toBe(snapshotDigest(new Map([["index.html",page],["styles.css",Buffer.from("h1 {color: red}")]])));
  expect(snapshotDigest(first)).not.toBe(snapshotDigest(new Map([["index.html",page],["other.css",css]])));
});

describe("verifySnapshot", () => {
  const key = Buffer.alloc(32, 7);
  const scope = { tenant: "tenant-a", owner: "user-a", project: "project-a" };

  function signedBody(files: unknown) {
    const body = JSON.stringify({
      requestId: "req-1",
      taskId: scope.project,
      tenantId: scope.tenant,
      dispatchId: "dispatch-1",
      files,
      captures: undefined,
    });
    const signature = createHmac("sha256", key)
      .update("RESULT /v1/project-snapshot\n")
      .update(body)
      .digest("hex");
    return { body, signature };
  }

  it("reports an authentic but empty snapshot as EmptySnapshotError, not a scope failure", () => {
    const { body, signature } = signedBody([]);
    expect(() => verifySnapshot(key, body, signature, scope, "dispatch-1", "req-1")).toThrow(
      EmptySnapshotError,
    );
  });

  it("keeps genuine scope mismatches as scope errors", () => {
    const { body, signature } = signedBody([]);
    expect(() => verifySnapshot(key, body, signature, scope, "dispatch-2", "req-1")).toThrow(
      /Invalid snapshot scope or manifest/,
    );
  });

  it("accepts a snapshot past the old 64 MiB budget, under the shared 128 MiB one", () => {
    // 70 MiB of file content: refused by the old hard-coded web-tier
    // cap even when the worker produced it; the shared budget
    // (projectSnapshotMaxBytes) accepts it. (The base64 body is
    // ~94 MB of JSON — heavy, but this is the exact seam where the
    // build-4 class of failure lived.)
    const bytes = Buffer.alloc(70 * 1024 * 1024, 7);
    const { body, signature } = signedBody([
      {
        path: "hero.png",
        base64: bytes.toString("base64"),
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    ]);
    const result = verifySnapshot(key, body, signature, scope, "dispatch-1", "req-1");
    expect(result.files.get("hero.png")?.length).toBe(70 * 1024 * 1024);
  });

  it("accepts a real file and verifies its hash", () => {
    const bytes = Buffer.from("<h1>Hi</h1>");
    const { body, signature } = signedBody([
      {
        path: "index.html",
        base64: bytes.toString("base64"),
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    ]);
    const result = verifySnapshot(key, body, signature, scope, "dispatch-1", "req-1");
    expect([...result.files.keys()]).toEqual(["index.html"]);
  });
});

describe("fetchProjectSnapshot structured refusals (cycle 111)", () => {
  const scope = { tenant: "tenant-a", owner: "user-a", project: "project-a" };

  function withKeyFile(run: () => Promise<void>) {
    return async () => {
      const root = mkdtempSync(join(tmpdir(), "orba-snapshot-client-"));
      const keyFile = join(root, "worker-key");
      writeFileSync(keyFile, Buffer.alloc(32, 9));
      vi.stubEnv("ORBA_PROJECT_WORKER_KEY_FILE", keyFile);
      try {
        await run();
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    };
  }

  it("surfaces the worker's structured too-large refusal with its numbers", withKeyFile(async () => {
    vi.mocked(dispatchProjectOverSsh).mockResolvedValue(new Response(JSON.stringify({
      error: "snapshot_too_large",
      bytes: 150 * 1024 * 1024,
      budget: 128 * 1024 * 1024,
      largest: [{ path: "assets/hero.png", bytes: 90 * 1024 * 1024 }],
    }), { status: 413 }));
    const failure = await fetchProjectSnapshot(scope, "dispatch-1", new AbortController().signal, false, "/tmp/ssh-config")
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SnapshotRefusedError);
    const refusal = failure as SnapshotRefusedError;
    expect(refusal.code).toBe("snapshot_too_large");
    expect(refusal.status).toBe(413);
    expect(refusal.bytes).toBe(150 * 1024 * 1024);
    expect(refusal.budget).toBe(128 * 1024 * 1024);
    expect(refusal.message).toContain("Snapshot too large");
    expect(refusal.message).toContain("150.0 MB");
    expect(refusal.message).toContain("assets/hero.png");
  }));

  it("keeps the generic message for a refusal that carries no structured reason", withKeyFile(async () => {
    vi.mocked(dispatchProjectOverSsh).mockResolvedValue(new Response(JSON.stringify({
      error: "snapshot_dispatch_is_not_current",
    }), { status: 409 }));
    const failure = await fetchProjectSnapshot(scope, "dispatch-1", new AbortController().signal, false, "/tmp/ssh-config")
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SnapshotRefusedError);
    expect((failure as Error).message).toBe("Snapshot unavailable for this dispatch");
  }));
});

import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EmptySnapshotError, snapshotDigest, verifySnapshot } from "./project-worker-snapshot";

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

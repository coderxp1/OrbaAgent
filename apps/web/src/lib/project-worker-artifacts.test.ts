import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { expect, it } from "vitest";
import { publishProjectSnapshot, readProjectArchive, recordArtifactReview, projectDelivery } from "./project-worker-artifacts";
import { startProjectDispatch } from "./project-worker-state";

it("publishes only completed owned snapshots and preserves the previous archive after failures", () => {
  const root = mkdtempSync(join(tmpdir(), "orba-artifact-"));
  const file = join(root, "state.sqlite");
  const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
  try {
    const dispatch = startProjectDispatch(file, { ...owner, request: "success" });
    const scope = { ...owner, project: dispatch.project };
    const source = new Map([["website/index.html", Buffer.from("<h1>Working version</h1>")]]);
    dispatch.running();
    expect(() => publishProjectSnapshot(file, scope, "success", source)).toThrow();
    dispatch.finish("completed", 0);
    expect(() => publishProjectSnapshot(file, scope, "success",
      new Map([["../index.html", Buffer.from("unsafe")]]))).toThrow();
    expect(() => publishProjectSnapshot(file, { ...scope, owner: "owner-b" }, "success", source)).toThrow();
    const artifact = publishProjectSnapshot(file, scope, "success", source, "manifest-1");
    expect(projectDelivery(file,scope.tenant,scope.owner,owner.conversation)?.versions[0]?.reviewStatus).toBe("pending");
    expect(recordArtifactReview(file,scope,"success","reviewed",{snapshot:"different",reviewId:"review-1"})).toBe(false);
    expect(recordArtifactReview(file,{...scope,owner:"other"},"success","reviewed",{snapshot:"manifest-1",reviewId:"review-1"})).toBe(false);
    expect(recordArtifactReview(file,scope,"success","incomplete")).toBe(true);
    expect(readProjectArchive(file,scope,artifact.id)).toBeDefined();
    expect(recordArtifactReview(file,scope,"success","reviewed",{snapshot:"manifest-1",reviewId:"review-1"})).toBe(true);
    expect(artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
    const failed = startProjectDispatch(file, { ...owner, request: "failure" });
    failed.running();
    failed.finish("interrupted");
    expect(() => publishProjectSnapshot(file, scope, "failure", source)).toThrow();
    expect(readProjectArchive(file, { ...scope, tenant: "tenant-b" }, artifact.id)).toBeUndefined();
    expect(readProjectArchive(file, { ...scope, owner: "owner-b" }, artifact.id)).toBeUndefined();
    expect(readProjectArchive(file, { ...scope, project: "forged" }, artifact.id)).toBeUndefined();
    const archive = readProjectArchive(file, scope, artifact.id);
    expect(archive?.length).toBe(artifact.size);
    expect(Buffer.from(unzipSync(archive!)["website/index.html"]).toString()).toBe("<h1>Working version</h1>");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

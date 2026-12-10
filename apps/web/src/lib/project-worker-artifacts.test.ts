import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { expect, it } from "vitest";
import { ensureArtifactReviewRow, publishProjectSnapshot, readProjectArchive, recordArtifactReview, projectDelivery, projectLatestCompletedDispatch } from "./project-worker-artifacts";
import { openProjectWorkerDatabase, startProjectDispatch } from "./project-worker-state";

const digest = "c".repeat(64);
const imagePath = `assets/orba-image-${digest}.webp`;
const document = (body: string) =>
  Buffer.from(`<!doctype html>\n<html><head><title>t</title></head><body>${body}</body></html>`);

it("refuses publication with an itemized list of unresolved references and publishes once they resolve", () => {
  const root = mkdtempSync(join(tmpdir(), "orba-artifact-refs-"));
  const file = join(root, "state.sqlite");
  const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
  try {
    const first = startProjectDispatch(file, { ...owner, request: "refs-1" });
    const scope = { ...owner, project: first.project };
    first.running();
    first.finish("completed", 0);
    const broken = new Map([
      ["index.html", document(`<img src="${imagePath}"><img src="/orba-image-${digest}.webp">`)],
      ["pages/about.html", document(`<img src="../assets/missing.webp">`)],
    ]);
    let refusal: unknown;
    try {
      publishProjectSnapshot(file, scope, "refs-1", broken);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(Error);
    const message = (refusal as Error).message;
    expect(message).toContain("Project publication refused");
    expect(message).toContain(`index.html: "${imagePath}"`);
    expect(message).toContain(`index.html: "/orba-image-${digest}.webp"`);
    expect(message).toContain(`pages/about.html: "../assets/missing.webp"`);
    expect(projectDelivery(file, scope.tenant, scope.owner, owner.conversation)?.versions).toEqual([]);

    const second = startProjectDispatch(file, { ...owner, request: "refs-2" });
    second.running();
    second.finish("completed", 0);
    const fixed = new Map([
      ["index.html", document(`<img src="${imagePath}">`)],
      ["pages/about.html", document(`<img src="../${imagePath}">`)],
      [imagePath, Buffer.from("webp-bytes")],
    ]);
    const artifact = publishProjectSnapshot(file, scope, "refs-2", fixed);
    const archive = unzipSync(readProjectArchive(file, scope, artifact.id)!);
    expect(Object.keys(archive).sort()).toEqual([imagePath, "index.html", "pages/about.html"].sort());
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("promotes only reviewed revisions to the current preview and keeps failed revisions inspectable", () => {
  const root = mkdtempSync(join(tmpdir(), "orba-artifact-promotion-"));
  const file = join(root, "state.sqlite");
  const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
  const page = (label: string) => new Map([["index.html", Buffer.from(`<h1>${label}</h1>`)]]);
  const publish = (request: string, label: string, manifest: string) => {
    const dispatch = startProjectDispatch(file, { ...owner, request });
    dispatch.running();
    dispatch.finish("completed", 0);
    return publishProjectSnapshot(file, { ...owner, project: dispatch.project }, request, page(label), manifest);
  };
  try {
    const scope = { tenant: owner.tenant, owner: owner.owner };
    const first = publish("promote-1", "First", "manifest-1");
    const project = projectDelivery(file, scope.tenant, scope.owner, owner.conversation)!;
    const projectScope = { ...scope, project: project.project };
    // Published but not yet reviewed: nothing is promoted.
    expect(project.currentPreview).toBeNull();
    expect(project.versions[0]?.current).toBe(false);
    expect(recordArtifactReview(file, projectScope, "promote-1", "reviewed",
      { snapshot: "manifest-1", reviewId: "review-1" })).toBe(true);
    let delivery = projectDelivery(file, scope.tenant, scope.owner, owner.conversation)!;
    expect(delivery.currentPreview).toBe(first.id);
    expect(delivery.versions.find(v => v.id === first.id)?.current).toBe(true);

    // A newer revision that fails review never displaces the promoted
    // preview, and its snapshot and failure stay on its record.
    const second = publish("promote-2", "Second", "manifest-2");
    expect(recordArtifactReview(file, projectScope, "promote-2", "incomplete")).toBe(true);
    delivery = projectDelivery(file, scope.tenant, scope.owner, owner.conversation)!;
    expect(delivery.currentPreview).toBe(first.id);
    const failed = delivery.versions.find(v => v.id === second.id);
    expect(failed?.current).toBe(false);
    expect(failed?.reviewStatus).toBe("incomplete");
    expect(readProjectArchive(file, projectScope, second.id)).toBeDefined();

    // A later revision earns promotion the same way, by a recorded review.
    const third = publish("promote-3", "Third", "manifest-3");
    expect(recordArtifactReview(file, projectScope, "promote-3", "reviewed",
      { snapshot: "manifest-3", reviewId: "review-3" })).toBe(true);
    delivery = projectDelivery(file, scope.tenant, scope.owner, owner.conversation)!;
    expect(delivery.currentPreview).toBe(third.id);
    expect(delivery.versions.find(v => v.id === first.id)?.current).toBe(false);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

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

it("a trailing dispatch that never completed cannot veto publication of the newest verified dispatch", () => {
  const root = mkdtempSync(join(tmpdir(), "orba-artifact-trailing-"));
  const file = join(root, "state.sqlite");
  const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
  const source = new Map([["website/index.html", Buffer.from("<h1>Finished work</h1>")]]);
  try {
    // The 2026-12-10 incident shape: the run's last verified
    // dispatch completed its work, then a final command's result
    // was lost in transport, leaving a NEWER dispatch row in
    // 'interrupted'. Publication of the verified dispatch was
    // refused with "Project artifact publication denied" solely
    // because that row existed.
    const verified = startProjectDispatch(file, { ...owner, request: "verified-work" });
    const scope = { ...owner, project: verified.project };
    verified.running();
    verified.finish("completed", 0);
    const lost = startProjectDispatch(file, { ...owner, request: "lost-result" });
    lost.running();
    lost.finish("interrupted");
    const artifact = publishProjectSnapshot(file, scope, "verified-work", source);
    expect(artifact.id).toBeTruthy();
    expect(projectDelivery(file, scope.tenant, scope.owner, owner.conversation)?.versions[0]?.id)
      .toBe(artifact.id);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("a newer verified dispatch still vetoes publication of an older checkpoint state", () => {
  const root = mkdtempSync(join(tmpdir(), "orba-artifact-currency-"));
  const file = join(root, "state.sqlite");
  const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
  const source = new Map([["website/index.html", Buffer.from("<h1>Older state</h1>")]]);
  try {
    const older = startProjectDispatch(file, { ...owner, request: "older-state" });
    const scope = { ...owner, project: older.project };
    older.running();
    older.finish("completed", 0);
    const newer = startProjectDispatch(file, { ...owner, request: "newer-state" });
    newer.running();
    newer.finish("completed", 0);
    // The currency guard survives the trailing-dispatch fix: an
    // older verified state must never be published over a newer
    // verified one.
    expect(() => publishProjectSnapshot(file, scope, "older-state", source))
      .toThrow("Project artifact publication denied");
    const artifact = publishProjectSnapshot(file, scope, "newer-state", source);
    expect(artifact.id).toBeTruthy();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("the stale-dispatch sweep never falsifies a dispatch inside the longest command lifetime", () => {
  const root = mkdtempSync(join(tmpdir(), "orba-dispatch-sweep-"));
  const file = join(root, "state.sqlite");
  const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
  const backdate = (id: string, ageMs: number) => {
    const db = openProjectWorkerDatabase(file);
    try {
      db.prepare("UPDATE worker_dispatches SET updated=? WHERE id=?").run(Date.now() - ageMs, id);
    } finally { db.close(); }
  };
  const stateOf = (id: string) => {
    const db = openProjectWorkerDatabase(file);
    try {
      return (db.prepare("SELECT state FROM worker_dispatches WHERE id=?").get(id) as { state?: unknown } | undefined)?.state;
    } finally { db.close(); }
  };
  try {
    // A command still executing at two minutes old (installs and
    // builds legitimately run far longer; the lease is 540s) must
    // survive the next dispatch start with its record intact, and
    // its truthful finish must land.
    const long = startProjectDispatch(file, { ...owner, request: "long-1" });
    long.running();
    backdate("long-1", 120_000);
    const next = startProjectDispatch(file, { ...owner, request: "next-2" });
    expect(stateOf("long-1")).toBe("running");
    long.finish("completed", 0);
    expect(stateOf("long-1")).toBe("completed");
    next.running();
    next.finish("completed", 0);

    // A dispatch left 'running' by a web process that died over
    // eleven minutes ago is genuinely orphaned: the sweep still
    // reconciles it so the project is never wedged.
    const orphan = startProjectDispatch(file, { ...owner, request: "orphan-3" });
    orphan.running();
    backdate("orphan-3", 700_000);
    startProjectDispatch(file, { ...owner, request: "sweeper-4" });
    expect(stateOf("orphan-3")).toBe("interrupted");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("reconcile records the truthful terminal state for a dispatch marked interrupted mid-flight", () => {
  const root = mkdtempSync(join(tmpdir(), "orba-dispatch-reconcile-"));
  const file = join(root, "state.sqlite");
  const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
  try {
    const dispatch = startProjectDispatch(file, { ...owner, request: "swept-1" });
    dispatch.running();
    // Simulate the historical falsification: the row was marked
    // 'interrupted' while the worker was still executing the
    // command (its verified exit-0 result then had nowhere to land,
    // and the worker's checkpoint named a dispatch no query saw).
    const db = openProjectWorkerDatabase(file);
    try {
      db.prepare("UPDATE worker_dispatches SET state='interrupted' WHERE id=?").run("swept-1");
    } finally { db.close(); }
    expect(() => dispatch.finish("completed", 0)).toThrow();
    expect(dispatch.reconcile("completed", 0)).toBe(true);
    expect(projectLatestCompletedDispatch(file, owner.tenant, owner.owner, owner.conversation)?.dispatch)
      .toBe("swept-1");
    // A second reconcile has nothing to move: only an 'interrupted'
    // row may be reconciled.
    expect(dispatch.reconcile("completed", 0)).toBe(false);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("ensureArtifactReviewRow re-keys a pending row left by a killed run so the standard review can adopt the version", () => {
  const root = mkdtempSync(join(tmpdir(), "orba-review-rekey-"));
  const file = join(root, "state.sqlite");
  const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
  try {
    const dispatch = startProjectDispatch(file, { ...owner, request: "rekey-1" });
    const scope = { ...owner, project: dispatch.project };
    dispatch.running();
    dispatch.finish("completed", 0);
    const artifact = publishProjectSnapshot(file, scope, "rekey-1", new Map([
      ["index.html", document("<h1>Hi</h1>")],
    ]));
    // The managed path's leftover: a pending review row keyed to a
    // manifest the bridge review cannot match (its run was killed
    // before any verdict). Recording a review against it fails
    // until the row is re-keyed to the artifact's own digest.
    const db = openProjectWorkerDatabase(file);
    try {
      db.prepare("INSERT INTO worker_artifact_reviews VALUES (?,?,'pending',NULL)")
        .run(artifact.id, "managed-manifest");
    } finally { db.close(); }
    expect(recordArtifactReview(file, scope, "rekey-1", "reviewed", { snapshot: "bridge-digest", reviewId: "bridge-run" }))
      .toBe(false);
    expect(ensureArtifactReviewRow(file, scope, artifact.id, "bridge-digest")).toBe(true);
    expect(recordArtifactReview(file, scope, "rekey-1", "reviewed", { snapshot: "bridge-digest", reviewId: "bridge-run" }))
      .toBe(true);
    // A verdict row is never re-keyed.
    expect(ensureArtifactReviewRow(file, scope, artifact.id, "other-digest")).toBe(false);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("projectLatestCompletedDispatch: newest completed dispatch wins over a trailing failed one", () => {
  const root = mkdtempSync(join(tmpdir(), "orba-artifact-latest-"));
  const file = join(root, "state.sqlite");
  const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
  try {
    const first = startProjectDispatch(file, { ...owner, request: "work-1" });
    first.running();
    first.finish("completed", 0);
    const failed = startProjectDispatch(file, { ...owner, request: "housekeeping-2" });
    failed.running();
    failed.finish("completed", 1);
    // The newest dispatch completed with exit 1 (not publishable),
    // and a later dispatch is still running: the newest COMPLETED
    // one is the failed housekeeping dispatch itself — completion,
    // not success, is the anchor criterion; the snapshot reads the
    // workspace as it stands.
    expect(projectLatestCompletedDispatch(file, owner.tenant, owner.owner, owner.conversation))
      .toEqual({ project: first.project, dispatch: "housekeeping-2" });
    const third = startProjectDispatch(file, { ...owner, request: "work-3" });
    third.running();
    third.finish("completed", 0);
    expect(projectLatestCompletedDispatch(file, owner.tenant, owner.owner, owner.conversation)?.dispatch)
      .toBe("work-3");
    expect(projectLatestCompletedDispatch(file, owner.tenant, "someone-else", owner.conversation))
      .toBeUndefined();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

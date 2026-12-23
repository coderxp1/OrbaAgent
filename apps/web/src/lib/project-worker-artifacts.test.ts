import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { ensureArtifactReviewRow, isSensitiveProjectPath, ProjectPublicationRefusalError, publishProjectSnapshot, readProjectArchive, recordArtifactReview, recordProjectDeliveryFailure, recordProjectDispatchDigestAttestation, projectDelivery, projectLatestCompletedDispatch, projectUnpublishedVerifiedDispatch } from "./project-worker-artifacts";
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
    // Cycle 126: pages/about.html is not reachable from the entry
    // here, so it is a working file — its own broken reference is
    // not judged and does not appear in the refusal. (Before the
    // deliverable model the whole snapshot was gated and it did.)
    expect(message).not.toContain("pages/about.html");
    expect(projectDelivery(file, scope.tenant, scope.owner, owner.conversation)?.versions).toEqual([]);

    const second = startProjectDispatch(file, { ...owner, request: "refs-2" });
    second.running();
    second.finish("completed", 0);
    // The entry now links the about page, so it (and the image it
    // references) is part of the deliverable closure.
    const fixed = new Map([
      ["index.html", document(`<img src="${imagePath}"><a href="pages/about.html">About</a>`)],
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

describe("deliverable closure publication (cycle 126)", () => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "orba-artifact-closure-"));
    const file = join(root, "state.sqlite");
    const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
    let counter = 0;
    const publish = (filesMap: Map<string, Buffer>) => {
      counter += 1;
      const request = `closure-${counter}`;
      const dispatch = startProjectDispatch(file, { ...owner, request });
      dispatch.running();
      dispatch.finish("completed", 0);
      const scope = { ...owner, project: dispatch.project };
      return { scope, artifact: publishProjectSnapshot(file, scope, request, filesMap) };
    };
    const attempt = (filesMap: Map<string, Buffer>) => {
      try {
        const { artifact } = publish(filesMap);
        return { artifact, refusal: null as ProjectPublicationRefusalError | null };
      } catch (error) {
        return { artifact: null, refusal: error as ProjectPublicationRefusalError };
      }
    };
    return { root, file, owner, publish, attempt };
  };

  it("publishes a site whose unassembled fragments carry unresolved references, and stores only the closure", () => {
    const { root, file, owner, publish } = setup();
    try {
      const { scope, artifact } = publish(new Map([
        ["index.html", document(`<link rel="stylesheet" href="styles.css"><img src="assets/hero.jpg">`)],
        ["styles.css", Buffer.from(`body { background: url("assets/bg.png"); }`)],
        ["assets/hero.jpg", Buffer.from("hero")],
        ["assets/bg.png", Buffer.from("bg")],
        // Unassembled fragments with references that do not resolve:
        // working files, never judged, never stored.
        ["parts/h03.html", document(`<img src="assets/hero.jpg">`)],
        ["parts/h06.html", document(`<img src="../assets/missing.jpg">`)],
        ["scratch/draft.html", document(`<script src="gone.js"></script>`)],
        ["notes.txt", Buffer.from("working notes")],
      ]));
      // The stored artifact — what the download route returns and
      // the preview serves — contains exactly the closure.
      const archive = unzipSync(readProjectArchive(file, scope, artifact.id)!);
      expect(Object.keys(archive).sort()).toEqual([
        "assets/bg.png",
        "assets/hero.jpg",
        "index.html",
        "styles.css",
      ]);
      expect(projectDelivery(file, scope.tenant, scope.owner, owner.conversation)?.versions).toHaveLength(1);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("gates a fragment once the entry references it, and refuses on its broken reference (class T)", () => {
    const { root, attempt } = setup();
    try {
      const { refusal } = attempt(new Map([
        ["index.html", document(`<a href="parts/h06.html">Section</a>`)],
        ["parts/h06.html", document(`<img src="../assets/missing.jpg">`)],
      ]));
      expect(refusal).toBeInstanceOf(ProjectPublicationRefusalError);
      expect(refusal!.refusalClass).toBe("unresolved-references");
      expect(refusal!.refusalCategory).toBe("T");
      expect(refusal!.problems).toEqual([
        {
          file: "parts/h06.html",
          reference: "../assets/missing.jpg",
          detail: 'Does not resolve to a file in the project (resolved to "assets/missing.jpg").',
        },
      ]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("publishes a legitimate dependency that lives under parts/ when the site references it", () => {
    const { root, file, publish } = setup();
    try {
      const { scope, artifact } = publish(new Map([
        ["index.html", document(`<link rel="stylesheet" href="parts/theme.css"><a href="parts/section.html">Section</a>`)],
        ["parts/theme.css", Buffer.from(`body { color: #123; }`)],
        ["parts/section.html", document(`<p>Section</p>`)],
        ["parts/unused.html", document(`<p>Unused</p>`)],
      ]));
      const archive = unzipSync(readProjectArchive(file, scope, artifact.id)!);
      expect(Object.keys(archive).sort()).toEqual([
        "index.html",
        "parts/section.html",
        "parts/theme.css",
      ]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("traverses <a href> edges across pages: impressum joins the closure and its broken asset refuses", () => {
    const { root, file, publish, attempt } = setup();
    try {
      const { scope, artifact } = publish(new Map([
        ["index.html", document(`<a href="impressum.html">Impressum</a>`)],
        ["impressum.html", document(`<img src="assets/seal.png">`)],
        ["assets/seal.png", Buffer.from("seal")],
      ]));
      const archive = unzipSync(readProjectArchive(file, scope, artifact.id)!);
      expect(Object.keys(archive).sort()).toEqual([
        "assets/seal.png",
        "impressum.html",
        "index.html",
      ]);

      const { refusal } = attempt(new Map([
        ["index.html", document(`<a href="impressum.html">Impressum</a>`)],
        ["impressum.html", document(`<a href="datenschutz.pdf">Datenschutz</a>`)],
      ]));
      expect(refusal).toBeInstanceOf(ProjectPublicationRefusalError);
      expect(refusal!.refusalClass).toBe("unresolved-references");
      expect(refusal!.refusalCategory).toBe("T");
      expect(refusal!.problems.map((p) => `${p.file}: "${p.reference}"`)).toEqual([
        `impressum.html: "datenschutz.pdf"`,
      ]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("refuses a missing dependency in the actual output, class T, with the problem named", () => {
    const { root, attempt } = setup();
    try {
      const { refusal } = attempt(new Map([
        ["index.html", document(`<img src="assets/hero.jpg">`)],
      ]));
      expect(refusal).toBeInstanceOf(ProjectPublicationRefusalError);
      expect(refusal!.refusalClass).toBe("unresolved-references");
      expect(refusal!.refusalCategory).toBe("T");
      expect(refusal!.message).toContain(`index.html: "assets/hero.jpg"`);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("refuses a workspace with no entry page explicitly, class T, without judging the fragments", () => {
    const { root, attempt } = setup();
    try {
      const { refusal } = attempt(new Map([
        ["parts/h03.html", document(`<img src="assets/hero.jpg">`)],
        ["parts/h06.html", document(`<img src="missing.jpg">`)],
        ["styles.css", Buffer.from(`body { color: red; }`)],
      ]));
      expect(refusal).toBeInstanceOf(ProjectPublicationRefusalError);
      expect(refusal!.refusalClass).toBe("no-entry");
      expect(refusal!.refusalCategory).toBe("T");
      expect(refusal!.message).toContain("no entry page (index.html) found in the snapshot");
      // The fragments' own problems are not the refusal's content:
      // there is no deliverable to judge them against.
      expect(refusal!.problems).toEqual([]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("refuses a reachable sensitive file with a class S refusal and stores nothing", () => {
    const { root, file, owner, attempt } = setup();
    try {
      const direct = attempt(new Map([
        ["index.html", document(`<a href=".env">Config</a>`)],
        [".env", Buffer.from("API_KEY=not-a-real-secret")],
      ]));
      expect(direct.refusal).toBeInstanceOf(ProjectPublicationRefusalError);
      expect(direct.refusal!.refusalClass).toBe("sensitive-file");
      expect(direct.refusal!.refusalCategory).toBe("S");
      expect(direct.refusal!.message).toContain('".env"');
      expect(direct.refusal!.problems.map((p) => p.file)).toEqual([".env"]);

      const viaPage = attempt(new Map([
        ["index.html", document(`<a href="pages/about.html">About</a>`)],
        ["pages/about.html", document(`<a href="../credentials.json">Credentials</a>`)],
        ["credentials.json", Buffer.from("{}")],
      ]));
      expect(viaPage.refusal!.refusalClass).toBe("sensitive-file");
      expect(viaPage.refusal!.refusalCategory).toBe("S");
      expect(viaPage.refusal!.problems.map((p) => p.file)).toEqual(["credentials.json"]);

      const scope = { tenant: owner.tenant, owner: owner.owner };
      expect(projectDelivery(file, scope.tenant, scope.owner, owner.conversation)?.versions ?? []).toEqual([]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("publishes fine with an unreferenced sensitive file in the workspace, and keeps it out of the artifact", () => {
    const { root, file, publish } = setup();
    try {
      const { scope, artifact } = publish(new Map([
        ["index.html", document(`<h1>Site</h1>`)],
        [".env", Buffer.from("API_KEY=not-a-real-secret")],
        ["deploy/server-key.pem", Buffer.from("not-a-real-key")],
      ]));
      const archive = unzipSync(readProjectArchive(file, scope, artifact.id)!);
      expect(Object.keys(archive)).toEqual(["index.html"]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("recognizes the sensitive-name vocabulary on basenames", () => {
    for (const path of [
      ".env", "config/.env.local", "certs/server.pem", "keys/id_rsa",
      "keys/id_rsa.pub", "credentials.json", "app/client-secret.txt",
      "a/api.key", "deep/nested/.env",
      // The *secret* glob is a substring match by design: it fails
      // closed on innocent names that merely contain the word, and
      // the loud class S refusal (rename the file) is the accepted
      // cost of never publishing a real secret by accident.
      "pages/secretary.html", "assets/secret-menu.png",
    ])
      expect(isSensitiveProjectPath(path), path).toBe(true);
    for (const path of [
      "index.html", "assets/env-map.png", "styles.css", "pages/office.html",
      "assets/key-visual.jpg", "data/team-guide.html",
    ])
      expect(isSensitiveProjectPath(path), path).toBe(false);
  });
});

describe("anchor targets and build markers at publication (cycle 129)", () => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "orba-artifact-cycle129-"));
    const file = join(root, "state.sqlite");
    const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
    let counter = 0;
    const attempt = (filesMap: Map<string, Buffer>) => {
      counter += 1;
      const request = `cycle129-${counter}`;
      const dispatch = startProjectDispatch(file, { ...owner, request });
      dispatch.running();
      dispatch.finish("completed", 0);
      const scope = { ...owner, project: dispatch.project };
      try {
        return { artifact: publishProjectSnapshot(file, scope, request, filesMap), refusal: null as ProjectPublicationRefusalError | null };
      } catch (error) {
        return { artifact: null, refusal: error as ProjectPublicationRefusalError };
      }
    };
    return { root, attempt };
  };

  it("refuses a page whose nav anchors to a section that does not exist (class T, anchor named)", () => {
    const { root, attempt } = setup();
    try {
      const { refusal } = attempt(new Map([
        ["index.html", document(
          `<nav><a href="#lessons">Lessons</a><a href="#instructors">Instructors</a><a href="#gallery">Gallery</a></nav>` +
          `<section id="lessons"><h2>Lessons</h2></section>`,
        )],
      ]));
      expect(refusal).toBeInstanceOf(ProjectPublicationRefusalError);
      expect(refusal!.refusalCategory).toBe("T");
      const anchorProblems = refusal!.problems.filter((p) => p.reference?.startsWith("#"));
      expect(anchorProblems.map((p) => p.reference)).toEqual(["#instructors", "#gallery"]);
      expect(anchorProblems[0]!.file).toBe("index.html");
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("refuses a delivered stylesheet carrying the leftover @@END@@ marker (class T, file named)", () => {
    const { root, attempt } = setup();
    try {
      const { refusal } = attempt(new Map([
        ["index.html", document(`<link rel="stylesheet" href="styles.css"><h1>Studio</h1>`)],
        ["styles.css", Buffer.from(`body { color: #123; }\n.hero { display: grid; }\n/*@@END@@*/`)],
      ]));
      expect(refusal).toBeInstanceOf(ProjectPublicationRefusalError);
      expect(refusal!.refusalCategory).toBe("T");
      expect(refusal!.problems).toEqual([
        expect.objectContaining({ file: "styles.css" }),
      ]);
      expect(refusal!.problems[0]!.detail).toContain('"@@END@@"');
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("publishes when the marker and a dead anchor live only in unreachable working files (closure scoping intact)", () => {
    const { root, attempt } = setup();
    try {
      const { artifact, refusal } = attempt(new Map([
        ["index.html", document(`<nav><a href="#lessons">Lessons</a></nav><section id="lessons"><h2>Lessons</h2></section>`)],
        // Unassembled draft: a dead anchor AND the marker, but the
        // site never references it, so neither is judged.
        ["parts/draft.html", document(`<a href="#nowhere">Nowhere</a><p>@@END@@</p>`)],
        ["scratch/styles.css", Buffer.from(`body { color: red; }\n@@END@@`)],
      ]));
      expect(refusal).toBeNull();
      expect(artifact).not.toBeNull();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});

describe("form submit behaviour at publication (stability backlog)", () => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "orba-artifact-forms-"));
    const file = join(root, "state.sqlite");
    const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
    let counter = 0;
    const attempt = (filesMap: Map<string, Buffer>) => {
      counter += 1;
      const request = `forms-${counter}`;
      const dispatch = startProjectDispatch(file, { ...owner, request });
      dispatch.running();
      dispatch.finish("completed", 0);
      const scope = { ...owner, project: dispatch.project };
      try {
        return { artifact: publishProjectSnapshot(file, scope, request, filesMap), refusal: null as ProjectPublicationRefusalError | null };
      } catch (error) {
        return { artifact: null, refusal: error as ProjectPublicationRefusalError };
      }
    };
    return { root, attempt };
  };

  it("refuses a delivered booking form with no action and no handler (class T, form named)", () => {
    const { root, attempt } = setup();
    try {
      const { refusal } = attempt(new Map([
        ["index.html", document(
          `<h1>Bark and Bloom</h1><form id="booking"><label>Date <input type="date" name="date"></label><button type="submit">Request appointment</button></form>`,
        )],
      ]));
      expect(refusal).toBeInstanceOf(ProjectPublicationRefusalError);
      expect(refusal!.refusalCategory).toBe("T");
      expect(refusal!.problems).toEqual([
        expect.objectContaining({ file: "index.html", reference: "#booking" }),
      ]);
      expect(refusal!.problems[0]!.detail).toContain("no handler");
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("publishes the same form once a script in the deliverable binds its submit", () => {
    const { root, attempt } = setup();
    try {
      const { artifact, refusal } = attempt(new Map([
        ["index.html", document(
          `<form id="booking"><button type="submit">Request appointment</button></form><script src="main.js"></script>`,
        )],
        ["main.js", Buffer.from(`document.getElementById('booking').addEventListener('submit', (event) => { event.preventDefault(); });`)],
      ]));
      expect(refusal).toBeNull();
      expect(artifact).not.toBeNull();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("publishes when the handler-less form lives only in an unreachable working file (closure scoping intact)", () => {
    const { root, attempt } = setup();
    try {
      const { artifact, refusal } = attempt(new Map([
        ["index.html", document(`<h1>Studio</h1><p>No forms on the delivered page.</p>`)],
        ["parts/draft.html", document(`<form id="booking"><button type="submit">Request</button></form>`)],
      ]));
      expect(refusal).toBeNull();
      expect(artifact).not.toBeNull();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});

describe("fixed-overlay composition at publication (backlog item 12)", () => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "orba-artifact-overlay-"));
    const file = join(root, "state.sqlite");
    const owner = { tenant: "tenant-a", owner: "owner-a", conversation: "session", run: "run" };
    let counter = 0;
    const attempt = (filesMap: Map<string, Buffer>) => {
      counter += 1;
      const request = `overlay-${counter}`;
      const dispatch = startProjectDispatch(file, { ...owner, request });
      dispatch.running();
      dispatch.finish("completed", 0);
      const scope = { ...owner, project: dispatch.project };
      try {
        return { artifact: publishProjectSnapshot(file, scope, request, filesMap), refusal: null as ProjectPublicationRefusalError | null };
      } catch (error) {
        return { artifact: null, refusal: error as ProjectPublicationRefusalError };
      }
    };
    return { root, attempt };
  };
  const sitePage = `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="styles.css"></head><body>` +
    `<header class="site-header" id="top"><div class="wrap header-inner"><a class="brand" href="#top">Costa Azul</a>` +
    `<nav class="nav" id="nav" aria-label="Main"><ul><li><a href="#lessons">Lessons</a></li></ul></nav>` +
    `<button class="menu-toggle" aria-expanded="false" aria-controls="nav"><span></span><span></span></button></div></header>` +
    `<main id="main"><section id="lessons"><h2>Lessons</h2></section></main><script src="main.js"></script></body></html>`;

  it("refuses the re-proof #5 composition (menu overlay inside the backdrop-filtered header, no open-state neutralization)", () => {
    const { root, attempt } = setup();
    try {
      const { refusal } = attempt(new Map([
        ["index.html", Buffer.from(sitePage)],
        ["styles.css", Buffer.from(`
          .site-header{position:fixed;inset:0 0 auto;z-index:50}
          .site-header.scrolled{background:rgba(251,247,240,.95);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
          .nav{display:flex}
          @media (max-width:900px){
            .nav{position:fixed;inset:0;background:var(--ink);opacity:0;visibility:hidden}
            .nav.open{opacity:1;visibility:visible}
            .site-header.menu{color:#fff}
          }`)],
        ["main.js", Buffer.from(`
          (function () {
            var header = document.querySelector('.site-header');
            var nav = document.getElementById('nav');
            function onScroll() { header.classList.toggle('scrolled', window.scrollY > 40); }
            function setMenu(open) {
              nav.classList.toggle('open', open);
              header.classList.toggle('menu', open);
              document.body.classList.toggle('menu-open', open);
            }
          })();`)],
      ]));
      expect(refusal).toBeInstanceOf(ProjectPublicationRefusalError);
      expect(refusal!.problems).toEqual([
        expect.objectContaining({
          file: "styles.css",
          reference: ".nav inside header#top.site-header (backdrop-filter)",
        }),
      ]);
      expect(refusal!.problems[0]!.detail).toContain("containing block");
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("publishes the re-proof #4 composition (the open state neutralizes the header's backdrop-filter)", () => {
    const { root, attempt } = setup();
    try {
      const { artifact, refusal } = attempt(new Map([
        ["index.html", Buffer.from(sitePage)],
        ["styles.css", Buffer.from(`
          .site-header{position:fixed;inset:0 0 auto;z-index:50;color:#fff}
          .site-header.scrolled{background:rgba(251,247,240,.94);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);color:var(--ink)}
          .nav{display:flex;align-items:center}
          @media (max-width:900px){
            .nav{position:fixed;inset:0;background:var(--ocean);opacity:0;visibility:hidden}
            .nav.open{opacity:1;visibility:visible}
            body.menu-open{overflow:hidden}
            body.menu-open .site-header{color:#fff;background:transparent;box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none}
          }`)],
        ["main.js", Buffer.from(`
          (function () {
            var header = document.querySelector('.site-header');
            var nav = document.getElementById('nav');
            var body = document.body;
            function onScroll() { header.classList.toggle('scrolled', window.scrollY > 40 && !body.classList.contains('menu-open')); }
            function setMenu(open) {
              nav.classList.toggle('open', open);
              body.classList.toggle('menu-open', open);
            }
          })();`)],
      ]));
      expect(refusal).toBeNull();
      expect(artifact).not.toBeNull();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
  it("refuses the attempt-15 build-2 composition (cycle 136: offset nav sized by opposing insets inside the backdrop-filtered sticky header)", () => {
    const { root, attempt } = setup();
    try {
      const dentalPage = `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="styles.css"></head><body>` +
        `<header class="header" id="top"><div class="wrap"><a class="brand" href="#top">Zahnarztpraxis Isar</a>` +
        `<nav class="nav" id="nav" aria-label="Hauptnavigation"><ul><li><a href="#services">Leistungen</a></li></ul></nav>` +
        `<button class="menu-btn" type="button" aria-expanded="false" aria-controls="nav"><span></span><span></span></button></div></header>` +
        `<main id="main"><section id="services"><h2>Leistungen</h2></section></main><script src="main.js"></script></body></html>`;
      const { refusal } = attempt(new Map([
        ["index.html", Buffer.from(dentalPage)],
        ["styles.css", Buffer.from(`
          .header{position:sticky;top:0;z-index:50;background:rgba(251,249,245,.86);backdrop-filter:saturate(1.4) blur(14px);-webkit-backdrop-filter:saturate(1.4) blur(14px)}
          .header .wrap{display:flex;align-items:center;justify-content:space-between;height:76px}
          .nav{display:flex;align-items:center;gap:28px}
          .menu-btn{display:none}
          body.menu-open{overflow:hidden}
          @media (max-width:960px){
            .header .wrap{height:68px}
            .menu-btn{display:block}
            .nav{position:fixed;inset:68px 0 0 0;flex-direction:column;align-items:stretch;background:var(--paper);visibility:hidden;opacity:0;transform:translateY(-8px)}
            .menu-open .nav{visibility:visible;opacity:1;transform:none}
          }`)],
        ["main.js", Buffer.from(`
          (function () {
            var header = document.querySelector('.header');
            var menuBtn = document.querySelector('.menu-btn');
            var nav = document.getElementById('nav');
            function setMenu(open) {
              document.body.classList.toggle('menu-open', open);
              menuBtn.setAttribute('aria-expanded', String(open));
            }
          })();`)],
      ]));
      expect(refusal).toBeInstanceOf(ProjectPublicationRefusalError);
      expect(refusal!.problems).toEqual([
        expect.objectContaining({
          file: "styles.css",
          reference: ".nav inside header#top.header (backdrop-filter)",
        }),
      ]);
      expect(refusal!.problems[0]!.detail).toContain("containing block");
      expect(refusal!.problems[0]!.detail).toContain("opposing insets");
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});

describe("projectDelivery delivery-state derivation (WS10 panel truthfulness)", () => {
  // Reply #28's contract: publication status derives from the
  // authoritative review record and verified artifact identity,
  // never from an agent self-report. A failure recorded by the
  // very run whose reviewed version stands as the current
  // preview, with nothing unpublished left beyond it, is a
  // verification observation on a published deliverable — the
  // panel must not present it as "latest changes could not be
  // published" (battery A23-3). Every other shape stays a
  // publication failure.
  const base = { tenant: "tenant-a", owner: "owner-a", conversation: "session" };
  const page = (label: string) => new Map([["index.html", Buffer.from(`<h1>${label}</h1>`)]]);
  const SELF_REPORT = `the agent's own summary reports the requested work as unfinished ("didn't test")`;

  function publishReviewed(file: string, run: string, request: string, label: string, manifest: string) {
    const dispatch = startProjectDispatch(file, { ...base, run, request });
    dispatch.running();
    dispatch.finish("completed", 0);
    const artifact = publishProjectSnapshot(file, { ...base, project: dispatch.project }, request, page(label), manifest);
    expect(recordArtifactReview(file, { ...base, project: dispatch.project }, request, "reviewed",
      { snapshot: manifest, reviewId: `bridge-${request}` })).toBe(true);
    return { dispatch, artifact };
  }
  function bareDispatch(file: string, run: string, request: string) {
    const dispatch = startProjectDispatch(file, { ...base, run, request });
    dispatch.running();
    dispatch.finish("completed", 0);
    return dispatch;
  }
  function withStore(run: (file: string) => void) {
    const root = mkdtempSync(join(tmpdir(), "orba-artifact-delivery-state-"));
    try {
      run(join(root, "state.sqlite"));
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }

  it("reclassifies a self-report recorded by the run that published the current preview when its trailing work is attested identical (A23-3)", () => {
    withStore((file) => {
      const { artifact } = publishReviewed(file, "run-mod", "mod-1", "Winter", "manifest-winter");
      // The wrap-up pass's trailing dispatch: settled, verified,
      // and judged byte-identical to the published version, so
      // the review recorded its digest attestation.
      bareDispatch(file, "run-mod", "mod-2");
      expect(recordProjectDispatchDigestAttestation(file, base.tenant, base.owner, base.conversation,
        "mod-2", "digest-winter", artifact.id)).toBe(true);
      expect(recordProjectDeliveryFailure(file, base.tenant, base.owner, base.conversation,
        SELF_REPORT, "run-mod")).toBe(true);
      const delivery = projectDelivery(file, base.tenant, base.owner, base.conversation)!;
      expect(delivery.currentPreview).toBe(artifact.id);
      expect(delivery.deliveryFailure).toBeNull();
      expect(delivery.deliveryObservation?.reason).toBe(SELF_REPORT);
      expect(delivery.deliveryObservation?.run).toBe("run-mod");
      expect(projectUnpublishedVerifiedDispatch(file, base.tenant, base.owner, base.conversation)).toBeUndefined();
    });
  });

  it("reclassifies a self-report recorded by the publishing run with no trailing dispatch at all", () => {
    withStore((file) => {
      const { artifact } = publishReviewed(file, "run-mod", "mod-1", "Winter", "manifest-winter");
      expect(recordProjectDeliveryFailure(file, base.tenant, base.owner, base.conversation,
        SELF_REPORT, "run-mod")).toBe(true);
      const delivery = projectDelivery(file, base.tenant, base.owner, base.conversation)!;
      expect(delivery.currentPreview).toBe(artifact.id);
      expect(delivery.deliveryFailure).toBeNull();
      expect(delivery.deliveryObservation?.reason).toBe(SELF_REPORT);
    });
  });

  it("keeps the failure when the publishing run left an unattested verified dispatch behind", () => {
    withStore((file) => {
      const { artifact } = publishReviewed(file, "run-mod", "mod-1", "Winter", "manifest-winter");
      // Settled verified work with no version and no attestation:
      // its content was never judged identical to the published
      // version, so unpublished work may exist and the failure
      // stays a publication failure.
      bareDispatch(file, "run-mod", "mod-2");
      expect(recordProjectDeliveryFailure(file, base.tenant, base.owner, base.conversation,
        SELF_REPORT, "run-mod")).toBe(true);
      const delivery = projectDelivery(file, base.tenant, base.owner, base.conversation)!;
      expect(delivery.currentPreview).toBe(artifact.id);
      expect(delivery.deliveryFailure?.reason).toBe(SELF_REPORT);
      expect(delivery.deliveryObservation).toBeNull();
      expect(projectUnpublishedVerifiedDispatch(file, base.tenant, base.owner, base.conversation)?.dispatch).toBe("mod-2");
    });
  });

  it("keeps the failure when a newer version never passed review", () => {
    withStore((file) => {
      const { artifact } = publishReviewed(file, "run-mod", "mod-1", "Winter", "manifest-winter");
      const second = startProjectDispatch(file, { ...base, run: "run-mod", request: "mod-2" });
      second.running();
      second.finish("completed", 0);
      publishProjectSnapshot(file, { ...base, project: second.project }, "mod-2", page("Refused"), "manifest-refused");
      expect(recordArtifactReview(file, { ...base, project: second.project }, "mod-2", "incomplete")).toBe(true);
      expect(recordProjectDeliveryFailure(file, base.tenant, base.owner, base.conversation,
        "Project publication refused: no entry page (index.html) found in the snapshot", "run-mod")).toBe(true);
      const delivery = projectDelivery(file, base.tenant, base.owner, base.conversation)!;
      expect(delivery.currentPreview).toBe(artifact.id);
      expect(delivery.deliveryFailure?.reason).toContain("Project publication refused");
      expect(delivery.deliveryObservation).toBeNull();
    });
  });

  it("keeps the failure when the current preview was promoted by an earlier run (cycle-112 shape)", () => {
    withStore((file) => {
      const { artifact } = publishReviewed(file, "run-old", "old-1", "Stale", "manifest-stale");
      // The later run's trailing work is attested identical to
      // the published version, so ONLY the run identity
      // distinguishes this from A23-3: the requested change never
      // reached the preview an earlier run published, and the
      // record must stay a publication failure.
      bareDispatch(file, "run-new", "new-1");
      expect(recordProjectDispatchDigestAttestation(file, base.tenant, base.owner, base.conversation,
        "new-1", "digest-stale", artifact.id)).toBe(true);
      expect(recordProjectDeliveryFailure(file, base.tenant, base.owner, base.conversation,
        `the agent's own summary reports the requested work as unfinished ("isn't in the preview")`, "run-new")).toBe(true);
      const delivery = projectDelivery(file, base.tenant, base.owner, base.conversation)!;
      expect(delivery.currentPreview).toBe(artifact.id);
      expect(delivery.deliveryFailure?.reason).toContain("isn't in the preview");
      expect(delivery.deliveryObservation).toBeNull();
    });
  });

  it("keeps the failure when nothing is published at all", () => {
    withStore((file) => {
      bareDispatch(file, "run-x", "x-1");
      expect(recordProjectDeliveryFailure(file, base.tenant, base.owner, base.conversation,
        "Project publication refused: no entry page (index.html) found in the snapshot", "run-x")).toBe(true);
      const delivery = projectDelivery(file, base.tenant, base.owner, base.conversation)!;
      expect(delivery.versions).toEqual([]);
      expect(delivery.currentPreview).toBeNull();
      expect(delivery.deliveryFailure?.reason).toContain("Project publication refused");
      expect(delivery.deliveryObservation).toBeNull();
    });
  });

  it("keeps the failure when the record carries no run identity", () => {
    withStore((file) => {
      publishReviewed(file, "run-mod", "mod-1", "Winter", "manifest-winter");
      expect(recordProjectDeliveryFailure(file, base.tenant, base.owner, base.conversation,
        SELF_REPORT)).toBe(true);
      const delivery = projectDelivery(file, base.tenant, base.owner, base.conversation)!;
      expect(delivery.deliveryFailure?.reason).toBe(SELF_REPORT);
      expect(delivery.deliveryObservation).toBeNull();
    });
  });
});

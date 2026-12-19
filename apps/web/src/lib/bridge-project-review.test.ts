import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import {
  projectDelivery,
  publishProjectSnapshot,
} from "./project-worker-artifacts";
import { openProjectWorkerDatabase, startProjectDispatch } from "./project-worker-state";
import {
  bridgeProjectState,
  reviewBridgeArtifact,
  reviewBridgeProjectAfterRun,
} from "./bridge-project-review";
import { SnapshotRefusedError } from "./project-worker-snapshot";
import type { RenderedReviewResult } from "./project-rendered-review";

const owner = {
  tenant: "tenant-a",
  owner: "owner-a",
  conversation: "session_1796700000000",
  run: "run-1",
};

/** Publish an artifact the way the delivery route does for
 * agent-built projects: no visual manifest, hence no review row. */
function publishSite(file: string, files: Map<string, Uint8Array>) {
  const dispatch = startProjectDispatch(file, { ...owner, request: "dispatch-1" });
  const scope = { tenant: owner.tenant, owner: owner.owner, project: dispatch.project };
  dispatch.running();
  dispatch.finish("completed", 0);
  const artifact = publishProjectSnapshot(file, scope, "dispatch-1", files);
  return { scope, artifact };
}

function withDb(run: (file: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "orba-bridge-review-"));
  try {
    run(join(root, "state.sqlite"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const page = (body: string) =>
  Buffer.from(
    `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body>${body}</body></html>`,
  );

describe("reviewBridgeProjectAfterRun snapshot fallbacks", () => {
  const siteFiles = () =>
    new Map<string, Uint8Array>([
      ["index.html", page("<h1>Hello</h1>")],
      ["styles.css", Buffer.from("body { margin: 0; }")],
    ]);

  /** A published version for dispatch-1 (as the delivery route
   *  produces mid-run), then a later completed dispatch-2 with no
   *  artifact — the Form & Fold shape of 2026-12-09. */
  function publishThenAdvance(file: string, files = siteFiles()) {
    const { artifact } = publishSite(file, files);
    const second = startProjectDispatch(file, { ...owner, request: "dispatch-2" });
    second.running();
    second.finish("completed", 0);
    return { artifact };
  }

  async function withDbAsync(run: (file: string) => Promise<void>) {
    const root = mkdtempSync(join(tmpdir(), "orba-bridge-review-"));
    try {
      await run(join(root, "state.sqlite"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  async function runReview(
    file: string,
    fetchSnapshot: (scope: unknown, dispatch: string) => Promise<{ files: Map<string, Uint8Array> }>,
    before: { newestVersionId: string | null; publishable: string | null } | null = null,
    preferredDispatch: string | null = "dispatch-2",
    fetchCheckpoint?: (scope: unknown) => Promise<string | null>,
  ) {
    process.env.ORBA_PROJECT_WORKER_STATE_DB = file;
    try {
      return await reviewBridgeProjectAfterRun({
        tenantId: owner.tenant,
        userId: owner.owner,
        conversationId: owner.conversation,
        runId: "run-1",
        before,
        preferredDispatch,
        signal: new AbortController().signal,
        deps: {
          fetchSnapshot: fetchSnapshot as never,
          ...(fetchCheckpoint ? { fetchCheckpoint: fetchCheckpoint as never } : {}),
        },
      });
    } finally {
      delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
    }
  }

  const unavailable = async () => {
    throw new Error("Snapshot unavailable for this dispatch");
  };

  it(
    "reviews the published version from the store when every snapshot anchor is refused",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishThenAdvance(file);
        const { outcome } = await runReview(file, unavailable);
        expect(outcome).toBe("reviewed");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions[0]?.id).toBe(artifact.id);
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(artifact.id);
      });
    },
  );

  it(
    "still applies the full gate to the store-reviewed version",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const broken = new Map<string, Uint8Array>([
          [
            "index.html",
            Buffer.from(
              `<!doctype html>\n<html><head><title>t</title></head><body><h1>Hello</h1><script src="main.js"></script></body></html>`,
            ),
          ],
          ["main.js", Buffer.from("/*END*/\n")],
        ]);
        publishThenAdvance(file, broken);
        const { outcome, problems } = await runReview(file, unavailable);
        expect(outcome).toBe("incomplete");
        expect(problems).toContain("main.js: contains no executable code");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.currentPreview).toBeNull();
      });
    },
  );

  it(
    "tries the newest completed dispatch when the preferred anchor is refused",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        publishThenAdvance(file);
        const attempted: string[] = [];
        const { outcome } = await runReview(
          file,
          async (_scope, dispatch) => {
            attempted.push(dispatch);
            if (dispatch !== "dispatch-2")
              throw new Error("Snapshot unavailable for this dispatch");
            return { files: siteFiles() };
          },
          null,
          "dispatch-stale",
        );
        // The stale anchor is attempted (with its one retry), then
        // the newest completed dispatch is attempted and succeeds.
        expect(attempted).toEqual(["dispatch-stale", "dispatch-stale", "dispatch-2"]);
        expect(outcome).toBe("reviewed");
      });
    },
  );

  it(
    "anchors on the worker checkpoint before the dispatch-record guesses",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        publishThenAdvance(file);
        const attempted: string[] = [];
        const { outcome } = await runReview(
          file,
          async (_scope, dispatch) => {
            attempted.push(dispatch);
            if (dispatch !== "dispatch-2")
              throw new Error("Snapshot unavailable for this dispatch");
            return { files: siteFiles() };
          },
          null,
          "dispatch-stale",
          async () => "dispatch-2",
        );
        // The worker's own answer is attempted first and succeeds;
        // the stale record-based guess is never needed.
        expect(attempted).toEqual(["dispatch-2"]);
        expect(outcome).toBe("reviewed");
      });
    },
  );

  it(
    "retries a failed checkpoint query once and anchors on its answer (cycle 116)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        publishThenAdvance(file);
        let checkpointCalls = 0;
        const attempted: string[] = [];
        const { outcome } = await runReview(
          file,
          async (_scope, dispatch) => {
            attempted.push(dispatch);
            return { files: siteFiles() };
          },
          null,
          "dispatch-stale",
          async () => {
            checkpointCalls += 1;
            // The worker is single-flight: while it is executing
            // anything it refuses every other request, so the
            // first query can fail transiently (worker_busy, a
            // dropped relay result) moments before the same query
            // succeeds — the battery attempt-4 build-2 review
            // (2026-12-10) found the checkpoint "unavailable" and
            // the reconcile shortly after reached the worker fine.
            if (checkpointCalls === 1) throw new Error("Worker checkpoint unavailable");
            return "dispatch-2";
          },
        );
        expect(checkpointCalls).toBe(2);
        expect(attempted).toEqual(["dispatch-2"]);
        expect(outcome).toBe("reviewed");
      });
    },
  );

  it(
    "does not retry a null checkpoint answer — it is an answer, not a failure (cycle 116)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        publishThenAdvance(file);
        let checkpointCalls = 0;
        const { outcome } = await runReview(
          file,
          async () => ({ files: siteFiles() }),
          null,
          "dispatch-2",
          async () => {
            checkpointCalls += 1;
            return null;
          },
        );
        expect(checkpointCalls).toBe(1);
        expect(outcome).toBe("reviewed");
      });
    },
  );

  it(
    "reviews an existing unreviewed version from the store when every snapshot anchor is refused",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishThenAdvance(file);
        // The run_28db6bcc shape: the version already existed (and
        // was still unreviewed) when this run started; the run's own
        // work changed the dispatch state but produced no new
        // version, and every snapshot anchor was refused.
        const { outcome } = await runReview(file, unavailable, {
          newestVersionId: artifact.id,
          publishable: null,
        });
        expect(outcome).toBe("reviewed");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions[0]?.id).toBe(artifact.id);
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(artifact.id);
      });
    },
  );

  it(
    "keeps the error outcome when the only existing version already carries a verdict",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { scope, artifact } = publishSite(file, siteFiles());
        const second = startProjectDispatch(file, { ...owner, request: "dispatch-2" });
        second.running();
        second.finish("completed", 0);
        expect(
          reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-1" }, "bridge-run-0"),
        ).toBe("reviewed");
        const { outcome } = await runReview(file, unavailable, {
          newestVersionId: artifact.id,
          publishable: null,
        });
        // Identical bytes cannot change the recorded verdict, so
        // the store fallback does not engage; the current
        // workspace's unverifiability is the honest outcome, and
        // the verified version stays promoted throughout.
        expect(outcome).toBe("error:Snapshot unavailable for this dispatch");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(artifact.id);
      });
    },
  );

  it(
    "names the cause and records a delivery failure when every anchor refuses with a too-large error",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { scope, artifact } = publishSite(file, siteFiles());
        const second = startProjectDispatch(file, { ...owner, request: "dispatch-2" });
        second.running();
        second.finish("completed", 0);
        expect(
          reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-1" }, "bridge-run-0"),
        ).toBe("reviewed");
        // The build-4 shape (cycle 111): the run's new dispatch
        // finished real work, but the workspace outgrew the snapshot
        // budget, so no snapshot of it can ever be taken. The
        // outcome must name the cause — not the old opaque string —
        // and the loss must be recorded on the project.
        const tooLarge = async () => {
          throw new SnapshotRefusedError(413, {
            error: "snapshot_too_large",
            bytes: 150 * 1024 * 1024,
            budget: 128 * 1024 * 1024,
            largest: [{ path: "assets/hero.png", bytes: 90 * 1024 * 1024 }],
          });
        };
        const { outcome } = await runReview(file, tooLarge, {
          newestVersionId: artifact.id,
          publishable: null,
        });
        expect(outcome).toMatch(/^error:Snapshot too large/);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.deliveryFailure?.reason).toContain("Snapshot too large");
        // The verified version stays promoted; the failure record
        // rides alongside it instead of displacing it.
        expect(after?.currentPreview).toBe(artifact.id);
      });
    },
  );

  it(
    "clears a recorded delivery failure once a later review publishes and reviews the work",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { scope, artifact } = publishSite(file, siteFiles());
        const second = startProjectDispatch(file, { ...owner, request: "dispatch-2" });
        second.running();
        second.finish("completed", 0);
        expect(
          reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-1" }, "bridge-run-0"),
        ).toBe("reviewed");
        const refused = async () => {
          throw new Error("Snapshot unavailable for this dispatch");
        };
        await runReview(file, refused, { newestVersionId: artifact.id, publishable: null });
        expect(
          projectDelivery(file, owner.tenant, owner.owner, owner.conversation)?.deliveryFailure,
        ).not.toBeNull();

        // A later run whose agent produces a new completed
        // dispatch in the same workspace (the repair-continuation
        // shape): its review can finally snapshot the work.
        const before = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        const third = startProjectDispatch(file, { ...owner, request: "dispatch-3" });
        third.running();
        third.finish("completed", 0);
        const changed = siteFiles();
        changed.set("index.html", page("<h1>Hello, updated</h1>"));
        const { outcome } = await runReview(file, async () => ({ files: changed }), before, "dispatch-3");
        expect(outcome).toBe("reviewed");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.deliveryFailure).toBeNull();
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
      });
    },
  );

  it(
    "never closes reviewed against a stale artifact when this run's fetched work could not be published",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        // The 2026-12-10 incident (battery restart build 2,
        // run_251be27a): an earlier run left an unreviewed artifact
        // in the store; THIS run's work was fetched from the worker
        // but its publication was denied (a newer verified dispatch
        // superseded its anchor), and the store fallback recorded
        // the run as "reviewed" against the stale artifact.
        const { artifact: stale } = publishSite(file, siteFiles());
        const work = startProjectDispatch(file, { ...owner, request: "dispatch-2" });
        work.running();
        work.finish("completed", 0);
        const superseding = startProjectDispatch(file, { ...owner, request: "dispatch-3" });
        superseding.running();
        superseding.finish("completed", 0);
        // A trailing lost-result command, as in the incident:
        // publishable stays null on both sides of the run.
        const lost = startProjectDispatch(file, { ...owner, request: "dispatch-4" });
        lost.running();
        lost.finish("interrupted");
        const changed = siteFiles();
        changed.set("index.html", page("<h1>This run's work</h1>"));
        const { outcome } = await runReview(
          file,
          async (_scope, dispatch) => {
            // The worker holds this run's snapshot for its
            // checkpoint (dispatch-2) and refuses any other.
            if (dispatch !== "dispatch-2")
              throw new Error("Snapshot unavailable for this dispatch");
            return { files: changed };
          },
          { newestVersionId: stale.id, publishable: null },
          "dispatch-2",
          async () => "dispatch-2",
        );
        expect(outcome).toBe("error:Project artifact publication denied");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        // The stale artifact was NOT reviewed or promoted in this
        // run's name, and no version of this run's work exists —
        // the loss is a recorded delivery failure instead.
        expect(after?.versions).toHaveLength(1);
        expect(after?.versions[0]?.reviewStatus).toBeNull();
        expect(after?.currentPreview).toBeNull();
        expect(after?.deliveryFailure?.reason).toContain("Project artifact publication denied");
        expect(after?.deliveryFailure?.run).toBe("run-1");
      });
    },
  );

  it(
    "publishes this run's fetched work despite a trailing lost-result dispatch (the incident, gate side)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        // The incident with the gate fixed: the run's checkpoint
        // dispatch is the newest VERIFIED dispatch; only a
        // trailing 'interrupted' row is newer. The snapshot the
        // worker attests must publish, be reviewed, and promote.
        const { artifact: stale } = publishSite(file, siteFiles());
        const work = startProjectDispatch(file, { ...owner, request: "dispatch-2" });
        work.running();
        work.finish("completed", 0);
        const lost = startProjectDispatch(file, { ...owner, request: "dispatch-3" });
        lost.running();
        lost.finish("interrupted");
        const changed = siteFiles();
        changed.set("index.html", page("<h1>This run's work</h1>"));
        const { outcome } = await runReview(
          file,
          async () => ({ files: changed }),
          { newestVersionId: stale.id, publishable: null },
          "dispatch-2",
          async () => "dispatch-2",
        );
        expect(outcome).toBe("reviewed");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(2);
        expect(after?.versions[0]?.dispatch).toBe("dispatch-2");
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
        expect(after?.deliveryFailure).toBeNull();
      });
    },
  );

  it(
    "reviews and promotes this run's own artifact when it reached the store but the snapshot fetch is refused",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        // The run's own work was published mid-run (the delivery
        // route's on-demand collect) and left unreviewed; the
        // run-end snapshot fetch is refused. The fallback reviews
        // THAT artifact — it contains this run's work — and the
        // review promotes it to the visible current preview.
        const { artifact } = publishSite(file, siteFiles());
        const { outcome } = await runReview(
          file,
          unavailable,
          { newestVersionId: null, publishable: null },
          "dispatch-1",
          async () => "dispatch-1",
        );
        expect(outcome).toBe("reviewed");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions[0]?.id).toBe(artifact.id);
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(artifact.id);
      });
    },
  );

  it(
    "reviews the artifact a concurrent collect already stored for the anchor instead of erroring on the duplicate",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        // The panel's on-demand collect published this run's
        // snapshot for the checkpoint dispatch before the run-end
        // review tried to publish the same dispatch: the insert
        // now fails on the existing artifact. The review must
        // proceed against the stored artifact — the run's own
        // work — not error out and not skip it as "unchanged".
        const { artifact } = publishSite(file, siteFiles());
        const { outcome } = await runReview(
          file,
          async () => ({ files: siteFiles() }),
          { newestVersionId: artifact.id, publishable: null },
          "dispatch-1",
          async () => "dispatch-1",
        );
        expect(outcome).toBe("reviewed");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(artifact.id);
      });
    },
  );

  it(
    "does not manufacture a new version when the workspace is unchanged since the verified version",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { scope, artifact } = publishSite(file, siteFiles());
        expect(
          reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-1" }, "bridge-run-0"),
        ).toBe("reviewed");
        const before = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        const third = startProjectDispatch(file, { ...owner, request: "dispatch-3" });
        third.running();
        third.finish("completed", 0);
        const { outcome } = await runReview(
          file,
          async () => ({ files: siteFiles() }),
          before,
          "dispatch-3",
          async () => "dispatch-3",
        );
        // Paul's no-manufactured-revision rule stands (one
        // version, the verified preview unmoved) — but the
        // verdict is no longer already-reviewed: dispatch-3 is
        // newer verified work with no version of its own, so
        // the unchanged identity is unattested as this run's
        // delivery (battery attempt 16 build 2; the dedicated
        // regression suite is bridge-project-review-unchanged).
        expect(outcome).toBe("unchanged-unattested");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
        expect(after?.currentPreview).toBe(artifact.id);
      });
    },
  );

  it(
    "surfaces a no-entry refusal by name and class when the workspace is only fragments (cycle 126)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        publishThenAdvance(file);
        // The attempt-13 build-7 shape: the run's workspace is
        // unassembled fragments under parts/ with no entry page
        // anywhere. Cycle 125 surfaced this as an
        // unresolved-references refusal carrying the fragments'
        // own problems; the cycle-126 deliverable model names
        // the actual defect — there is no entry page, hence no
        // deliverable to judge the fragments against — as its
        // own refusal, class "no-entry", category T.
        const fragments = new Map<string, Uint8Array>([
          [
            "parts/h06.html",
            Buffer.from(
              `<!doctype html>\n<html><body><section><h2>Sessions</h2><img src="hero.jpg" alt="Studio"></section></body></html>`,
            ),
          ],
          [
            "parts/h03.html",
            Buffer.from(
              `<!doctype html>\n<html><body><section><h2>Hero</h2><img src="room.jpg" alt="Room"></section></body></html>`,
            ),
          ],
          ["styles.css", Buffer.from("body { margin: 0; }")],
        ]);
        const result = await runReview(file, async () => ({ files: fragments }));
        expect(result.outcome.startsWith("error:Project publication refused")).toBe(true);
        expect(result.outcome).toContain("no entry page (index.html) found in the snapshot");
        expect(result.reason).toContain("no entry page (index.html) found in the snapshot");
        expect(result.problems).toEqual([]);
        expect(result.refusalClass).toBe("no-entry");
        expect(result.refusalCategory).toBe("T");
      });
    },
  );

  it(
    "surfaces a publication refusal's concrete problems and its untruncated reason (cycle 125)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        publishThenAdvance(file);
        // An assembled site whose deliverable files carry
        // unresolved references: the cycle-125 structural
        // carriage — the refusal's problems and full reason
        // reach the caller instead of dying inside the
        // truncated outcome token — now under the
        // "unresolved-references" class (cycle 126).
        const site = new Map<string, Uint8Array>([
          [
            "index.html",
            Buffer.from(
              `<!doctype html>\n<html><body><img src="assets/hero.jpg" alt="Studio"><a href="pages/about.html">About</a></body></html>`,
            ),
          ],
          [
            "pages/about.html",
            Buffer.from(
              `<!doctype html>\n<html><body><img src="../assets/room.jpg" alt="Room"></body></html>`,
            ),
          ],
        ]);
        const result = await runReview(file, async () => ({ files: site }));
        expect(result.outcome.startsWith("error:Project publication refused")).toBe(true);
        expect(result.problems).toHaveLength(2);
        expect(result.problems[0]).toBe(
          `index.html: "assets/hero.jpg" - Does not resolve to a file in the project (resolved to "assets/hero.jpg").`,
        );
        expect(result.problems[1]).toContain("pages/about.html");
        expect(result.problems[1]).toContain(`"../assets/room.jpg"`);
        // The outcome token is the truncated log form; the
        // reason carries the refusal whole, including the
        // second problem the token cannot fit.
        expect(result.outcome).not.toContain("pages/about.html");
        expect(result.reason).toContain("Project publication refused");
        expect(result.reason).toContain("index.html");
        expect(result.reason).toContain("pages/about.html");
        expect(result.refusalClass).toBe("unresolved-references");
        expect(result.refusalCategory).toBe("T");
      });
    },
  );

  it(
    "surfaces a sensitive-member refusal as class S through the review (cycle 126)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        publishThenAdvance(file);
        const site = new Map<string, Uint8Array>([
          [
            "index.html",
            Buffer.from(
              `<!doctype html>\n<html><body><h1>Site</h1><a href=".env">Config</a></body></html>`,
            ),
          ],
          [".env", Buffer.from("API_KEY=not-a-real-secret")],
        ]);
        const result = await runReview(file, async () => ({ files: site }));
        expect(result.outcome.startsWith("error:Project publication refused")).toBe(true);
        expect(result.refusalClass).toBe("sensitive-file");
        expect(result.refusalCategory).toBe("S");
        expect(result.problems).toHaveLength(1);
        expect(result.problems[0]).toContain(".env");
        // Nothing was published for the refused snapshot.
        const delivery = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(delivery?.versions).toHaveLength(1);
      });
    },
  );
});

describe("reviewBridgeArtifact", () => {
  it("reviews and promotes a complete agent-built website version", () => {
    withDb((file) => {
      const { scope, artifact } = publishSite(
        file,
        new Map<string, Uint8Array>([
          ["index.html", page("<h1>Hello</h1>")],
          ["styles.css", Buffer.from("body { margin: 0; }")],
        ]),
      );
      const before = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(before?.versions[0]?.reviewStatus).toBeNull();
      expect(before?.currentPreview).toBeNull();
      expect(
        bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation),
      ).toEqual({ newestVersionId: artifact.id, publishable: null });

      const outcome = reviewBridgeArtifact(
        file,
        scope,
        { id: artifact.id, dispatch: "dispatch-1" },
        "bridge-run-1",
      );
      expect(outcome).toBe("reviewed");
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(after?.currentPreview).toBe(artifact.id);
    });
  });

  it("records an incomplete verdict when a referenced script does not parse", () => {
    withDb((file) => {
      const html = Buffer.from(
        `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body><h1>Hello</h1><script src="main.js"></script></body></html>`,
      );
      const { scope, artifact } = publishSite(
        file,
        new Map<string, Uint8Array>([
          ["index.html", html],
          ["styles.css", Buffer.from("body { margin: 0; }")],
          // Truncated mid-function, the benchmark run 5 failure:
          // the file exists, so the reference gate alone passes it.
          ["main.js", Buffer.from("function start() {\n  window.addEventListener('scroll', () => {\n")],
        ]),
      );
      const problems: string[] = [];
      const outcome = reviewBridgeArtifact(
        file,
        scope,
        { id: artifact.id, dispatch: "dispatch-1" },
        "bridge-run-1",
        problems,
      );
      expect(outcome).toBe("incomplete");
      expect(problems.some((problem) => problem.startsWith("main.js:"))).toBe(true);
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions[0]?.reviewStatus).toBe("incomplete");
      expect(after?.currentPreview).toBeNull();
    });
  });

  it("records an incomplete verdict when a referenced script is only a stub", () => {
    withDb((file) => {
      const html = Buffer.from(
        `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body><h1>Hello</h1><script src="main.js"></script></body></html>`,
      );
      const { scope, artifact } = publishSite(
        file,
        new Map<string, Uint8Array>([
          ["index.html", html],
          ["styles.css", Buffer.from("body { margin: 0; }")],
          // The benchmark run 7 failure: parses cleanly, does nothing.
          ["main.js", Buffer.from("/*END*/\n")],
        ]),
      );
      const problems: string[] = [];
      const outcome = reviewBridgeArtifact(
        file,
        scope,
        { id: artifact.id, dispatch: "dispatch-1" },
        "bridge-run-1",
        problems,
      );
      expect(outcome).toBe("incomplete");
      expect(problems).toContain("main.js: contains no executable code");
    });
  });

  it("records an incomplete verdict for a page that is not a complete document", () => {
    withDb((file) => {
      const { scope, artifact } = publishSite(
        file,
        new Map<string, Uint8Array>([
          ["index.html", Buffer.from("<html><body>no doctype</body></html>")],
          ["styles.css", Buffer.from("body { margin: 0; }")],
        ]),
      );
      const outcome = reviewBridgeArtifact(
        file,
        scope,
        { id: artifact.id, dispatch: "dispatch-1" },
        "bridge-run-1",
      );
      expect(outcome).toBe("incomplete");
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions[0]?.reviewStatus).toBe("incomplete");
      expect(after?.currentPreview).toBeNull();
    });
  });

  it("gates only the deliverable site's folder, not research downloads beside it", () => {
    withDb((file) => {
      const sitePage = Buffer.from(
        `<!doctype html>\n<html><head><title>s</title><link rel="stylesheet" href="style.css"></head><body><h1>Site</h1></body></html>`,
      );
      const refPage = Buffer.from(
        `<!doctype html>\n<html><head><title>r</title><link rel="icon" href="assets/favicon.svg"></head><body>reference copy</body></html>`,
      );
      const { scope, artifact } = publishSite(
        file,
        new Map<string, Uint8Array>([
          ["portfolio/index.html", sitePage],
          ["portfolio/style.css", Buffer.from("body { margin: 0; }")],
          ["portfolio/shot.png", Buffer.from("png")],
          ["ref/index.html", refPage],
          ["ref/style.css", Buffer.from("body { color: #000; }")],
        ]),
      );
      const outcome = reviewBridgeArtifact(
        file,
        scope,
        { id: artifact.id, dispatch: "dispatch-1" },
        "bridge-run-1",
      );
      expect(outcome).toBe("reviewed");
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.currentPreview).toBe(artifact.id);
    });
  });

  it("publication still refuses a deliverable site whose own references break", () => {
    withDb((file) => {
      const brokenPage = Buffer.from(
        `<!doctype html>\n<html><head><title>s</title><link rel="stylesheet" href="missing.css"></head><body><h1>Site</h1></body></html>`,
      );
      expect(() =>
        publishSite(
          file,
          new Map<string, Uint8Array>([
            ["portfolio/index.html", brokenPage],
            ["portfolio/style.css", Buffer.from("body { margin: 0; }")],
            ["portfolio/app.js", Buffer.from("console.log('ok');")],
            ["ref/index.html", page("<p>clean reference</p>")],
            ["ref/styles.css", Buffer.from("body { margin: 0; }")],
          ]),
        ),
      ).toThrow(/missing\.css/);
    });
  });

  it("refuses publication of a non-website workspace by name instead of storing it (cycle 126)", () => {
    withDb((file) => {
      // Before the deliverable model this snapshot published
      // silently and the artifact review below declined it as
      // "not-a-website"; publication now refuses it explicitly
      // (no entry page), so no version is ever stored.
      expect(() =>
        publishSite(
          file,
          new Map<string, Uint8Array>([
            ["main.py", Buffer.from("print('hello')\n")],
          ]),
        ),
      ).toThrow(/no entry page \(index\.html\) found in the snapshot/);
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions ?? []).toEqual([]);
      expect(after?.currentPreview ?? null).toBeNull();
    });
  });

  it("still declines a legacy pre-gate artifact with no entry page as not-a-website", () => {
    withDb((file) => {
      // Artifacts published before the cycle-126 gate (which
      // refuses no-entry snapshots at publication) can still
      // exist in the store; the artifact review keeps its
      // not-a-website verdict for them. Insert one directly,
      // the way the pre-gate publication path stored it.
      const dispatch = startProjectDispatch(file, { ...owner, request: "dispatch-1" });
      const scope = { tenant: owner.tenant, owner: owner.owner, project: dispatch.project };
      dispatch.running();
      dispatch.finish("completed", 0);
      const bytes = zipSync({ "main.py": Buffer.from("print('hello')\n") });
      // Any artifacts-module read initializes the artifact tables.
      projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      const db = openProjectWorkerDatabase(file);
      try {
        db.prepare(
          "INSERT INTO worker_artifacts(id, project, dispatch, created, sha256, bytes) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          "legacy-artifact-1",
          scope.project,
          "dispatch-1",
          Date.now(),
          createHash("sha256").update(bytes).digest("hex"),
          bytes,
        );
      } finally {
        db.close();
      }
      const outcome = reviewBridgeArtifact(
        file,
        scope,
        { id: "legacy-artifact-1", dispatch: "dispatch-1" },
        "bridge-run-1",
      );
      expect(outcome).toBe("not-a-website");
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions[0]?.reviewStatus).toBeNull();
      expect(after?.currentPreview).toBeNull();
    });
  });

  /** Local twin of the snapshot-fallbacks describe's siteFiles
   *  (that one is scoped to its own describe block). */
  const siteFiles132 = () =>
    new Map<string, Uint8Array>([
      ["index.html", page("<h1>Hello</h1>")],
      ["styles.css", Buffer.from("body { margin: 0; }")],
    ]);

  /** Async twin of withDb for the cycle-132 tests below (they
   *  live in this describe block, not the snapshot-fallbacks one
   *  that defines withDbAsync). */
  async function withDbAsync132(run: (file: string) => Promise<void>) {
    const root = mkdtempSync(join(tmpdir(), "orba-bridge-review-132-"));
    try {
      await run(join(root, "state.sqlite"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  /** A review invocation with the cycle-132 settle-wait seams
   *  shortened for tests; the production defaults are 2s polls
   *  inside a 75s budget. */
  async function runReviewWithSettle(
    file: string,
    opts: {
      fetchSnapshot: (scope: unknown, dispatch: string) => Promise<{ files: Map<string, Uint8Array> }>;
      fetchCheckpoint: (scope: unknown) => Promise<string | null>;
      before: { newestVersionId: string | null; publishable: string | null } | null;
      settleTimeoutMs: number;
    },
  ) {
    process.env.ORBA_PROJECT_WORKER_STATE_DB = file;
    try {
      return await reviewBridgeProjectAfterRun({
        tenantId: owner.tenant,
        userId: owner.owner,
        conversationId: owner.conversation,
        runId: "run-1",
        before: opts.before,
        preferredDispatch: null,
        signal: new AbortController().signal,
        deps: {
          fetchSnapshot: opts.fetchSnapshot as never,
          fetchCheckpoint: opts.fetchCheckpoint as never,
          settlePollMs: 25,
          settleTimeoutMs: opts.settleTimeoutMs,
        },
      });
    } finally {
      delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
    }
  }

  it(
    "waits for the run's own in-flight dispatch to settle, then reviews the checkpoint it names (cycle 132)",
    { timeout: 60_000 },
    async () => {
      await withDbAsync132(async (file) => {
        // The Costa Azul re-proof #2 incident (2026-12-12,
        // run_0498c95c): dispatch-1 was published and reviewed by
        // the run's first review; dispatch-2 completed verified
        // work; dispatch-3 — the wrap-up completion pass's final
        // command — was still executing in a detached MCP
        // execution when the post-pass review began. The
        // single-flight worker refused the checkpoint query and
        // every snapshot for as long as it ran, the review closed
        // as a delivery failure, and the later reconciliation hit
        // the same refusals; by the time dispatch-3 settled, the
        // checkpoint had advanced past dispatch-2 and its state
        // could never be snapshotted again.
        const { scope, artifact } = publishSite(file, siteFiles132());
        expect(
          reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-1" }, "bridge-run-0"),
        ).toBe("reviewed");
        const verified = startProjectDispatch(file, { ...owner, request: "dispatch-2" });
        verified.running();
        verified.finish("completed", 0);
        const tail = startProjectDispatch(file, { ...owner, request: "dispatch-3" });
        tail.running();
        // The detached execution settles ~12s in — beyond every
        // retry the pre-fix review makes (checkpoint query at +3s,
        // snapshot fetch at +3s more), as in the incident, where
        // the command completed about a minute after the pass
        // closed, during the reconciliation's window.
        let tailSettled = false;
        const settleTimer = setTimeout(() => {
          tailSettled = true;
          try { tail.finish("completed", 0); } catch { /* the row is the assertion's subject, not the timer's */ }
        }, 12_000);
        const changed = siteFiles132();
        changed.set("index.html", page("<h1>Finished site</h1>"));
        try {
          const { outcome } = await runReviewWithSettle(file, {
            fetchCheckpoint: async () => {
              if (!tailSettled) throw new Error("Worker checkpoint unavailable");
              return "dispatch-3";
            },
            fetchSnapshot: async (_scope, dispatch) => {
              if (!tailSettled || dispatch !== "dispatch-3")
                throw new Error("Snapshot unavailable for this dispatch");
              return { files: changed };
            },
            before: { newestVersionId: artifact.id, publishable: null },
            settleTimeoutMs: 25_000,
          });
          expect(outcome).toBe("reviewed");
        } finally {
          clearTimeout(settleTimer);
        }
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions[0]?.dispatch).toBe("dispatch-3");
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
        expect(after?.deliveryFailure).toBeNull();
      });
    },
  );

  it(
    "proceeds honestly when an in-flight dispatch never settles inside the budget (cycle 132)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync132(async (file) => {
        // The wait is bounded: a dispatch that never settles (its
        // execution is genuinely stuck) leaves the review to fail
        // with the same refusal as before the wait existed — the
        // wait must never hang the review or manufacture a pass.
        const { scope, artifact } = publishSite(file, siteFiles132());
        expect(
          reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-1" }, "bridge-run-0"),
        ).toBe("reviewed");
        const verified = startProjectDispatch(file, { ...owner, request: "dispatch-2" });
        verified.running();
        verified.finish("completed", 0);
        const stuck = startProjectDispatch(file, { ...owner, request: "dispatch-3" });
        stuck.running();
        const started = Date.now();
        const { outcome } = await runReviewWithSettle(file, {
          fetchCheckpoint: async () => {
            throw new Error("Worker checkpoint unavailable");
          },
          fetchSnapshot: async () => {
            throw new Error("Snapshot unavailable for this dispatch");
          },
          before: { newestVersionId: artifact.id, publishable: null },
          settleTimeoutMs: 400,
        });
        expect(outcome).toBe("error:Snapshot unavailable for this dispatch");
        expect(Date.now() - started).toBeLessThan(25_000);
      });
    },
  );

  it(
    "does not wait on a stale in-flight row an orphan sweep would already call interrupted (cycle 132)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync132(async (file) => {
        // A 'running' row untouched beyond the 660s stale horizon
        // belongs to a dead web process, not to work the worker is
        // executing; the review must not burn its settle budget
        // on it.
        const { scope, artifact } = publishSite(file, siteFiles132());
        expect(
          reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-1" }, "bridge-run-0"),
        ).toBe("reviewed");
        const verified = startProjectDispatch(file, { ...owner, request: "dispatch-2" });
        verified.running();
        verified.finish("completed", 0);
        const stale = startProjectDispatch(file, { ...owner, request: "dispatch-stale" });
        stale.running();
        const db = openProjectWorkerDatabase(file);
        try {
          db.prepare("UPDATE worker_dispatches SET updated = ? WHERE id = ?")
            .run(Date.now() - 700_000, "dispatch-stale");
        } finally {
          db.close();
        }
        const changed = siteFiles132();
        changed.set("index.html", page("<h1>Finished site</h1>"));
        const started = Date.now();
        const { outcome } = await runReviewWithSettle(file, {
          fetchCheckpoint: async () => "dispatch-2",
          fetchSnapshot: async (_scope, dispatch) => {
            if (dispatch !== "dispatch-2")
              throw new Error("Snapshot unavailable for this dispatch");
            return { files: changed };
          },
          before: { newestVersionId: artifact.id, publishable: null },
          settleTimeoutMs: 20_000,
        });
        expect(outcome).toBe("reviewed");
        expect(Date.now() - started).toBeLessThan(10_000);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions[0]?.dispatch).toBe("dispatch-2");
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
      });
    },
  );
});

describe("reviewBridgeProjectAfterRun repair-progress fingerprints (item 17)", () => {
  // The Munich requalification shape (run_84310457): an assembled
  // site whose entry page links a section anchor that no element
  // carries. Publication refuses on the dangling anchor.
  const brokenSite = (anchor: string) =>
    new Map<string, Uint8Array>([
      [
        "index.html",
        Buffer.from(
          `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body><nav><a href="#${anchor}">Section</a></nav><main><section><h2>Welcome</h2></section></main></body></html>`,
        ),
      ],
      ["styles.css", Buffer.from("body { margin: 0; }")],
    ]);
  const fixedSite = () =>
    new Map<string, Uint8Array>([
      [
        "index.html",
        Buffer.from(
          `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body><nav><a href="#team">Section</a></nav><main><section id="team"><h2>Welcome</h2></section></main></body></html>`,
        ),
      ],
      ["styles.css", Buffer.from("body { margin: 0; }")],
    ]);

  async function withDbAsync(run: (file: string) => Promise<void>) {
    const root = mkdtempSync(join(tmpdir(), "orba-bridge-item17-"));
    try {
      await run(join(root, "state.sqlite"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  function seedDispatch(file: string) {
    const dispatch = startProjectDispatch(file, { ...owner, request: "dispatch-1" });
    dispatch.running();
    dispatch.finish("completed", 0);
  }

  async function runReview17(
    file: string,
    files: Map<string, Uint8Array>,
    opts: {
      refusedDigest?: string | null;
      renderedReview?: (
        files: ReadonlyMap<string, Uint8Array>,
        signal: AbortSignal,
      ) => Promise<RenderedReviewResult>;
    } = {},
  ) {
    vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", file);
    try {
      return await reviewBridgeProjectAfterRun({
        tenantId: owner.tenant,
        userId: owner.owner,
        conversationId: owner.conversation,
        runId: owner.run,
        before: null,
        preferredDispatch: "dispatch-1",
        signal: new AbortController().signal,
        ...(opts.refusedDigest !== undefined
          ? { refusedDigest: opts.refusedDigest }
          : {}),
        deps: {
          fetchCheckpoint: (async () => "dispatch-1") as never,
          fetchSnapshot: (async () => ({ files })) as never,
          settlePollMs: 25,
          settleTimeoutMs: 2_000,
          ...(opts.renderedReview ? { renderedReview: opts.renderedReview } : {}),
        },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it(
    "an unchanged deliverable after a repair pass short-circuits the re-review (no second gate verdict)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        seedDispatch(file);
        const first = await runReview17(file, brokenSite("team"));
        expect(first.outcome.startsWith("error:")).toBe(true);
        expect(first.problems[0]).toContain("#team");
        expect(first.digest).toMatch(/^[a-f0-9]{64}$/);
        const recorded = projectDelivery(
          file, owner.tenant, owner.owner, owner.conversation,
        );
        expect(recorded?.deliveryFailure).not.toBeNull();

        const second = await runReview17(file, brokenSite("team"), {
          refusedDigest: first.digest,
        });
        // The gates were NOT re-run: a re-run could only have
        // reproduced the error outcome. The verdict is the
        // no-progress short-circuit, carrying the same
        // fingerprint, and the first review's failure record
        // stands untouched (this review records nothing).
        expect(second.outcome).toBe("no-repair-progress");
        expect(second.noRepairProgress).toBe(true);
        expect(second.digest).toBe(first.digest);
        expect(second.problems).toEqual([]);
        const after = projectDelivery(
          file, owner.tenant, owner.owner, owner.conversation,
        );
        expect(after?.versions ?? []).toEqual([]);
        expect(after?.deliveryFailure?.reason).toBe(recorded?.deliveryFailure?.reason);
        expect(after?.deliveryFailure?.run).toBe(recorded?.deliveryFailure?.run);
      });
    },
  );

  it(
    "a changed deliverable is re-reviewed in full and can pass",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        seedDispatch(file);
        const first = await runReview17(file, brokenSite("team"));
        expect(first.outcome.startsWith("error:")).toBe(true);

        const second = await runReview17(file, fixedSite(), {
          refusedDigest: first.digest,
        });
        expect(second.noRepairProgress).toBeUndefined();
        expect(second.outcome).toBe("reviewed");
        expect(second.digest).not.toBe(first.digest);
        const after = projectDelivery(
          file, owner.tenant, owner.owner, owner.conversation,
        );
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
      });
    },
  );

  it(
    "a changed-but-still-failing deliverable gets the normal refusal, not the short-circuit",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        seedDispatch(file);
        const first = await runReview17(file, brokenSite("team"));
        expect(first.outcome.startsWith("error:")).toBe(true);

        const second = await runReview17(file, brokenSite("prices"), {
          refusedDigest: first.digest,
        });
        expect(second.noRepairProgress).toBeUndefined();
        expect(second.outcome.startsWith("error:")).toBe(true);
        expect(second.problems[0]).toContain("#prices");
        expect(second.digest).not.toBe(first.digest);
      });
    },
  );

  it(
    "a refusal resting on an unavailable rendered review carries no fingerprint, so the re-review judges in full (item 17 refinement)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        seedDispatch(file);
        // The site itself is sound; the first review refuses
        // only because the rendered review could not run — a
        // transient infrastructure result (browser launch
        // failure, budget exhaustion, caller abort) that is not
        // a function of the deliverable's bytes.
        const first = await runReview17(file, fixedSite(), {
          renderedReview: async () => ({
            status: "unavailable",
            problems: [],
            evidence: [],
            reason: "the headless browser could not be launched",
          }),
        });
        expect(first.outcome.startsWith("error:")).toBe(true);
        expect(first.reason).toContain("could not run");
        expect(first.refusalClass).toBe("integrity");
        // No fingerprint is handed forward: the pipeline
        // carries `review.digest ?? null`, which is null here,
        // so its post-repair re-review cannot short-circuit on
        // a verdict the bytes never determined.
        expect(first.digest).toBeUndefined();

        // The repair pass leaves the bytes identical, and the
        // re-review is invoked exactly as the pipeline invokes
        // it (refusedDigest = first.digest ?? null). With the
        // rendered review able to run again, the gate judges in
        // full and the very same bytes pass — no no-progress
        // verdict.
        const second = await runReview17(file, fixedSite(), {
          refusedDigest: first.digest ?? null,
          renderedReview: async () => ({
            status: "passed",
            problems: [],
            evidence: [],
          }),
        });
        expect(second.noRepairProgress).toBeUndefined();
        expect(second.outcome).toBe("reviewed");
        const after = projectDelivery(
          file, owner.tenant, owner.owner, owner.conversation,
        );
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
      });
    },
  );
});

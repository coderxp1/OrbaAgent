import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectDelivery } from "./project-worker-artifacts";
import { startProjectDispatch } from "./project-worker-state";
import {
  reviewBridgeArtifact,
  reviewBridgeProjectAfterRun,
} from "./bridge-project-review";
import { publishProjectSnapshot } from "./project-worker-artifacts";

const owner = {
  tenant: "tenant-a",
  owner: "owner-a",
  conversation: "session_1796700000000",
  run: "run-1",
};

const page = (body: string) =>
  Buffer.from(
    `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body>${body}</body></html>`,
  );

const siteFiles = (body = "<h1>Hello</h1>") =>
  new Map<string, Uint8Array>([
    ["index.html", page(body)],
    ["styles.css", Buffer.from("body { margin: 0; }")],
  ]);

/** Publish a version for dispatch-1 the way the delivery route
 * does (no review row), optionally pre-review it, then settle a
 * later completed dispatch-2 with no artifact — the state a run
 * leaves when its newest work was never captured. */
function publishThenAdvance(
  file: string,
  { preReview = false } = {},
) {
  const first = startProjectDispatch(file, { ...owner, request: "dispatch-1" });
  const scope = { tenant: owner.tenant, owner: owner.owner, project: first.project };
  first.running();
  first.finish("completed", 0);
  const artifact = publishProjectSnapshot(file, scope, "dispatch-1", siteFiles());
  if (preReview)
    expect(
      reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-1" }, "bridge-run-0"),
    ).toBe("reviewed");
  const second = startProjectDispatch(file, { ...owner, request: "dispatch-2" });
  second.running();
  second.finish("completed", 0);
  return { scope, artifact };
}

function settleDispatch(file: string, request: string) {
  const dispatch = startProjectDispatch(file, { ...owner, request });
  dispatch.running();
  dispatch.finish("completed", 0);
  return dispatch;
}

async function withDbAsync(run: (file: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "orba-bridge-recovery-"));
  try {
    await run(join(root, "state.sqlite"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

type FetchSnapshotFake = (
  scope: unknown,
  dispatch: string,
) => Promise<{ files: Map<string, Uint8Array> }>;

async function runReview(
  file: string,
  fetchSnapshot: FetchSnapshotFake,
  fetchCheckpoint: (scope: unknown) => Promise<string | null>,
  before: { newestVersionId: string | null; publishable: string | null } | null = null,
  preferredDispatch: string | null = "dispatch-2",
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
        fetchCheckpoint: fetchCheckpoint as never,
      },
    });
  } finally {
    delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  }
}

const unavailable = async (): Promise<{ files: Map<string, Uint8Array> }> => {
  throw new Error("Snapshot unavailable for this dispatch");
};

// Cycle 150 (ChatGPT reply #23, decision A): when every recorded
// anchor fails at the fetch with the snapshot-unavailability
// infrastructure failure, the review gets ONE bounded recovery —
// it asks the worker for its checkpoint again and recaptures the
// intended deliverable under the dispatch that checkpoint names
// now, with run ownership and journal currency verified, through
// the same gates. Battery attempt 22 build 4 (run_049fa022) is
// the incident: the final completion pass's review anchored on a
// dispatch the worker's checkpoint had already advanced past,
// every fetch collapsed into "Snapshot unavailable for this
// dispatch", and the run closed as a delivery failure with the
// finished site never judged.
describe("reviewBridgeProjectAfterRun snapshot recovery (cycle 150)", () => {
  it(
    "recaptures the intended deliverable under the advanced checkpoint and publishes it on a passing review",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishThenAdvance(file);
        const attempted: string[] = [];
        let checkpointCalls = 0;
        const result = await runReview(
          file,
          async (_scope, dispatch) => {
            attempted.push(dispatch);
            if (dispatch !== "dispatch-3") return unavailable();
            return { files: siteFiles("<h1>Hello, updated</h1>") };
          },
          async () => {
            checkpointCalls += 1;
            if (checkpointCalls === 1) return "dispatch-2";
            // The late settlement (the cycle-132 shape): a
            // further dispatch of this same run settles after
            // the anchor fetches failed, and the worker's
            // checkpoint advances to it — the recapture's
            // candidate, recorded in this conversation's
            // journal by the time the re-query is answered.
            settleDispatch(file, "dispatch-3");
            return "dispatch-3";
          },
          { newestVersionId: artifact.id, publishable: null },
        );
        // The failed anchor is fetched (with its one
        // materialization retry), then exactly ONE recovery
        // fetch under the recaptured dispatch.
        expect(attempted).toEqual(["dispatch-2", "dispatch-2", "dispatch-3"]);
        expect(result.outcome).toBe("reviewed");
        expect(result.snapshotRecovered).toBe(true);
        expect(result.infrastructureFailure).toBeUndefined();
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions[0]?.dispatch).toBe("dispatch-3");
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
      });
    },
  );

  it(
    "spends the recovery once: a still-unavailable recapture closes with the infrastructure failure and publishes nothing",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishThenAdvance(file, { preReview: true });
        const attempted: string[] = [];
        const result = await runReview(
          file,
          async (_scope, dispatch) => {
            attempted.push(dispatch);
            return unavailable();
          },
          // The checkpoint still names the same dispatch: the
          // recapture is a fresh fetch of the same immutable
          // dispatch — and it is the last one.
          async () => "dispatch-2",
          { newestVersionId: artifact.id, publishable: null },
        );
        // Initial fetch + materialization retry + exactly ONE
        // recovery fetch. No fourth attempt exists.
        expect(attempted).toEqual(["dispatch-2", "dispatch-2", "dispatch-2"]);
        expect(result.outcome).toBe("error:Snapshot unavailable for this dispatch");
        // The failure is classified as infrastructure, never as
        // a content refusal: no refusal class or category rides
        // with it.
        expect(result.infrastructureFailure).toBe(true);
        expect(result.refusalClass).toBeUndefined();
        expect(result.refusalCategory).toBeUndefined();
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
        expect(after?.versions[0]?.id).toBe(artifact.id);
      });
    },
  );

  it(
    "refuses the recovery when the checkpoint names a dispatch this conversation never recorded",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishThenAdvance(file, { preReview: true });
        const attempted: string[] = [];
        let checkpointCalls = 0;
        const result = await runReview(
          file,
          async (_scope, dispatch) => {
            attempted.push(dispatch);
            return unavailable();
          },
          async () => {
            checkpointCalls += 1;
            // A foreign dispatch — another conversation's work,
            // or a state this run never produced. Ownership is
            // the journal's, and this conversation's journal has
            // no such row.
            return checkpointCalls === 1 ? "dispatch-2" : "dispatch-foreign";
          },
          { newestVersionId: artifact.id, publishable: null },
        );
        // The foreign dispatch is never even fetched.
        expect(attempted).toEqual(["dispatch-2", "dispatch-2"]);
        expect(result.outcome).toBe("error:Snapshot unavailable for this dispatch");
        expect(result.infrastructureFailure).toBe(true);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
      });
    },
  );

  it(
    "refuses the recovery when the checkpoint names an older dispatch than the journal's newest completed one",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishThenAdvance(file, { preReview: true });
        settleDispatch(file, "dispatch-3");
        const attempted: string[] = [];
        let checkpointCalls = 0;
        const result = await runReview(
          file,
          async (_scope, dispatch) => {
            attempted.push(dispatch);
            return unavailable();
          },
          async () => {
            checkpointCalls += 1;
            // The re-query names dispatch-2 — an earlier state
            // of the same workspace. Substituting it would judge
            // (and could publish) pre-repair content under this
            // run's name.
            return checkpointCalls === 1 ? "dispatch-3" : "dispatch-2";
          },
          { newestVersionId: artifact.id, publishable: null },
          "dispatch-3",
        );
        expect(attempted).toEqual(["dispatch-3", "dispatch-3"]);
        expect(result.outcome).toBe("error:Snapshot unavailable for this dispatch");
        expect(result.infrastructureFailure).toBe(true);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
      });
    },
  );

  it(
    "earns no recovery for an integrity failure — the checkpoint is not even re-queried",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishThenAdvance(file, { preReview: true });
        let checkpointCalls = 0;
        const result = await runReview(
          file,
          async () => {
            throw new Error("Snapshot integrity check failed");
          },
          async () => {
            checkpointCalls += 1;
            return "dispatch-2";
          },
          { newestVersionId: artifact.id, publishable: null },
        );
        expect(checkpointCalls).toBe(1);
        expect(result.outcome).toBe("error:Snapshot integrity check failed");
        expect(result.infrastructureFailure).toBeUndefined();
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
      });
    },
  );

  it(
    "earns no recovery when a fetched publication was refused — a content verdict is never substituted around",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishThenAdvance(file, { preReview: true });
        let checkpointCalls = 0;
        const broken = new Map<string, Uint8Array>([
          [
            "index.html",
            Buffer.from(
              `<!doctype html>\n<html><head><title>t</title></head><body><h1>Hello</h1><script src="main.js"></script></body></html>`,
            ),
          ],
        ]);
        const result = await runReview(
          file,
          async () => ({ files: broken }),
          async () => {
            checkpointCalls += 1;
            return "dispatch-2";
          },
          { newestVersionId: artifact.id, publishable: null },
        );
        // The snapshot WAS fetched and the store's gate refused
        // it (the referenced script does not exist): that
        // refusal is the review's outcome, and no checkpoint
        // re-query follows it.
        expect(checkpointCalls).toBe(1);
        expect(result.outcome).toMatch(/^error:Project publication refused/);
        expect(result.infrastructureFailure).toBeUndefined();
      });
    },
  );
});

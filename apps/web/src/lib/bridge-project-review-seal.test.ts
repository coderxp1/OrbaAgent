import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  projectDelivery,
  readProjectArchive,
} from "./project-worker-artifacts";
import { startProjectDispatch } from "./project-worker-state";
import {
  reconcileBridgeProjectDelivery,
  reviewBridgeProjectAfterRun,
} from "./bridge-project-review";

/**
 * Cycle 134: the seal. The worker's replay checkpoint names the
 * last SETTLED dispatch regardless of exit code (cycle 123); the
 * store's currency guard publishes only the newest VERIFIED
 * dispatch. A run whose final command settles non-zero (attempt
 * 14 build 1, run_571a024d: the repair segment's closing probe
 * exited 2 after fixing the site) leaves the only fetchable
 * snapshot anchored on a row the guard can never accept, and the
 * genuinely verified work behind it unfetchable — a stable
 * deadlock the plain review and reconciliation both reproduced.
 * The review now seals the shape: one no-op platform dispatch
 * advances both pointers over byte-identical state, and the
 * gated snapshot publishes under the seal.
 */

const owner = {
  tenant: "tenant-a",
  owner: "owner-a",
  conversation: "session_1797139236797",
  run: "run-1",
};

const page = (body: string) =>
  Buffer.from(
    `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body>${body}</body></html>`,
  );

const siteFiles = (body = "<h1>Costa Azul</h1>") =>
  new Map<string, Uint8Array>([
    ["index.html", page(body)],
    ["styles.css", Buffer.from("body { margin: 0; }")],
  ]);

async function withDbAsync(run: (file: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "orba-bridge-seal-"));
  try {
    await run(join(root, "state.sqlite"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function finishDispatch(
  file: string,
  request: string,
  state: "completed" | "failed",
  exitCode: number | null,
) {
  const dispatch = startProjectDispatch(file, { ...owner, request });
  dispatch.running();
  dispatch.finish(state, exitCode);
  return dispatch;
}

/** A fake single-flight worker: it serves snapshots only for the
 * dispatch its replay checkpoint names, and its checkpoint
 * advances to the seal dispatch when the seal is issued — the
 * real worker's behavior under a `true` command, with the
 * journal row written through the real dispatch path. */
function fakeWorker(file: string, files: Map<string, Uint8Array>) {
  const state = {
    checkpoint: null as string | null,
    files,
    sealCalls: 0,
    snapshotCalls: [] as string[],
    sealId: "dispatch-seal",
    mutateOnSeal: null as Map<string, Uint8Array> | null,
    sealSucceeds: true,
  };
  const fetchCheckpoint = async () => state.checkpoint;
  const fetchSnapshot = async (_scope: unknown, dispatch: string) => {
    state.snapshotCalls.push(dispatch);
    if (dispatch !== state.checkpoint)
      throw new Error("Snapshot unavailable for this dispatch");
    return { files: state.files };
  };
  const sealDispatch = async () => {
    state.sealCalls += 1;
    if (!state.sealSucceeds) return null;
    const seal = startProjectDispatch(file, { ...owner, request: state.sealId });
    seal.running();
    seal.finish("completed", 0);
    state.checkpoint = state.sealId;
    if (state.mutateOnSeal) state.files = state.mutateOnSeal;
    return state.sealId;
  };
  return { state, fetchCheckpoint, fetchSnapshot, sealDispatch };
}

type Worker = ReturnType<typeof fakeWorker>;

async function runReview(
  file: string,
  worker: Worker,
  opts: { settleTimeoutMs?: number } = {},
) {
  process.env.ORBA_PROJECT_WORKER_STATE_DB = file;
  try {
    return await reviewBridgeProjectAfterRun({
      tenantId: owner.tenant,
      userId: owner.owner,
      conversationId: owner.conversation,
      runId: "run-1",
      before: null,
      preferredDispatch: null,
      signal: new AbortController().signal,
      deps: {
        fetchSnapshot: worker.fetchSnapshot as never,
        fetchCheckpoint: worker.fetchCheckpoint as never,
        sealDispatch: worker.sealDispatch as never,
        settlePollMs: 25,
        settleTimeoutMs: opts.settleTimeoutMs ?? 2_000,
      },
    });
  } finally {
    delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  }
}

/** The incident's dispatch sequence: dispatch-1 completed
 * verified work; the run's final command (dispatch-2) settled
 * with exit 2, so the worker checkpoint names dispatch-2 while
 * its store row is terminal 'failed'. No versions exist. */
function incidentSetup(file: string) {
  finishDispatch(file, "dispatch-1", "completed", 0);
  finishDispatch(file, "dispatch-2", "failed", 2);
  const worker = fakeWorker(file, siteFiles());
  worker.state.checkpoint = "dispatch-2";
  return worker;
}

describe("bridge review seal (cycle 134)", () => {
  it(
    "publishes the gated snapshot under a seal dispatch when the run's final command settled non-zero (the incident)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const worker = incidentSetup(file);
        const { outcome } = await runReview(file, worker);
        expect(outcome).toBe("reviewed");
        // Exactly one seal, and the snapshot was fetched exactly
        // twice: the gated pre-seal fetch and the post-seal
        // re-verification fetch.
        expect(worker.state.sealCalls).toBe(1);
        expect(worker.state.snapshotCalls).toEqual(["dispatch-2", "dispatch-seal"]);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
        expect(after?.versions[0]?.dispatch).toBe("dispatch-seal");
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
        expect(after?.deliveryFailure).toBeNull();
        // The published bytes are the pre-seal snapshot's bytes,
        // byte for byte.
        const bytes = readProjectArchive(
          file,
          { tenant: owner.tenant, owner: owner.owner, project: after!.project },
          after!.versions[0]!.id,
        );
        expect(bytes).toBeDefined();
        const unzipped = unzipSync(bytes!);
        expect(new TextDecoder().decode(unzipped["index.html"])).toBe(
          new TextDecoder().decode(siteFiles().get("index.html")!),
        );
        expect(new TextDecoder().decode(unzipped["styles.css"])).toBe(
          new TextDecoder().decode(siteFiles().get("styles.css")!),
        );
      });
    },
  );

  it(
    "refuses when the workspace changes between the gated fetch and the seal (digest mismatch)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const worker = incidentSetup(file);
        worker.state.mutateOnSeal = siteFiles("<h1>Changed under the review</h1>");
        const { outcome } = await runReview(file, worker);
        expect(outcome.startsWith("error:Project artifact publication denied")).toBe(true);
        expect(outcome).toContain("workspace changed");
        expect(worker.state.sealCalls).toBe(1);
        // Nothing was published — not under the seal, not under
        // any other anchor.
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(0);
        expect(after?.currentPreview).toBeNull();
      });
    },
  );

  it(
    "never seals a verified anchor: a newer verified dispatch's veto stands",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        // The checkpoint attests dispatch-1 (verified), but a
        // newer verified dispatch-2 exists: the guard's denial
        // is its legitimate veto of an older state, not the
        // settled-but-unverified shape, and the seal must not
        // fire to override it.
        finishDispatch(file, "dispatch-1", "completed", 0);
        finishDispatch(file, "dispatch-2", "completed", 0);
        const worker = fakeWorker(file, siteFiles());
        worker.state.checkpoint = "dispatch-1";
        const { outcome } = await runReview(file, worker);
        expect(outcome).toBe("error:Project artifact publication denied");
        expect(worker.state.sealCalls).toBe(0);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(0);
      });
    },
  );

  it(
    "never seals while a dispatch is still in flight",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const worker = incidentSetup(file);
        // A further command of the project is still executing:
        // sealing now would let it settle afterwards and advance
        // the checkpoint past the seal, stranding its state.
        const tail = startProjectDispatch(file, { ...owner, request: "dispatch-3" });
        tail.running();
        const { outcome } = await runReview(file, worker, { settleTimeoutMs: 400 });
        expect(outcome).toBe("error:Project artifact publication denied");
        expect(worker.state.sealCalls).toBe(0);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(0);
      });
    },
  );

  it(
    "falls back to the honest denial when the seal itself cannot be issued, and tries at most one seal",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const worker = incidentSetup(file);
        worker.state.sealSucceeds = false;
        const { outcome } = await runReview(file, worker);
        expect(outcome).toBe("error:Project artifact publication denied");
        // The attempt's internal retry re-denies identically; it
        // must not issue a second seal.
        expect(worker.state.sealCalls).toBe(1);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(0);
        expect(after?.deliveryFailure?.reason).toContain("Project artifact publication denied");
      });
    },
  );

  it(
    "reconciliation recovers the stranded verified dispatch through the seal, then reports current",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        // The incident as reconciliation meets it on a later
        // conversation load: dispatch-1's verified work is
        // stranded (no version), the checkpoint sits on the
        // settled-failed dispatch-2, and the plain review
        // re-strands identically on every load.
        const worker = incidentSetup(file);
        const deps = {
          fetchSnapshot: worker.fetchSnapshot as never,
          fetchCheckpoint: worker.fetchCheckpoint as never,
          sealDispatch: worker.sealDispatch as never,
          hasRunInFlight: () => false,
        };
        process.env.ORBA_PROJECT_WORKER_STATE_DB = file;
        try {
          const first = await reconcileBridgeProjectDelivery({
            tenantId: owner.tenant,
            userId: owner.owner,
            conversationId: owner.conversation,
            deps,
          });
          expect(first.outcome).toBe("reviewed");
          const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
          expect(after?.versions).toHaveLength(1);
          expect(after?.versions[0]?.dispatch).toBe("dispatch-seal");
          expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
          expect(after?.currentPreview).toBe(after?.versions[0]?.id);
          expect(worker.state.sealCalls).toBe(1);
          // No loop: with the work collected, the next load is a
          // cheap store-side "current" and the worker is not
          // asked again.
          const second = await reconcileBridgeProjectDelivery({
            tenantId: owner.tenant,
            userId: owner.owner,
            conversationId: owner.conversation,
            deps,
          });
          expect(second.outcome).toBe("current");
          expect(worker.state.sealCalls).toBe(1);
        } finally {
          delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
        }
      });
    },
  );
});

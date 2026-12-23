import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  bridgeProjectState,
  reconcileBridgeProjectDelivery,
  reviewBridgeArtifact,
  reviewBridgeProjectAfterRun,
} from "./bridge-project-review";
import {
  projectDelivery,
  projectDispatchDigestAttestation,
  projectUnpublishedVerifiedDispatch,
  publishProjectSnapshot,
  recordProjectDeliveryFailure,
} from "./project-worker-artifacts";
import { startProjectDispatch } from "./project-worker-state";

/**
 * Regression suite for the silent non-delivery of battery
 * attempt 16 build 2 (2026-12-16, diagnosis:
 * evidence/BATTERY16-BUILD2-MOD-DIAGNOSIS.md). A modification
 * run dispatched two commands, the deliverable-closure digest
 * came back byte-identical to the reviewed version's manifest,
 * and the review's unchanged-verified shortcut closed the run
 * as already-reviewed: a run success that cleared the
 * delivery-failure record, engaged no repair and no honest
 * close, and left the run's own dispatch stranded for
 * reconciliation on every panel load. The five tests are the
 * diagnosis's regression list, in its order.
 */

const owner = {
  tenant: "tenant-a",
  owner: "owner-a",
  conversation: "session_1797475959565",
  run: "run-mod",
};

const page = (body: string) =>
  Buffer.from(
    `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body>${body}</body></html>`,
  );

const siteFiles = () =>
  new Map<string, Uint8Array>([
    ["index.html", page("<h1>Zahnarztpraxis Isar</h1>")],
    ["styles.css", Buffer.from("body { margin: 0; }")],
  ]);

/** Publish the site's first version the way the delivery route
 * does and review it, so the project starts every test with one
 * reviewed, promoted version anchored on dispatch-1. */
function publishReviewedSite(file: string) {
  const dispatch = startProjectDispatch(file, { ...owner, request: "dispatch-1" });
  const scope = { tenant: owner.tenant, owner: owner.owner, project: dispatch.project };
  dispatch.running();
  dispatch.finish("completed", 0);
  const artifact = publishProjectSnapshot(file, scope, "dispatch-1", siteFiles());
  expect(
    reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-1" }, "bridge-run-1"),
  ).toBe("reviewed");
  return { scope, artifact };
}

/** One more completed, verified dispatch with no artifact — a
 * later run's commands, settled. */
function finishVerifiedDispatch(file: string, request: string) {
  const dispatch = startProjectDispatch(file, { ...owner, request });
  dispatch.running();
  dispatch.finish("completed", 0);
  return dispatch;
}

async function withDbAsync(run: (file: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "orba-bridge-unchanged-"));
  try {
    await run(join(root, "state.sqlite"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function runReview(
  file: string,
  fetchSnapshot: (scope: unknown, dispatch: string) => Promise<{ files: Map<string, Uint8Array> }>,
  before: { newestVersionId: string | null; publishable: string | null } | null,
  preferredDispatch: string | null,
  fetchCheckpoint?: (scope: unknown) => Promise<string | null>,
) {
  process.env.ORBA_PROJECT_WORKER_STATE_DB = file;
  try {
    return await reviewBridgeProjectAfterRun({
      tenantId: owner.tenant,
      userId: owner.owner,
      conversationId: owner.conversation,
      runId: owner.run,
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

async function runReconcile(
  file: string,
  fakes: {
    fetchSnapshot?: (
      scope: unknown,
      dispatch: string,
    ) => Promise<{ files: Map<string, Uint8Array> }>;
    fetchCheckpoint?: (scope: unknown) => Promise<string | null>;
  },
) {
  process.env.ORBA_PROJECT_WORKER_STATE_DB = file;
  try {
    return await reconcileBridgeProjectDelivery({
      tenantId: owner.tenant,
      userId: owner.owner,
      conversationId: owner.conversation,
      deps: {
        hasRunInFlight: () => false,
        ...(fakes.fetchSnapshot ? { fetchSnapshot: fakes.fetchSnapshot as never } : {}),
        ...(fakes.fetchCheckpoint ? { fetchCheckpoint: fakes.fetchCheckpoint as never } : {}),
      },
    });
  } finally {
    delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  }
}

describe("unchanged deliverable after a change-attempting run (attempt 16 build 2)", () => {
  it(
    "(i) a modification run whose commands change only a non-closure file is not already-reviewed",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishReviewedSite(file);
        const before = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        // A delivery failure recorded by an earlier run: the
        // unchanged verdict must not clear it (the incident's
        // outcome cleared exactly this record).
        expect(
          recordProjectDeliveryFailure(
            file,
            owner.tenant,
            owner.owner,
            owner.conversation,
            "an earlier run's unpublished work",
            "run-earlier",
          ),
        ).toBe(true);
        finishVerifiedDispatch(file, "dispatch-2");
        // The run's commands rewrote a working file the entry
        // page never references: the deliverable closure is
        // byte-identical to the reviewed version's, the
        // workspace is not.
        const touched = siteFiles();
        touched.set("notes.txt", Buffer.from("appointment section drafted here\n"));
        const { outcome } = await runReview(
          file,
          async () => ({ files: touched }),
          before,
          "dispatch-2",
          async () => "dispatch-2",
        );
        expect(outcome).toBe("unchanged-unattested");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        // No revision manufactured, the reviewed preview
        // unmoved — and the failure record still standing.
        expect(after?.versions).toHaveLength(1);
        expect(after?.currentPreview).toBe(artifact.id);
        expect(after?.deliveryFailure?.reason).toBe("an earlier run's unpublished work");
        // The digest identity is attested against the run's
        // dispatch, so reconciliation never chases it.
        const attestation = projectDispatchDigestAttestation(
          file,
          owner.tenant,
          owner.owner,
          owner.conversation,
          "dispatch-2",
        );
        expect(attestation?.version).toBe(artifact.id);
        expect(attestation?.digest).toBe(after?.versions[0]?.reviewManifest);
        expect(
          projectUnpublishedVerifiedDispatch(file, owner.tenant, owner.owner, owner.conversation),
        ).toBeUndefined();
      });
    },
  );

  it(
    "(ii) a modification run whose commands change nothing is not already-reviewed",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishReviewedSite(file);
        const before = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        expect(
          recordProjectDeliveryFailure(
            file,
            owner.tenant,
            owner.owner,
            owner.conversation,
            "an earlier run's unpublished work",
            "run-earlier",
          ),
        ).toBe(true);
        finishVerifiedDispatch(file, "dispatch-2");
        // Byte-identical workspace: the commands were no-ops
        // against the deliverable (a sed that matched nothing,
        // a write that reverted). The verdict must be the same
        // as (i) — the platform cannot tell the two apart, and
        // must not resolve either in the agent's favour.
        const { outcome } = await runReview(
          file,
          async () => ({ files: siteFiles() }),
          before,
          "dispatch-2",
          async () => "dispatch-2",
        );
        expect(outcome).toBe("unchanged-unattested");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
        expect(after?.currentPreview).toBe(artifact.id);
        expect(after?.deliveryFailure?.reason).toBe("an earlier run's unpublished work");
        expect(
          projectDispatchDigestAttestation(
            file,
            owner.tenant,
            owner.owner,
            owner.conversation,
            "dispatch-2",
          )?.version,
        ).toBe(artifact.id);
      });
    },
  );

  it(
    "(iii) a plain chat run over an unchanged project is still already-reviewed, with no failure record",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishReviewedSite(file);
        const before = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        expect(
          recordProjectDeliveryFailure(
            file,
            owner.tenant,
            owner.owner,
            owner.conversation,
            "an earlier run's unpublished work",
            "run-earlier",
          ),
        ).toBe(true);
        // No new dispatch at all: the turn dispatched nothing,
        // so the worker's checkpoint still names the reviewed
        // version's own dispatch. The identity here is the
        // whole story — already-reviewed, and its standing
        // clear of the failure record applies.
        const { outcome } = await runReview(
          file,
          async () => ({ files: siteFiles() }),
          before,
          null,
          async () => "dispatch-1",
        );
        expect(outcome).toBe("already-reviewed");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
        expect(after?.currentPreview).toBe(artifact.id);
        expect(after?.deliveryFailure).toBeNull();
        // The reviewed version's own dispatch needs no
        // attestation: it has a version.
        expect(
          projectDispatchDigestAttestation(
            file,
            owner.tenant,
            owner.owner,
            owner.conversation,
            "dispatch-1",
          ),
        ).toBeUndefined();
      });
    },
  );

  it(
    "(iv) reconciliation attests an identical stranded dispatch once and never re-strands it",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishReviewedSite(file);
        finishVerifiedDispatch(file, "dispatch-2");
        // The trailing lost-result command of the incident
        // shape: it holds the publishable pointer at null while
        // dispatch-2's verified work sits versionless.
        const lost = startProjectDispatch(file, { ...owner, request: "dispatch-3" });
        lost.running();
        lost.finish("interrupted");
        expect(
          projectUnpublishedVerifiedDispatch(file, owner.tenant, owner.owner, owner.conversation)
            ?.dispatch,
        ).toBe("dispatch-2");
        let snapshotCalls = 0;
        const fakes = {
          fetchCheckpoint: async () => "dispatch-2",
          fetchSnapshot: async () => {
            snapshotCalls++;
            return { files: siteFiles() };
          },
        };
        const first = await runReconcile(file, fakes);
        // The stranded state's deliverable is the reviewed
        // version's: nothing to collect, nothing manufactured —
        // and the attestation is now durable.
        expect(first.outcome).toBe("unchanged-unattested");
        expect(snapshotCalls).toBe(1);
        const attestation = projectDispatchDigestAttestation(
          file,
          owner.tenant,
          owner.owner,
          owner.conversation,
          "dispatch-2",
        );
        expect(attestation?.version).toBe(artifact.id);
        expect(
          projectUnpublishedVerifiedDispatch(file, owner.tenant, owner.owner, owner.conversation),
        ).toBeUndefined();
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
        expect(after?.currentPreview).toBe(artifact.id);
        // The next panel load does not even ask the worker:
        // the dispatch no longer strands.
        const second = await runReconcile(file, fakes);
        expect(second.outcome).toBe("current");
        expect(snapshotCalls).toBe(1);
      });
    },
  );

  it(
    "(v) a closure change after a reviewed version is reviewed and promoted (existing behaviour, pinned)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishReviewedSite(file);
        const before = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        finishVerifiedDispatch(file, "dispatch-2");
        const changed = siteFiles();
        changed.set(
          "index.html",
          page("<h1>Zahnarztpraxis Isar</h1><section><h2>Online-Terminanfrage</h2></section>"),
        );
        const { outcome } = await runReview(
          file,
          async () => ({ files: changed }),
          before,
          "dispatch-2",
          async () => "dispatch-2",
        );
        // Digest difference still forces the full path: fresh
        // review, a new version, promotion. The fix must not
        // weaken this direction.
        expect(outcome).toBe("reviewed");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(2);
        expect(after?.versions[0]?.dispatch).toBe("dispatch-2");
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
        expect(after?.currentPreview).not.toBe(artifact.id);
        expect(after?.deliveryFailure).toBeNull();
        // A dispatch with a version of its own is never
        // attested — the version is its record.
        expect(
          projectDispatchDigestAttestation(
            file,
            owner.tenant,
            owner.owner,
            owner.conversation,
            "dispatch-2",
          ),
        ).toBeUndefined();
      });
    },
  );
});

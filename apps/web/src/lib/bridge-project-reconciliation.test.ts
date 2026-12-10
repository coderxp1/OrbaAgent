import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  projectDelivery,
  publishProjectSnapshot,
  readProjectArchive,
} from "./project-worker-artifacts";
import { startProjectDispatch } from "./project-worker-state";
import {
  reconcileBridgeProjectDelivery,
  reviewBridgeArtifact,
} from "./bridge-project-review";
import { getChatRunStore } from "./chat-runs";
import { SnapshotRefusedError } from "./project-worker-snapshot";

const owner = {
  tenant: "tenant-a",
  owner: "owner-a",
  conversation: "session_1796869678798",
  run: "run-1",
};

const page = (body: string) =>
  Buffer.from(
    `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body>${body}</body></html>`,
  );

const siteFiles = (body: string) =>
  new Map<string, Uint8Array>([
    ["index.html", page(body)],
    ["styles.css", Buffer.from("body { margin: 0; }")],
  ]);

/** Publish an artifact the way the delivery route does for
 * agent-built projects: no visual manifest, hence no review row. */
function publishSite(file: string, request: string, files: Map<string, Uint8Array>) {
  const dispatch = startProjectDispatch(file, { ...owner, request });
  const scope = { tenant: owner.tenant, owner: owner.owner, project: dispatch.project };
  dispatch.running();
  dispatch.finish("completed", 0);
  const artifact = publishProjectSnapshot(file, scope, request, files);
  return { scope, artifact };
}

function finishDispatch(file: string, request: string, state: "completed" | "interrupted", exitCode: number | null = null) {
  const dispatch = startProjectDispatch(file, { ...owner, request });
  dispatch.running();
  dispatch.finish(state, exitCode);
  return dispatch;
}

/** The 2026-12-10 incident shape (battery restart build 2,
 * session_1796869678798): Part A's dispatch-1 was published,
 * reviewed and promoted; Part B's dispatch-2 completed verified
 * work that was never published; a trailing lost-result command
 * (dispatch-3, interrupted) holds the publishable pointer at
 * null, so every store surface reports a consistent reviewed
 * state while dispatch-2's work exists only in the worker. */
function incidentSetup(file: string) {
  const { scope, artifact } = publishSite(file, "dispatch-1", siteFiles("<h1>Part A</h1>"));
  expect(
    reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-1" }, "bridge-run-a"),
  ).toBe("reviewed");
  finishDispatch(file, "dispatch-2", "completed", 0);
  finishDispatch(file, "dispatch-3", "interrupted");
  const delivery = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
  // The gap, pinned: no publishable pointer, one reviewed version.
  expect(delivery?.publishable).toBeNull();
  expect(delivery?.versions).toHaveLength(1);
  expect(delivery?.currentPreview).toBe(artifact.id);
  return { scope, artifact };
}

async function withDbAsync(run: (file: string, root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "orba-reconcile-"));
  try {
    await run(join(root, "state.sqlite"), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

type WorkerFakes = {
  fetchSnapshot?: (scope: unknown, dispatch: string) => Promise<{ files: Map<string, Uint8Array> }>;
  fetchCheckpoint?: (scope: unknown) => Promise<string | null>;
};

async function runReconcile(
  file: string,
  fakes: WorkerFakes,
  hasRunInFlight: () => boolean = () => false,
) {
  process.env.ORBA_PROJECT_WORKER_STATE_DB = file;
  try {
    return await reconcileBridgeProjectDelivery({
      tenantId: owner.tenant,
      userId: owner.owner,
      conversationId: owner.conversation,
      deps: {
        hasRunInFlight,
        ...(fakes.fetchSnapshot ? { fetchSnapshot: fakes.fetchSnapshot as never } : {}),
        ...(fakes.fetchCheckpoint ? { fetchCheckpoint: fakes.fetchCheckpoint as never } : {}),
      },
    });
  } finally {
    delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  }
}

const changedFiles = () =>
  siteFiles("<h1>Part A</h1><section><h2>Online-Terminanfrage</h2></section>");

describe("reconcileBridgeProjectDelivery", () => {
  it(
    "(a) collects, reviews and promotes checkpoint-stranded work on a delivery-state request",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { scope } = incidentSetup(file);
        const snapshotDispatches: string[] = [];
        const { outcome } = await runReconcile(file, {
          fetchCheckpoint: async () => "dispatch-2",
          fetchSnapshot: async (_scope, dispatch) => {
            snapshotDispatches.push(dispatch);
            return { files: changedFiles() };
          },
        });
        expect(outcome).toBe("reviewed");
        expect(snapshotDispatches).toEqual(["dispatch-2"]);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(2);
        expect(after?.versions[0]?.dispatch).toBe("dispatch-2");
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
        expect(after?.deliveryFailure).toBeNull();
        // The promoted version's own bytes carry the stranded change.
        const bytes = readProjectArchive(file, scope, after!.versions[0]!.id);
        expect(bytes).toBeDefined();
        const html = new TextDecoder().decode(unzipSync(bytes!)["index.html"]);
        expect(html).toContain("Online-Terminanfrage");
      });
    },
  );

  it(
    "(b) is a no-op when the newest verified dispatch already has the newest version",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { scope, artifact } = publishSite(file, "dispatch-1", siteFiles("<h1>Part A</h1>"));
        expect(
          reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-1" }, "bridge-run-a"),
        ).toBe("reviewed");
        // A later verified dispatch, collected by the panel's
        // existing path: it has a version, so nothing is stranded
        // (the worker checkpoint names this very dispatch).
        publishSite(file, "dispatch-2", changedFiles());
        let workerCalls = 0;
        const { outcome } = await runReconcile(file, {
          fetchCheckpoint: async () => {
            workerCalls++;
            return "dispatch-2";
          },
          fetchSnapshot: async () => {
            workerCalls++;
            return { files: changedFiles() };
          },
        });
        expect(outcome).toBe("current");
        expect(workerCalls).toBe(0);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(2);
        expect(after?.deliveryFailure).toBeNull();
      });
    },
  );

  it(
    "(b2) ignores an older unpublished verified dispatch superseded by a newer version",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        // dispatch-1 finished verified work but was never
        // snapshotted; dispatch-2's state (which includes it,
        // the workspace is cumulative) was published and reviewed.
        finishDispatch(file, "dispatch-1", "completed", 0);
        const { scope, artifact } = publishSite(file, "dispatch-2", siteFiles("<h1>Current</h1>"));
        expect(
          reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-2" }, "bridge-run-a"),
        ).toBe("reviewed");
        let workerCalls = 0;
        const { outcome } = await runReconcile(file, {
          fetchCheckpoint: async () => {
            workerCalls++;
            return "dispatch-2";
          },
          fetchSnapshot: async () => {
            workerCalls++;
            return { files: siteFiles("<h1>Current</h1>") };
          },
        });
        expect(outcome).toBe("current");
        expect(workerCalls).toBe(0);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
        expect(after?.currentPreview).toBe(artifact.id);
        expect(after?.deliveryFailure).toBeNull();
      });
    },
  );

  it(
    "(c) records a delivery failure when the stranded work cannot be collected — no false pass",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = incidentSetup(file);
        const tooLarge = async () => {
          throw new SnapshotRefusedError(413, {
            error: "snapshot_too_large",
            bytes: 150 * 1024 * 1024,
            budget: 128 * 1024 * 1024,
            largest: [{ path: "assets/hero.png", bytes: 90 * 1024 * 1024 }],
          });
        };
        const { outcome } = await runReconcile(file, {
          fetchCheckpoint: async () => "dispatch-2",
          fetchSnapshot: tooLarge,
        });
        expect(outcome).toMatch(/^error:Snapshot too large/);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.deliveryFailure?.reason).toContain("Snapshot too large");
        // The previous version stays promoted and unrevised; the
        // failure record rides alongside it.
        expect(after?.versions).toHaveLength(1);
        expect(after?.currentPreview).toBe(artifact.id);
      });
    },
  );

  it(
    "(d) does not start while a chat run is in flight for the conversation",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        incidentSetup(file);
        let workerCalls = 0;
        const { outcome } = await runReconcile(
          file,
          {
            fetchCheckpoint: async () => {
              workerCalls++;
              return "dispatch-2";
            },
            fetchSnapshot: async () => {
              workerCalls++;
              return { files: changedFiles() };
            },
          },
          () => true,
        );
        expect(outcome).toBe("run-in-flight");
        expect(workerCalls).toBe(0);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
        expect(after?.deliveryFailure).toBeNull();
      });
    },
  );

  it(
    "(d2) the default in-flight test reads the durable chat-run journal",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file, root) => {
        incidentSetup(file);
        process.env.ORBA_CHAT_RUNS_DB_FILE = join(root, "runs.sqlite");
        try {
          const store = getChatRunStore();
          expect(store).toBeDefined();
          store!.start({
            runId: "run-live",
            traceId: "trace-live",
            conversationId: owner.conversation,
            tenantId: owner.tenant,
            userId: owner.owner,
          });
          let workerCalls = 0;
          const fakes: WorkerFakes = {
            fetchCheckpoint: async () => {
              workerCalls++;
              return "dispatch-2";
            },
            fetchSnapshot: async () => {
              workerCalls++;
              return { files: changedFiles() };
            },
          };
          // No hasRunInFlight override: the journal decides.
          process.env.ORBA_PROJECT_WORKER_STATE_DB = file;
          try {
            const blocked = await reconcileBridgeProjectDelivery({
              tenantId: owner.tenant,
              userId: owner.owner,
              conversationId: owner.conversation,
              deps: {
                fetchSnapshot: fakes.fetchSnapshot as never,
                fetchCheckpoint: fakes.fetchCheckpoint as never,
              },
            });
            expect(blocked.outcome).toBe("run-in-flight");
            expect(workerCalls).toBe(0);
            store!.finish("run-live", "completed");
            const done = await reconcileBridgeProjectDelivery({
              tenantId: owner.tenant,
              userId: owner.owner,
              conversationId: owner.conversation,
              deps: {
                fetchSnapshot: fakes.fetchSnapshot as never,
                fetchCheckpoint: fakes.fetchCheckpoint as never,
              },
            });
            expect(done.outcome).toBe("reviewed");
          } finally {
            delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
          }
          const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
          expect(after?.versions).toHaveLength(2);
          expect(after?.currentPreview).toBe(after?.versions[0]?.id);
        } finally {
          delete process.env.ORBA_CHAT_RUNS_DB_FILE;
        }
      });
    },
  );

  it(
    "(e) concurrent delivery-state requests share one reconciliation attempt",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        incidentSetup(file);
        let snapshotCalls = 0;
        const fakes: WorkerFakes = {
          fetchCheckpoint: async () => "dispatch-2",
          fetchSnapshot: async () => {
            snapshotCalls++;
            await new Promise((resolve) => setTimeout(resolve, 60));
            return { files: changedFiles() };
          },
        };
        const [first, second] = await Promise.all([
          runReconcile(file, fakes),
          runReconcile(file, fakes),
        ]);
        expect(first.outcome).toBe("reviewed");
        expect(second.outcome).toBe("reviewed");
        expect(snapshotCalls).toBe(1);
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(2);
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
      });
    },
  );
});

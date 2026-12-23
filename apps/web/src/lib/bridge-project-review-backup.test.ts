import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  bridgeProjectState,
  reviewBridgeArtifact,
  reviewBridgeProjectAfterRun,
} from "./bridge-project-review";
import {
  projectDelivery,
  publishProjectSnapshot,
  readProjectArchive,
} from "./project-worker-artifacts";
import { startProjectDispatch } from "./project-worker-state";

/**
 * Regression suite for the silent non-delivery variant found in
 * the Munich re-proof on cycle 142 (2026-12-17, diagnosis:
 * evidence/CYCLE142-MUNICH-REPROOF-DIAGNOSIS.md). The v1 fix
 * (fix/silent-nondelivery) covered a deliverable that did not
 * change at all; this variant's deliverable DID change — in the
 * workspace. The modification run first copied the site whole
 * into backups/site-before-booking-<time>/ and then edited
 * site/index.html. Entry-page selection (no root index.html:
 * subtree size, ties lexicographic) picked the backup copy —
 * equal subtree, "backups/…" sorts before "site/…" — so the
 * pre-change copy was published, reviewed and promoted as the
 * new version, the served preview showed none of the edit, and
 * the run closed as a success the v1 machinery could not see:
 * a version WAS promoted this run, with different bytes.
 *
 * The fix has three layers, and this suite pins the two
 * server-side ones end to end (the worker-side snapshot
 * exclusion of top-level backups/ trees is pinned in
 * services/computer-runtime projectSnapshot tests):
 *  1. entry selection never lets a backup-named candidate
 *     shadow a working candidate;
 *  2. publication refuses — loudly, with a recorded delivery
 *     failure — any snapshot whose selected entry moved away
 *     from the reviewed version's entry while that entry still
 *     exists in the snapshot, whatever the copy is named.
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

const css = Buffer.from("body { margin: 0; }");

const munichBefore = page(
  `<nav><a href="#kontakt">Kontakt</a></nav>` +
    `<section id="kontakt"><h2>Termin anfragen</h2></section>`,
);
const munichAfter = page(
  `<nav><a href="#termin-buchen">Termin buchen</a><a href="#kontakt">Kontakt</a></nav>` +
    `<section id="termin-buchen"><h2>Termin buchen</h2></section>` +
    `<section id="kontakt"><h2>Termin anfragen</h2></section>`,
);

/** The Munich layout: the site lives under site/, no root entry. */
const munichFiles = (index: Buffer) =>
  new Map<string, Uint8Array>([
    ["site/index.html", index],
    ["site/styles.css", css],
  ]);

/** Publish the site's first version and review it, so the
 * project starts every test with one reviewed, promoted version
 * anchored on dispatch-1. */
function publishReviewed(file: string, files: Map<string, Uint8Array>) {
  const dispatch = startProjectDispatch(file, { ...owner, request: "dispatch-1" });
  const scope = { tenant: owner.tenant, owner: owner.owner, project: dispatch.project };
  dispatch.running();
  dispatch.finish("completed", 0);
  const artifact = publishProjectSnapshot(file, scope, "dispatch-1", files);
  expect(
    reviewBridgeArtifact(file, scope, { id: artifact.id, dispatch: "dispatch-1" }, "bridge-run-1"),
  ).toBe("reviewed");
  return { scope, artifact };
}

function finishVerifiedDispatch(file: string, request: string) {
  const dispatch = startProjectDispatch(file, { ...owner, request });
  dispatch.running();
  dispatch.finish("completed", 0);
  return dispatch;
}

async function withDbAsync(run: (file: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "orba-bridge-backup-"));
  try {
    await run(join(root, "state.sqlite"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function runReview(
  file: string,
  files: Map<string, Uint8Array>,
  before: { newestVersionId: string | null; publishable: string | null } | null,
) {
  process.env.ORBA_PROJECT_WORKER_STATE_DB = file;
  try {
    return await reviewBridgeProjectAfterRun({
      tenantId: owner.tenant,
      userId: owner.owner,
      conversationId: owner.conversation,
      runId: owner.run,
      before,
      preferredDispatch: "dispatch-2",
      signal: new AbortController().signal,
      deps: {
        fetchSnapshot: (async () => ({ files })) as never,
        fetchCheckpoint: (async () => "dispatch-2") as never,
      },
    });
  } finally {
    delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  }
}

/** runReview with an explicit dispatch, for successive
 * modifications of the same project (scenario 11). */
async function runReviewAs(
  file: string,
  files: Map<string, Uint8Array>,
  before: { newestVersionId: string | null; publishable: string | null } | null,
  dispatch: string,
) {
  process.env.ORBA_PROJECT_WORKER_STATE_DB = file;
  try {
    return await reviewBridgeProjectAfterRun({
      tenantId: owner.tenant,
      userId: owner.owner,
      conversationId: owner.conversation,
      runId: `${owner.run}-${dispatch}`,
      before,
      preferredDispatch: dispatch,
      signal: new AbortController().signal,
      deps: {
        fetchSnapshot: (async () => ({ files })) as never,
        fetchCheckpoint: (async () => dispatch) as never,
      },
    });
  } finally {
    delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  }
}

function archiveFiles(
  file: string,
  scope: { tenant: string; owner: string; project: string },
  artifactId: string,
) {
  const bytes = readProjectArchive(file, scope, artifactId);
  expect(bytes).toBeDefined();
  return new Map(
    Object.entries(unzipSync(bytes!)).map(([name, data]) => [name, data as Uint8Array]),
  );
}

describe("pre-edit backup copy must not shadow the edited site (cycle 142 Munich variant)", () => {
  it(
    "(i) an edit that creates a pre-edit backup delivers the EDITED files, not the backup",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { scope, artifact } = publishReviewed(file, munichFiles(munichBefore));
        const before = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        finishVerifiedDispatch(file, "dispatch-2");
        // The incident snapshot: the edited site under site/,
        // plus the run's own pre-edit copy of the whole site
        // under backups/site-before-booking-091856/.
        const snapshot = munichFiles(munichAfter);
        snapshot.set("backups/site-before-booking-091856/index.html", munichBefore);
        snapshot.set("backups/site-before-booking-091856/styles.css", css);
        const { outcome } = await runReview(file, snapshot, before);
        expect(outcome).toBe("reviewed");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(2);
        expect(after?.versions[0]?.dispatch).toBe("dispatch-2");
        expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
        expect(after?.currentPreview).not.toBe(artifact.id);
        expect(after?.deliveryFailure).toBeNull();
        // The promoted artifact IS the edited site: its file
        // list is the working tree's, and the requested section
        // is in the served entry page.
        const delivered = archiveFiles(file, scope, after!.versions[0]!.id);
        expect([...delivered.keys()].sort()).toEqual(["site/index.html", "site/styles.css"]);
        expect(new TextDecoder().decode(delivered.get("site/index.html"))).toContain(
          'id="termin-buchen"',
        );
      });
    },
  );

  it(
    "(ii) a shadow copy under an unrecognized name fails loudly instead of replacing the site",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishReviewed(file, munichFiles(munichBefore));
        const before = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        finishVerifiedDispatch(file, "dispatch-2");
        // The same substitution, but the copy lives under a
        // name the entry selection's backup vocabulary does not
        // recognize: "mirror/" wins the subtree tie-break
        // lexicographically, the selected entry moves — and the
        // publication gate must refuse, because the reviewed
        // entry still exists in the snapshot.
        const snapshot = munichFiles(munichAfter);
        snapshot.set("mirror/index.html", munichBefore);
        snapshot.set("mirror/styles.css", css);
        const result = await runReview(file, snapshot, before);
        expect(result.outcome.startsWith("error:")).toBe(true);
        expect(result.reason).toContain("entry page moved");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        // Nothing new was published or promoted, the reviewed
        // preview is unmoved — and the failure is RECORDED, so
        // no surface presents the run as a delivered success.
        expect(after?.versions).toHaveLength(1);
        expect(after?.currentPreview).toBe(artifact.id);
        expect(after?.deliveryFailure?.reason).toContain("entry page moved");
      });
    },
  );

  it(
    "(iii) a root-entry site (Costa Azul shape) is unaffected by a backup copy in the workspace",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        // Costa Azul's layout: the entry page sits at the
        // workspace root, which the selection's root rule has
        // always preferred — one reason its cycle-142 follow-up
        // delivered while Munich's did not.
        const rootBefore = page(`<section id="willkommen"><h2>Willkommen</h2></section>`);
        const rootAfter = page(
          `<section id="willkommen"><h2>Willkommen</h2></section><section id="neu"><h2>Neu</h2></section>`,
        );
        const rootFiles = (index: Buffer) =>
          new Map<string, Uint8Array>([
            ["index.html", index],
            ["styles.css", css],
          ]);
        const { scope } = publishReviewed(file, rootFiles(rootBefore));
        const before = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        finishVerifiedDispatch(file, "dispatch-2");
        const snapshot = rootFiles(rootAfter);
        snapshot.set("backups/site-before-booking-091856/index.html", rootBefore);
        snapshot.set("backups/site-before-booking-091856/styles.css", css);
        const { outcome } = await runReview(file, snapshot, before);
        expect(outcome).toBe("reviewed");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(2);
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
        const delivered = archiveFiles(file, scope, after!.versions[0]!.id);
        expect([...delivered.keys()].sort()).toEqual(["index.html", "styles.css"]);
        expect(new TextDecoder().decode(delivered.get("index.html"))).toContain('id="neu"');
      });
    },
  );

  it(
    "(iv) a LARGER shadow copy under a second working name still fails loudly (scenario 8: ambiguous root)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishReviewed(file, munichFiles(munichBefore));
        const before = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        finishVerifiedDispatch(file, "dispatch-2");
        // "www/" is not a copy name at all, and its subtree is
        // BIGGER than the working site's, so the subtree rule
        // selects it outright — no tie-break involved. The
        // entry-move guard is the only thing standing between
        // this snapshot and a silent replacement, and it must
        // refuse, because the reviewed entry still exists in
        // the snapshot: the root is ambiguous and the platform
        // fails closed rather than guessing.
        const snapshot = munichFiles(munichAfter);
        snapshot.set("www/index.html", munichBefore);
        snapshot.set("www/styles.css", css);
        snapshot.set("www/extra.html", page("<p>extra</p>"));
        const result = await runReview(file, snapshot, before);
        expect(result.outcome.startsWith("error:")).toBe(true);
        expect(result.reason).toContain("entry page moved");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
        expect(after?.currentPreview).toBe(artifact.id);
        expect(after?.deliveryFailure?.reason).toContain("entry page moved");
      });
    },
  );

  it(
    "(v) the canonical entry deleted and only a backup copy left fails closed (scenario 9)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { artifact } = publishReviewed(file, munichFiles(munichBefore));
        const before = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        finishVerifiedDispatch(file, "dispatch-2");
        // The modification snapshot has lost site/index.html
        // entirely; the only entry candidate left is the
        // pre-edit backup copy. Before the companion guard this
        // published the copy as the new version and closed as a
        // success — the canonical entry point was missing and
        // the platform failed OPEN onto the copy.
        const snapshot = new Map<string, Uint8Array>([
          ["site/styles.css", css],
          ["backups/site-before-booking-091856/index.html", munichBefore],
          ["backups/site-before-booking-091856/styles.css", css],
        ]);
        const result = await runReview(file, snapshot, before);
        expect(result.outcome.startsWith("error:")).toBe(true);
        expect(result.reason).toContain("is missing from the snapshot");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(1);
        expect(after?.currentPreview).toBe(artifact.id);
        expect(after?.deliveryFailure?.reason).toContain("is missing from the snapshot");
      });
    },
  );

  it(
    "(vi) repeated modifications keep the same canonical root across successive backup copies (scenario 11)",
    { timeout: 30_000 },
    async () => {
      await withDbAsync(async (file) => {
        const { scope } = publishReviewed(file, munichFiles(munichBefore));
        // Modification 1: backup copy A is made, the site edited.
        const before1 = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        finishVerifiedDispatch(file, "dispatch-2");
        const snap1 = munichFiles(munichAfter);
        snap1.set("backups/site-before-booking-091856/index.html", munichBefore);
        snap1.set("backups/site-before-booking-091856/styles.css", css);
        expect((await runReview(file, snap1, before1)).outcome).toBe("reviewed");
        // Modification 2: ANOTHER backup copy, this time of the
        // current site, under a new timestamped name — and a
        // further edit on top of modification 1.
        const munichAfter2 = page(
          `<nav><a href="#termin-buchen">Termin buchen</a><a href="#kontakt">Kontakt</a></nav><section id="termin-buchen"><h2>Termin buchen</h2></section><section id="kontakt"><h2>Termin anfragen</h2></section><section id="anfahrt"><h2>Anfahrt</h2></section>`,
        );
        const before2 = bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation);
        finishVerifiedDispatch(file, "dispatch-3");
        const snap2 = munichFiles(munichAfter2);
        snap2.set("backups/site-before-booking-104122/index.html", munichAfter);
        snap2.set("backups/site-before-booking-104122/styles.css", css);
        expect((await runReviewAs(file, snap2, before2, "dispatch-3")).outcome).toBe("reviewed");
        const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
        expect(after?.versions).toHaveLength(3);
        expect(after?.versions[0]?.dispatch).toBe("dispatch-3");
        expect(after?.currentPreview).toBe(after?.versions[0]?.id);
        expect(after?.deliveryFailure).toBeNull();
        // The canonical root never moved: the third version's
        // artifact is the working tree alone, carrying BOTH
        // modifications.
        const delivered = archiveFiles(file, scope, after!.versions[0]!.id);
        expect([...delivered.keys()].sort()).toEqual(["site/index.html", "site/styles.css"]);
        const deliveredHtml = new TextDecoder().decode(delivered.get("site/index.html"));
        expect(deliveredHtml).toContain('id="termin-buchen"');
        expect(deliveredHtml).toContain('id="anfahrt"');
      });
    },
  );
});

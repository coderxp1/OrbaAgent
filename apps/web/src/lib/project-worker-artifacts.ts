import { createHash, randomUUID } from "node:crypto";
import { zipSync, unzipSync } from "fflate";
import { projectSnapshotMaxBytes } from "@orbaagent/shared/project-worker-protocol";
import { openProjectWorkerDatabase } from "./project-worker-state";
import { computeDeliverableClosure, formatProjectProblems, isBackupCopyPath, selectSiteEntry, validateProjectAnchors, validateProjectFixedOverlayComposition, validateProjectForms, validateProjectMarkers, validateProjectReferences, validateProjectResponsiveStyles, validateProjectStyles, type ProjectProblem } from "./project-reference-validation";

interface ProjectOwner {
  tenant: string;
  owner: string;
  project: string;
}

const maxSize = projectSnapshotMaxBytes;
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

function artifactDatabase(path: string) {
  const db = openProjectWorkerDatabase(path);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS worker_artifacts (
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES worker_projects(id),
        dispatch TEXT NOT NULL UNIQUE REFERENCES worker_dispatches(id),
        created INTEGER NOT NULL, sha256 TEXT NOT NULL, bytes BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worker_artifact_reviews (
        artifact TEXT PRIMARY KEY REFERENCES worker_artifacts(id),
        manifest TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','incomplete','reviewed')),
        review_id TEXT
      );
      CREATE TABLE IF NOT EXISTS worker_project_previews (
        project TEXT PRIMARY KEY REFERENCES worker_projects(id),
        artifact TEXT NOT NULL REFERENCES worker_artifacts(id),
        promoted INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worker_delivery_failures (
        project TEXT PRIMARY KEY REFERENCES worker_projects(id),
        reason TEXT NOT NULL, run TEXT, created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worker_dispatch_digest_attestations (
        dispatch TEXT PRIMARY KEY REFERENCES worker_dispatches(id),
        project TEXT NOT NULL REFERENCES worker_projects(id),
        digest TEXT NOT NULL, version TEXT NOT NULL, created INTEGER NOT NULL
      );
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** The specific refusal classes the publication gate can produce
 * (cycle 126, from the deliverable-model taxonomy): each names WHY
 * publication was refused, so downstream recovery logic branches
 * on the class instead of parsing the prose message. */
export type PublicationRefusalClass =
  | "unresolved-references"
  | "no-entry"
  | "sensitive-file"
  | "invalid-path"
  | "too-large"
  | "integrity"
  | "denied"
  // WS13: the rendered browser review's verdict on a deliverable
  // that passed every static gate — a customer-facing behavior
  // (navigation, image decoding, script errors) measured in a real
  // browser. Category T: the agent can fix what the browser found.
  | "rendered-review";

/** The recoverability category of a refusal class: "T" — a
 * recoverable technical defect the agent (or a bounded corrective
 * pass) can fix by changing workspace content; "S" — a
 * security/policy refusal whose boundary must stay enforced (the
 * corrective pass's only legitimate fix is removing the offending
 * reference or file, never publishing through it); "I" — an
 * infrastructure/integrity failure of the platform's own records,
 * which no agent edit can fix. */
export type PublicationRefusalCategory = "T" | "S" | "I";

const PUBLICATION_REFUSAL_CATEGORIES: Record<PublicationRefusalClass, PublicationRefusalCategory> = {
  "unresolved-references": "T",
  "no-entry": "T",
  "sensitive-file": "S",
  "invalid-path": "T",
  "too-large": "T",
  "integrity": "I",
  "denied": "I",
  "rendered-review": "T",
};

export function publicationRefusalCategory(
  refusalClass: PublicationRefusalClass,
): PublicationRefusalCategory {
  return PUBLICATION_REFUSAL_CATEGORIES[refusalClass];
}

/** The publication gate's refusal, carrying the concrete problems
 * structurally (cycle 125): callers — the bridge review, and through
 * it the delivery pipeline's repair and completion prompts — quote
 * the named references from `problems` directly instead of parsing
 * them back out of the message, where the review's log token
 * truncates them away. Cycle 126: the refusal also carries its
 * class (and, derived, its recoverability category) structurally,
 * for the same reason. The message keeps the exact text it has
 * always had for the classes that predate the taxonomy, so every
 * existing consumer of the string is unaffected. */
export class ProjectPublicationRefusalError extends Error {
  readonly problems: readonly ProjectProblem[];
  readonly refusalClass: PublicationRefusalClass;
  readonly refusalCategory: PublicationRefusalCategory;
  constructor(
    problems: readonly ProjectProblem[],
    options?: { refusalClass?: PublicationRefusalClass; message?: string },
  ) {
    super(
      options?.message ??
        "Project publication refused: unresolved local references:\n" +
          formatProjectProblems(problems),
    );
    this.name = "ProjectPublicationRefusalError";
    this.problems = problems;
    this.refusalClass = options?.refusalClass ?? "unresolved-references";
    this.refusalCategory = publicationRefusalCategory(this.refusalClass);
  }
}

/** Whether a project path names a sensitive file — the platform's
 * standing secret-shape vocabulary, matched on the basename:
 * environment files, private keys and credential/secret material.
 * The publication gate applies this ONLY to deliverable-closure
 * members (see publishProjectSnapshot): reachability is the
 * agent's declaration that a file is part of the site, and a
 * reachable secret is almost certainly an accident (a page linking
 * a config file). An unreferenced sensitive file is an ordinary
 * working file and needs no guard — the closure already excludes
 * it from everything customer-facing. This is the one place a
 * name-based rule is legitimate: it only ever ADDS a refusal, it
 * never removes one. */
export function isSensitiveProjectPath(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  return (
    base === ".env" ||
    base.startsWith(".env.") ||
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.startsWith("id_rsa") ||
    base.startsWith("credentials") ||
    base.includes("secret")
  );
}

/** The entry page of the project's newest REVIEWED version, read
 * from that version's own stored artifact (the artifact holds
 * exactly its deliverable closure, so its entry selection is the
 * entry the customer is currently served). Undefined when the
 * project has no reviewed version yet, or its archive cannot be
 * read — the entry-move guard below then has nothing to judge
 * against and does not fire. */
function reviewedVersionEntry(
  db: ReturnType<typeof artifactDatabase>,
  project: string,
): string | undefined {
  const row = db.prepare(`
    SELECT a.bytes AS bytes FROM worker_artifacts a
    JOIN worker_artifact_reviews r ON r.artifact = a.id
    JOIN worker_dispatches d ON d.id = a.dispatch
    WHERE a.project = ? AND r.status = 'reviewed'
    ORDER BY d.created DESC, d.rowid DESC LIMIT 1
  `).get(project) as { bytes?: unknown } | undefined;
  if (!(row?.bytes instanceof Uint8Array)) return undefined;
  try {
    return selectSiteEntry(Object.keys(unzipSync(row.bytes)));
  } catch {
    return undefined;
  }
}

/** Publish a bounded snapshot received from the authenticated project transfer. */
export function publishProjectSnapshot(
  databasePath: string,
  scope: ProjectOwner,
  dispatchId: string,
  files: ReadonlyMap<string, Uint8Array>,
  visualManifest?: string,
) {
  // Deliverable model (cycle 126): publication judges and stores
  // the entry page's reference closure — the files the site itself
  // reaches through its references — never the whole workspace
  // snapshot. Working files (unassembled fragments, research
  // downloads, scratch material, unreferenced originals) stay in
  // the guest workspace for the agent's next run; they are not
  // gated, not stored in the artifact, not previewed and not in
  // the customer's download. Membership is reachability only: a
  // file under parts/ that the site references IS deliverable and
  // is gated like any other member. This gate runs server-side
  // for every publication path, so it cannot be bypassed by the
  // model.
  const entry = selectSiteEntry([...files.keys()]);
  if (!entry)
    // No entry page: there is no deliverable, however much working
    // material the workspace holds. Before cycle 126 this snapshot
    // published silently and the later review declined it as
    // "not-a-website", clearing the delivery failure as if nothing
    // had gone wrong; the refusal is now explicit, named, and
    // class T — the agent can recover by assembling the entry page.
    throw new ProjectPublicationRefusalError([], {
      refusalClass: "no-entry",
      message: "Project publication refused: no entry page (index.html) found in the snapshot",
    });
  const closure = computeDeliverableClosure(files, entry);
  const deliverable = new Map(
    [...closure].map((path) => [path, files.get(path)!] as const),
  );
  if (deliverable.size > 256)
    throw new ProjectPublicationRefusalError([], {
      refusalClass: "too-large",
      message: "Invalid project snapshot size",
    });
  // Sensitive-member guard (class S): a closure member whose name
  // matches the secret-shape vocabulary must never be stored,
  // previewed or downloaded. The fix available to the agent is
  // removing the reference (or the file) — never an exception.
  const sensitiveMember = [...deliverable.keys()]
    .sort()
    .find((path) => isSensitiveProjectPath(path));
  if (sensitiveMember)
    throw new ProjectPublicationRefusalError(
      [{
        file: sensitiveMember,
        detail: "Sensitive file: a published site must never carry credentials, keys or secrets. Remove the reference to this file (or the file itself) so it is not part of the site.",
      }],
      {
        refusalClass: "sensitive-file",
        message: `Project publication refused: the site references a sensitive file that must never be published: "${sensitiveMember}"`,
      },
    );
  // Reference gate over the closure: every local reference a
  // deliverable file carries must resolve to a deliverable file.
  // (A member's resolvable target is a member by construction, so
  // validating against the closure is validating against the
  // snapshot, restricted to exactly the files being published.)
  // Cycle 129: the gate also exercises what the pages promise —
  // in-page anchor targets must exist in the target document,
  // and no delivered text asset may carry a leftover build
  // marker. Both judge the closure only, like the references:
  // a dead anchor or a marker in an unreachable working file
  // refuses nothing. Stability backlog: a delivered form must
  // likewise have an action or a bound submit handler
  // (validateProjectForms), judged on the same closure.
  const referenceProblems = [
    ...validateProjectReferences(deliverable),
    ...validateProjectAnchors(deliverable),
    ...validateProjectMarkers(deliverable),
    ...validateProjectForms(deliverable),
    // Cycle 131: a viewport-declaring site whose delivered CSS
    // carries no width-based @media/@container rule cannot
    // adapt to phone widths — the Costa Azul re-proof shipped
    // exactly that (responsive rules lost from the stylesheet
    // before publication, every other gate silent).
    ...validateProjectResponsiveStyles(deliverable),
    // Cycle 151: a stylesheet carrying no style rules at all
    // (comments or whitespace only) is an unwritten file, named
    // as such — the CSS analogue of the scripts gate's
    // zero-statements check (attempt 23 build 5).
    ...validateProjectStyles(deliverable),
    // Backlog item 12 (cycle 135): a viewport-covering fixed
    // overlay inside an ancestor holding a containing-block
    // property (backdrop-filter on the scrolled header, in the
    // evidenced builds) collapses into that ancestor's box when
    // the state applies — re-proofs #3 and #5 shipped exactly
    // that composition while every textual gate stayed silent.
    ...validateProjectFixedOverlayComposition(deliverable),
  ];
  if (referenceProblems.length)
    throw new ProjectPublicationRefusalError(referenceProblems);
  const input: Record<string, Uint8Array> = Object.create(null);
  const names = new Set<string>();
  let total = 0;
  for (const [name, data] of deliverable) {
    if (name.length > 240 ||
        !name.split("/").every((part) => part.length > 0 && !/[\\:<>|"*?\x00-\x1f]/.test(part) &&
          part !== "." && part !== ".." && !/[. ]$/.test(part) &&
          !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) ||
        names.has(name.toLowerCase()))
      throw new ProjectPublicationRefusalError([], {
        refusalClass: "invalid-path",
        message: "Invalid project archive path",
      });
    total += data.length;
    if (total > maxSize)
      throw new ProjectPublicationRefusalError([], {
        refusalClass: "too-large",
        message: "Project snapshot exceeds size limit",
      });
    names.add(name.toLowerCase());
    input[name] = data;
  }

  const bytes = zipSync(input);
  const extracted = unzipSync(bytes);
  if (bytes.length > maxSize || Object.keys(extracted).length !== deliverable.size ||
      [...deliverable].some(([name, data]) => !extracted[name] || sha256(extracted[name]) !== sha256(data)))
    throw new ProjectPublicationRefusalError([], {
      refusalClass: "integrity",
      message: "Project archive integrity check failed",
    });

  const db = artifactDatabase(databasePath);
  try {
    // Entry-move guard (silent non-delivery variant, Munich
    // re-proof on cycle 142, 2026-12-17): the snapshot's selected
    // entry page moved away from the reviewed version's entry
    // while that entry page STILL EXISTS in the snapshot. The
    // judged snapshot then holds two candidate sites — the
    // working site the run edited and a second complete tree
    // (a pre-edit backup copy under a name the entry selection's
    // backup vocabulary does not recognize, an archived mirror)
    // — and the subtree heuristic picked the wrong one, so the
    // copy would be published, reviewed and promoted as the new
    // version while the edited site never reached the preview
    // and the run closed as a success. That substitution must
    // never happen silently: publication is refused, loudly,
    // class I (the platform's own selection cannot attest which
    // tree is the site), and the delivery pipeline records the
    // failure instead of a success. A genuine restructure is
    // not blocked: when the old entry page no longer exists in
    // the snapshot, the move is the run's own doing and stands.
    const previousEntry = reviewedVersionEntry(db, scope.project);
    if (previousEntry && previousEntry !== entry && files.has(previousEntry))
      throw new ProjectPublicationRefusalError(
        [
          {
            file: entry,
            detail: `The snapshot's entry page moved from "${previousEntry}" to "${entry}", but "${previousEntry}" still exists in the snapshot: the workspace holds two candidate sites and the wrong one would be published. Remove or rename the extra copy (a pre-edit backup belongs outside the site tree, for example under qa/) so the edited site is the only candidate, then publish again.`,
          },
        ],
        {
          refusalClass: "integrity",
          message:
            `Project publication refused: the snapshot's entry page moved from "${previousEntry}" to "${entry}" ` +
            `while "${previousEntry}" still exists in the snapshot — publishing would silently replace the site with the other tree`,
        },
      );
    // Companion case (v2 scenario coverage, ChatGPT reply #8):
    // the reviewed entry is MISSING from the snapshot and the
    // only candidate the selection could find is a backup or
    // scratch copy. Before this guard, that published the
    // pre-edit copy as the new version and closed as a success —
    // the canonical entry point was gone and the platform failed
    // OPEN onto the copy. Fail closed instead: a modification
    // that deletes the canonical entry and leaves only a copy
    // behind can never be the run's intent, and the refusal
    // names the recovery. A genuine restructure is not blocked:
    // when the new entry is a working (non-copy) path, the move
    // stands exactly as before, and a project with no reviewed
    // version yet (its site genuinely living under a copy-named
    // folder) has no previousEntry and is untouched.
    if (previousEntry && previousEntry !== entry && !files.has(previousEntry) && isBackupCopyPath(entry))
      throw new ProjectPublicationRefusalError(
        [
          {
            file: entry,
            detail: `The reviewed site's entry page "${previousEntry}" is missing from the snapshot, and the only candidate entry left is "${entry}", which is a backup or scratch copy: publishing it would silently replace the site with its own pre-edit copy. Restore the edited site at "${previousEntry}" (or move the edited tree to a working folder that is not a copy), then publish again.`,
          },
        ],
        {
          refusalClass: "integrity",
          message:
            `Project publication refused: the reviewed entry page "${previousEntry}" is missing from the snapshot ` +
            `and the only candidate entry is the backup or scratch copy "${entry}" — publishing would silently replace the site with its own pre-edit copy`,
        },
      );
    db.exec("BEGIN IMMEDIATE");
    const id = randomUUID();
    const digest = sha256(bytes);
    // Currency guard: the dispatch must be the project's newest
    // VERIFIED dispatch (state 'completed', exit_code 0) — the same
    // state the worker's replay checkpoint attests, and every
    // publication path fetches its snapshot through that attestation
    // first. It must NOT be read as "newest dispatch row of any
    // state": a trailing dispatch that never produced a verified
    // state (a final command whose result was lost in transport and
    // whose row is left 'interrupted', a failed housekeeping
    // command) does not advance the worker's checkpoint either, and
    // letting it veto publication stranded a completed modification
    // behind "Project artifact publication denied" on 2026-12-10 —
    // the run's work was fetched, verified and then refused solely
    // because a lost-result command had left a newer row behind.
    // A newer verified dispatch still vetoes: an older checkpoint
    // state must never be published over it.
    const result = db.prepare(`
      INSERT INTO worker_artifacts (id, project, dispatch, created, sha256, bytes)
      SELECT ?, p.id, d.id, ?, ?, ?
      FROM worker_projects p JOIN worker_dispatches d ON d.project = p.id
      WHERE p.id = ? AND p.tenant = ? AND p.owner = ?
        AND d.id = ? AND d.state = 'completed' AND d.exit_code = 0
        AND d.id = (SELECT latest.id FROM worker_dispatches latest WHERE latest.project=p.id AND latest.state='completed' AND latest.exit_code=0 ORDER BY latest.created DESC,latest.rowid DESC LIMIT 1)
    `).run(id, Date.now(), digest, bytes, scope.project, scope.tenant, scope.owner, dispatchId);
    if (result.changes !== 1)
      throw new ProjectPublicationRefusalError([], {
        refusalClass: "denied",
        message: "Project artifact publication denied",
      });
    if (visualManifest) db.prepare("INSERT INTO worker_artifact_reviews VALUES (?,?,'pending',NULL)").run(id,visualManifest);
    db.exec("COMMIT");
    return { id, sha256: digest, size: bytes.length };
  } finally {
    db.close();
  }
}

export function readProjectArchive(databasePath: string, scope: ProjectOwner, id: string) {
  const db = artifactDatabase(databasePath);
  try {
    const row = db.prepare(`
      SELECT a.sha256, a.bytes FROM worker_artifacts a
      JOIN worker_projects p ON p.id = a.project
      WHERE a.id = ? AND p.id = ? AND p.tenant = ? AND p.owner = ?
    `).get(id, scope.project, scope.tenant, scope.owner);
    if (!(row?.bytes instanceof Uint8Array) || sha256(row.bytes) !== row.sha256) return;
    return row.bytes;
  } finally {
    db.close();
  }
}

/**
 * Manual publish: promote a version the owner picked in the panel to
 * be the project's current preview. Only a version whose recorded
 * review passed may be published — the same gate automatic
 * promotion uses — so Publish can never surface an unverified
 * revision. Returns true when the marker moved.
 */
export function promoteProjectVersion(path: string, tenant: string, owner: string, conversation: string, artifactId: string): boolean {
  const db = artifactDatabase(path);
  try {
    const row = db.prepare(`
      SELECT a.id FROM worker_artifacts a
      JOIN worker_projects p ON p.id = a.project
      JOIN worker_artifact_reviews r ON r.artifact = a.id
      WHERE a.id = ? AND p.tenant = ? AND p.owner = ? AND p.conversation = ? AND r.status = 'reviewed'
    `).get(artifactId, tenant, owner, conversation) as { id: string } | undefined;
    if (!row) return false;
    const project = db.prepare("SELECT project FROM worker_artifacts WHERE id = ?").get(artifactId) as { project: string };
    db.prepare("INSERT OR REPLACE INTO worker_project_previews VALUES (?,?,?)").run(project.project, artifactId, Date.now());
    return true;
  } finally { db.close(); }
}

export function projectDelivery(path: string, tenant: string, owner: string, conversation: string) {
  const db = artifactDatabase(path);
  try {
    const row = db.prepare(`
      SELECT p.id AS project, d.id AS dispatch, d.state, d.exit_code, EXISTS(SELECT 1 FROM worker_managed_runs m WHERE m.id=d.run) AS managed
      FROM worker_projects p LEFT JOIN worker_dispatches d ON d.project = p.id
      WHERE p.tenant = ? AND p.owner = ? AND p.conversation = ?
      ORDER BY d.created DESC, d.rowid DESC LIMIT 1
    `).get(tenant, owner, conversation);
    if (typeof row?.project !== "string") return;
    const versions = db.prepare(`
      SELECT a.id, a.dispatch, a.sha256, a.created, r.status AS reviewStatus, r.review_id AS reviewId, r.manifest AS reviewManifest FROM worker_artifacts a
      JOIN worker_dispatches d ON d.id = a.dispatch LEFT JOIN worker_artifact_reviews r ON r.artifact=a.id WHERE a.project = ?
      ORDER BY d.created DESC, d.rowid DESC
    `).all(row.project) as Array<{id: string; dispatch: string; sha256: string; created: number; reviewStatus: string | null; reviewId: string | null; reviewManifest: string | null}>;
    // The default customer-facing preview is the promoted revision: the
    // newest artifact whose browser review was recorded as reviewed (its
    // technical findings were empty). A newer revision that fails review
    // stays in the version list with its failure on its record, but never
    // displaces the promoted preview. The durable marker is written by
    // recordArtifactReview; the fallback covers artifacts reviewed before
    // the marker existed.
    const marker = db.prepare("SELECT artifact FROM worker_project_previews WHERE project = ?").get(row.project) as {artifact: string} | undefined;
    let currentPreview = typeof marker?.artifact === "string" &&
      versions.some(v => v.id === marker.artifact) ? marker.artifact : undefined;
    currentPreview ??= versions.find(v => v.reviewStatus === "reviewed")?.id;
    const failure = db.prepare("SELECT reason, created, run FROM worker_delivery_failures WHERE project = ?")
      .get(row.project) as {reason?: unknown; created?: unknown; run?: unknown} | undefined;
    const failureRecord = typeof failure?.reason === "string"
      ? {reason: failure.reason, created: typeof failure.created === "number" ? failure.created : 0,
         // Which run recorded the failure: the chat route's
         // closing note keys on it, so a record left by an
         // earlier run can never close a later one.
         run: typeof failure.run === "string" ? failure.run : null}
      : null;
    // WS10 panel truthfulness (ChatGPT reply #28; battery A23-3):
    // a recorded failure is presented as a PUBLICATION failure only
    // while unpublished work actually exists. Publication status is
    // determined by the authoritative review record and verified
    // artifact identity, never by an agent self-report. When the
    // run that recorded the failure is the very run whose reviewed
    // version stands as the current preview, and nothing
    // unpublished remains beyond that version — no newer version
    // that never passed review, and no stranded verified dispatch
    // (the unpublishedVerifiedDispatchRow test below, which
    // excludes dispatches judged byte-identical to a reviewed
    // version by digest attestation) — the record is a
    // verification OBSERVATION about a published deliverable, and
    // is returned separately so the panel can show it as such
    // instead of claiming "latest changes could not be published"
    // over the version that run published (A23-3: the modification
    // was reviewed and published as current preview, the wrap-up
    // pass changed nothing byte-for-byte, and the close recorded
    // the agent's "didn't test" self-report as a delivery failure).
    // Every other shape stays a failure: nothing published at all,
    // a newer unreviewed version, stranded verified work, or a
    // record left by a different run than the one that promoted
    // the current preview (the cycle-112 shape: the requested
    // change never reached the preview an earlier run published).
    let deliveryFailure = failureRecord;
    let deliveryObservation: typeof failureRecord = null;
    if (failureRecord && failureRecord.run !== null && currentPreview) {
      const currentIndex = versions.findIndex((v) => v.id === currentPreview);
      const current = currentIndex >= 0 ? versions[currentIndex] : undefined;
      if (current) {
        const newerUnreviewed = versions
          .slice(0, currentIndex)
          .some((v) => v.reviewStatus !== "reviewed");
        const anchor = db.prepare("SELECT run FROM worker_dispatches WHERE id = ?")
          .get(current.dispatch) as { run?: unknown } | undefined;
        if (
          !newerUnreviewed &&
          anchor?.run === failureRecord.run &&
          !unpublishedVerifiedDispatchRow(db, row.project)
        ) {
          deliveryFailure = null;
          deliveryObservation = failureRecord;
        }
      }
    }
    return {project: row.project,
      // A recorded delivery failure (cycle 111): the newest finished
      // work exists in the workspace but could not be published as a
      // version. The panel shows it so the previous version is never
      // silently presented as if it were the latest work.
      deliveryFailure,
      // The same record reclassified by the derivation above: an
      // agent self-report about a deliverable that stands
      // reviewed and published. The panel shows it as a note on
      // the published version, never as a publication failure.
      deliveryObservation,
      versions: versions.map(v => ({...v, current: v.id === currentPreview,
        // Which review actually verified this version: the bridge
        // path's deterministic technical check (review ids minted as
        // bridge-<run>) or the managed path's visual review. The UI
        // labels them differently so a badge never claims a visual
        // review that did not happen.
        reviewSource: v.reviewStatus === "reviewed"
          ? (typeof v.reviewId === "string" && v.reviewId.startsWith("bridge-") ? "technical" : "visual")
          : undefined})),
      currentPreview: currentPreview ?? null, publishable:
      !row.managed && row.state === "completed" && row.exit_code === 0 && typeof row.dispatch === "string" &&
      !versions.some(v => v.dispatch === row.dispatch) ? row.dispatch : null};
  } finally { db.close(); }
}

/** Record that a run's finished work could not be published as a
 * version, with the concrete reason (cycle 111). Battery build 4
 * (2026-12-09) ended with the agent reporting success while its
 * changes had never become a version and no surface anywhere said
 * so; this record is what the project panel reads to show "latest
 * changes could not be published — <reason>" over the previous
 * version. One row per project: a newer failure replaces the older
 * one, and a successful review clears it (clearProjectDeliveryFailure). */
export function recordProjectDeliveryFailure(
  path: string, tenant: string, owner: string, conversation: string,
  reason: string, runId?: string,
): boolean {
  const db = artifactDatabase(path);
  try {
    const project = db.prepare(
      "SELECT id FROM worker_projects WHERE tenant = ? AND owner = ? AND conversation = ?",
    ).get(tenant, owner, conversation) as { id?: unknown } | undefined;
    if (typeof project?.id !== "string") return false;
    db.prepare("INSERT OR REPLACE INTO worker_delivery_failures VALUES (?,?,?,?)")
      .run(project.id, reason.slice(0, 500), runId ?? null, Date.now());
    return true;
  } finally { db.close(); }
}

/** Clear a project's recorded delivery failure: the work has since
 * been published and reviewed (or there is no unpublished work
 * left), so the panel must stop warning about it. */
export function clearProjectDeliveryFailure(
  path: string, tenant: string, owner: string, conversation: string,
): void {
  const db = artifactDatabase(path);
  try {
    db.prepare(`
      DELETE FROM worker_delivery_failures
      WHERE project = (SELECT id FROM worker_projects WHERE tenant = ? AND owner = ? AND conversation = ?)
    `).run(tenant, owner, conversation);
  } finally { db.close(); }
}

/** The newest COMPLETED dispatch for a conversation's project,
 * regardless of exit code or of whether an artifact version exists
 * for it yet. The delivery review uses it as a snapshot anchor when
 * the newest dispatch overall is not "publishable": a run whose
 * final housekeeping dispatch failed or was interrupted (a patch
 * that missed, a test-output write cut off by the step budget)
 * otherwise vetoes the snapshot of all the work before it —
 * benchmark run 9 (2026-12-09) built a complete site that was
 * never reviewed or promoted for exactly this reason. */
export function projectLatestCompletedDispatch(path: string, tenant: string, owner: string, conversation: string) {
  const db = artifactDatabase(path);
  try {
    const row = db.prepare(`
      SELECT p.id AS project, d.id AS dispatch
      FROM worker_projects p JOIN worker_dispatches d ON d.project = p.id
      WHERE p.tenant = ? AND p.owner = ? AND p.conversation = ? AND d.state = 'completed'
      ORDER BY d.created DESC, d.rowid DESC LIMIT 1
    `).get(tenant, owner, conversation) as { project?: unknown; dispatch?: unknown } | undefined;
    if (typeof row?.project !== "string" || typeof row?.dispatch !== "string") return undefined;
    return { project: row.project, dispatch: row.dispatch };
  } finally { db.close(); }
}

/** One dispatch row's recorded state for a conversation's
 * project, or undefined when the project or dispatch is unknown.
 * The bridge review reads the worker checkpoint anchor's row
 * through this to distinguish the two currencies the publication
 * guard and the worker checkpoint speak (cycle 134): the
 * checkpoint names the last SETTLED dispatch regardless of exit
 * code (cycle 123), while the guard publishes only the newest
 * VERIFIED one (state 'completed', exit_code 0). A checkpoint
 * anchor whose row is terminal but not verified is the sealable
 * shape; a verified anchor the guard denied is its legitimate
 * veto (a newer verified dispatch exists) and must stand. */
export function projectDispatchRecord(path: string, tenant: string, owner: string, conversation: string, dispatchId: string) {
  const db = artifactDatabase(path);
  try {
    const row = db.prepare(`
      SELECT d.state AS state, d.exit_code AS exitCode
      FROM worker_projects p JOIN worker_dispatches d ON d.project = p.id
      WHERE p.tenant = ? AND p.owner = ? AND p.conversation = ? AND d.id = ?
    `).get(tenant, owner, conversation, dispatchId) as { state?: unknown; exitCode?: unknown } | undefined;
    if (typeof row?.state !== "string") return undefined;
    return {
      state: row.state,
      exitCode: typeof row.exitCode === "number" ? row.exitCode : null,
    };
  } finally { db.close(); }
}

/** Whether one dispatch of a conversation's project is newer
 * than another, in the journal's own order (created, then rowid —
 * the order every "newest dispatch" query in this module uses).
 * False when either dispatch is unknown to the project: an
 * unorderable pair must never ground a "newer work" claim. */
export function projectDispatchNewerThan(
  path: string, tenant: string, owner: string, conversation: string,
  dispatchId: string, referenceDispatchId: string,
): boolean {
  const db = artifactDatabase(path);
  try {
    const rows = db.prepare(`
      SELECT d.id AS dispatch, d.created AS created, d.rowid AS rowid
      FROM worker_projects p JOIN worker_dispatches d ON d.project = p.id
      WHERE p.tenant = ? AND p.owner = ? AND p.conversation = ? AND d.id IN (?, ?)
    `).all(tenant, owner, conversation, dispatchId, referenceDispatchId) as Array<{
      dispatch?: unknown; created?: unknown; rowid?: unknown;
    }>;
    const order = (dispatch: string) => {
      const row = rows.find((candidate) => candidate.dispatch === dispatch);
      return typeof row?.created === "number" && typeof row?.rowid === "number"
        ? { created: row.created, rowid: row.rowid }
        : null;
    };
    const candidate = order(dispatchId);
    const reference = order(referenceDispatchId);
    if (!candidate || !reference) return false;
    return (
      candidate.created > reference.created ||
      (candidate.created === reference.created && candidate.rowid > reference.rowid)
    );
  } finally { db.close(); }
}

/** Record the digest attestation for a dispatch whose deliverable
 * closure was judged byte-identical to a reviewed version's
 * manifest (the bridge review's unchanged test): the dispatch's
 * delivered content IS that version, durably, so reconciliation
 * never has to collect it and projectUnpublishedVerifiedDispatch
 * stops returning it. Without this record the unchanged verdict
 * itself stranded the dispatch forever (battery attempt 16
 * build 2, 2026-12-16): every panel load re-judged the same
 * dispatch to the same already-reviewed verdict, because the
 * verdict left nothing behind. A dispatch's settled workspace
 * state is fixed, so the attestation cannot go stale; a later
 * dispatch with different bytes is a different row and is judged
 * on its own. Returns whether the attestation is recorded. */
export function recordProjectDispatchDigestAttestation(
  path: string, tenant: string, owner: string, conversation: string,
  dispatchId: string, digest: string, versionId: string,
): boolean {
  const db = artifactDatabase(path);
  try {
    const row = db.prepare(`
      SELECT p.id AS project FROM worker_projects p
      JOIN worker_dispatches d ON d.project = p.id
      WHERE p.tenant = ? AND p.owner = ? AND p.conversation = ? AND d.id = ?
    `).get(tenant, owner, conversation, dispatchId) as { project?: unknown } | undefined;
    if (typeof row?.project !== "string") return false;
    db.prepare(
      "INSERT OR REPLACE INTO worker_dispatch_digest_attestations VALUES (?,?,?,?,?)",
    ).run(dispatchId, row.project, digest, versionId, Date.now());
    return true;
  } finally { db.close(); }
}

/** The digest attestation recorded for one dispatch of a
 * conversation's project, if any: the deliverable-closure digest
 * it was judged with and the reviewed version it matched. */
export function projectDispatchDigestAttestation(
  path: string, tenant: string, owner: string, conversation: string, dispatchId: string,
) {
  const db = artifactDatabase(path);
  try {
    const row = db.prepare(`
      SELECT att.digest AS digest, att.version AS version FROM worker_dispatch_digest_attestations att
      JOIN worker_projects p ON p.id = att.project
      WHERE p.tenant = ? AND p.owner = ? AND p.conversation = ? AND att.dispatch = ?
    `).get(tenant, owner, conversation, dispatchId) as { digest?: unknown; version?: unknown } | undefined;
    if (typeof row?.digest !== "string" || typeof row?.version !== "string") return undefined;
    return { dispatch: dispatchId, digest: row.digest, version: row.version };
  } finally { db.close(); }
}

/** The dispatches for a conversation's project that are still in
 * flight (state 'queued' or 'running') and recent enough to be
 * genuinely executing. The horizon mirrors the stale-dispatch
 * sweep in project-worker-state.ts: a row untouched for 660s is
 * orphaned (its web process died mid-command; the longest
 * legitimate command lifetime, the vm-direct deadline, is below
 * it) and the sweep marks it 'interrupted' at the next dispatch —
 * it must not be waited on here. A live row means the worker is
 * executing that command right now (or its result is in transit):
 * the worker is single-flight and refuses every other request
 * while it executes, and its replay checkpoint is deleted at the
 * start of the command and rewritten only when it settles, so no
 * snapshot can be taken until the row reaches a terminal state
 * (cycle 132: the Costa Azul re-proof #2 completion pass's final
 * command outlived the pass in a detached execution; the delivery
 * review and the later reconciliation both died on the busy
 * worker's refusals, and by the time the command settled the
 * checkpoint had advanced past every anchor the review held). */
export function projectInFlightDispatches(path: string, tenant: string, owner: string, conversation: string) {
  const db = artifactDatabase(path);
  try {
    const rows = db.prepare(`
      SELECT d.id AS dispatch
      FROM worker_projects p JOIN worker_dispatches d ON d.project = p.id
      WHERE p.tenant = ? AND p.owner = ? AND p.conversation = ?
        AND d.state IN ('queued', 'running') AND d.updated >= ?
      ORDER BY d.created ASC, d.rowid ASC
    `).all(tenant, owner, conversation, Date.now() - 660_000) as Array<{ dispatch?: unknown }>;
    return rows
      .map((row) => row.dispatch)
      .filter((dispatch): dispatch is string => typeof dispatch === "string");
  } finally { db.close(); }
}

/** The stranded-work query behind
 * projectUnpublishedVerifiedDispatch, run on a caller's open
 * connection so projectDelivery can apply the identical test
 * inside its own derivation (WS10 panel truthfulness): the newest
 * verified dispatch of the project whose work has no artifact
 * version, is not digest-attested to a reviewed version, is not a
 * managed-run dispatch, and is at least as new as every published
 * version's anchor dispatch. Returns its id, or undefined. */
function unpublishedVerifiedDispatchRow(
  db: ReturnType<typeof openProjectWorkerDatabase>, project: string,
): string | undefined {
  const row = db.prepare(`
    SELECT d.id AS dispatch
    FROM worker_dispatches d
    WHERE d.project = ?
      AND d.state = 'completed' AND d.exit_code = 0
      AND NOT EXISTS (SELECT 1 FROM worker_artifacts a WHERE a.dispatch = d.id)
      AND NOT EXISTS (SELECT 1 FROM worker_dispatch_digest_attestations att WHERE att.dispatch = d.id)
      AND NOT EXISTS (SELECT 1 FROM worker_managed_runs m WHERE m.id = d.run)
      AND NOT EXISTS (
        SELECT 1 FROM worker_artifacts a JOIN worker_dispatches ad ON ad.id = a.dispatch
        WHERE a.project = d.project
          AND (ad.created > d.created OR (ad.created = d.created AND ad.rowid > d.rowid))
      )
    ORDER BY d.created DESC, d.rowid DESC LIMIT 1
  `).get(project) as { dispatch?: unknown } | undefined;
  return typeof row?.dispatch === "string" ? row.dispatch : undefined;
}

/** The newest VERIFIED dispatch (state 'completed', exit_code 0 —
 * the currency the publication gate and the worker's replay
 * checkpoint both attest) whose work has no artifact version yet,
 * provided it is at least as new as every published version's
 * anchor dispatch. This is work that exists only in the worker's
 * workspace: every store-side surface reports a consistent,
 * already-reviewed state, because the newest VERSION is older
 * than the checkpoint and fully reviewed, while the checkpoint's
 * own work never reached the store. It arises when a run's
 * delivery phase could not publish (battery restart build 2,
 * 2026-12-10: publication was denied inside the run, the run
 * closed against a stale artifact, and afterwards no load path
 * ever looked at the worker again — the stranded section reached
 * the preview only if a later chat run happened to review it).
 * The publishable pointer cannot see this state: it keys on the
 * newest dispatch row of ANY state, so a trailing never-completed
 * row (a lost-result command left 'interrupted') holds it at null
 * exactly when verified work is stranded behind it.
 * Managed-run dispatches are excluded: the managed path publishes
 * and reviews its own work through its own machinery. So are
 * dispatches carrying a digest attestation (see
 * recordProjectDispatchDigestAttestation): their deliverable was
 * already judged byte-identical to a reviewed version, so there
 * is nothing left to collect from them. */
export function projectUnpublishedVerifiedDispatch(path: string, tenant: string, owner: string, conversation: string) {
  const db = artifactDatabase(path);
  try {
    const projectRow = db.prepare(
      "SELECT id FROM worker_projects WHERE tenant = ? AND owner = ? AND conversation = ?",
    ).get(tenant, owner, conversation) as { id?: unknown } | undefined;
    if (typeof projectRow?.id !== "string") return undefined;
    const dispatch = unpublishedVerifiedDispatchRow(db, projectRow.id);
    if (!dispatch) return undefined;
    return { project: projectRow.id, dispatch };
  } finally { db.close(); }
}

/** Every published website project owned by this tenant/user, newest
 * activity first. The Projects page lists these so a published site
 * stays reachable from the owner's account — until 2026-12-08 the
 * only path to a worker project's preview was the originating
 * conversation, which lives in one browser's local history, so the
 * owner could not open their own published website from another
 * browser (verified live with the Bean & Leaf project). */
export function listProjectDeliveries(path: string, tenant: string, owner: string) {
  const db = artifactDatabase(path);
  try {
    const rows = db.prepare(`
      SELECT p.id AS project, p.conversation AS conversation, p.created AS created, p.updated AS updated,
        (SELECT COUNT(*) FROM worker_artifacts a WHERE a.project = p.id) AS versions,
        (SELECT a.id FROM worker_artifacts a WHERE a.project = p.id ORDER BY a.created DESC, a.rowid DESC LIMIT 1) AS latestArtifact,
        (SELECT a.sha256 FROM worker_artifacts a WHERE a.project = p.id ORDER BY a.created DESC, a.rowid DESC LIMIT 1) AS latestSha256,
        (SELECT a.created FROM worker_artifacts a WHERE a.project = p.id ORDER BY a.created DESC, a.rowid DESC LIMIT 1) AS latestCreated
      FROM worker_projects p
      WHERE p.tenant = ? AND p.owner = ?
      ORDER BY p.updated DESC LIMIT 50
    `).all(tenant, owner) as Array<{project: string; conversation: string; created: number; updated: number;
      versions: number; latestArtifact: string | null; latestSha256: string | null; latestCreated: number | null}>;
    return rows.filter(r => r.versions > 0);
  } finally { db.close(); }
}

/** Artifacts published outside the managed path (for example by the
 * delivery route for an agent-built project) have no review row, so
 * recordArtifactReview can never match them. This inserts the pending
 * row, keyed to the snapshot digest of the artifact's own files, so the
 * standard review recording and promotion can proceed. Scoped by the
 * owning project, tenant and owner.
 *
 * Reconciliation: a row left 'pending' by a run that was killed
 * before its review recorded a verdict (the managed path inserts its
 * pending row at publication time, keyed to its own manifest) is
 * re-keyed to the digest of the artifact's actual bytes, which are
 * immutable — a pending row holds no verdict, so re-keying cannot
 * rewrite history, and without it the standard review recording
 * (which requires a manifest match) could never adopt the version.
 * A row that already carries a verdict ('incomplete' or 'reviewed')
 * is never touched. Returns whether the artifact now has a pending
 * review row keyed to the given manifest. */
export function ensureArtifactReviewRow(databasePath: string, scope: ProjectOwner,
  artifactId: string, manifest: string) {
  const db = artifactDatabase(databasePath);
  try {
    db.prepare(`
      INSERT OR IGNORE INTO worker_artifact_reviews (artifact, manifest, status, review_id)
      SELECT a.id, ?, 'pending', NULL FROM worker_artifacts a
      JOIN worker_projects p ON p.id = a.project
      WHERE a.id = ? AND p.id = ? AND p.tenant = ? AND p.owner = ?
    `).run(manifest, artifactId, scope.project, scope.tenant, scope.owner);
    db.prepare(`
      UPDATE worker_artifact_reviews SET manifest = ?
      WHERE artifact = ? AND status = 'pending' AND manifest <> ?
    `).run(manifest, artifactId, manifest);
    const row = db.prepare(
      "SELECT status, manifest FROM worker_artifact_reviews WHERE artifact = ?",
    ).get(artifactId) as { status?: unknown; manifest?: unknown } | undefined;
    return row?.status === "pending" && row?.manifest === manifest;
  } finally { db.close(); }
}

export function recordArtifactReview(databasePath:string, scope:ProjectOwner, dispatch:string,
  status:"incomplete"|"reviewed", evidence?:{snapshot:string;reviewId:string}) {
  if (status==="reviewed" && !evidence) return false;
  const db=artifactDatabase(databasePath);
  try {
    const result=db.prepare(`
      UPDATE worker_artifact_reviews SET status=?,review_id=?
      WHERE artifact=(SELECT a.id FROM worker_artifacts a JOIN worker_projects p ON p.id=a.project
        WHERE a.dispatch=? AND p.id=? AND p.tenant=? AND p.owner=?)
      AND (? IS NULL OR manifest=?) AND status!='reviewed'
    `).run(status,evidence?.reviewId??null,dispatch,scope.project,scope.tenant,scope.owner,
      evidence?.snapshot??null,evidence?.snapshot??null);
    if (result.changes===1 && status==="reviewed") {
      // Promotion: this artifact passed the publish gate and its browser
      // review recorded no technical findings, so it becomes the project's
      // current preview. Later revisions replace it only by earning the
      // same recorded review; a failed revision never promotes.
      const artifact=db.prepare(`
        SELECT a.id, a.project FROM worker_artifacts a JOIN worker_projects p ON p.id=a.project
        WHERE a.dispatch=? AND p.id=? AND p.tenant=? AND p.owner=?
      `).get(dispatch,scope.project,scope.tenant,scope.owner);
      if (artifact) db.prepare("INSERT OR REPLACE INTO worker_project_previews VALUES (?,?,?)")
        .run(artifact.project,artifact.id,Date.now());
    }
    return result.changes===1;
  } finally {db.close();}
}

import { randomUUID } from "node:crypto";
import { unzipSync } from "fflate";
import * as ts from "typescript";
import {
  clearProjectDeliveryFailure,
  ensureArtifactReviewRow,
  isSensitiveProjectPath,
  projectDelivery,
  projectDispatchNewerThan,
  projectDispatchRecord,
  projectInFlightDispatches,
  projectLatestCompletedDispatch,
  projectUnpublishedVerifiedDispatch,
  ProjectPublicationRefusalError,
  publishProjectSnapshot,
  readProjectArchive,
  recordArtifactReview,
  recordProjectDeliveryFailure,
  recordProjectDispatchDigestAttestation,
  type PublicationRefusalCategory,
  type PublicationRefusalClass,
} from "./project-worker-artifacts";
import { dispatchProjectSealCommand } from "./project-worker-tool";
import { getChatRunStore } from "./chat-runs";
import {
  EmptySnapshotError,
  fetchProjectCheckpoint,
  fetchProjectSnapshot,
  isSnapshotUnavailableError,
  snapshotDigest,
} from "./project-worker-snapshot";
import {
  formatProjectProblems,
  selectDeliverableFiles,
  selectSiteEntry,
  validateProjectAnchors,
  validateProjectFixedOverlayComposition,
  validateProjectForms,
  validateProjectHtml,
  validateProjectMarkers,
  validateProjectReferences,
  validateProjectResponsiveStyles,
  validateProjectStyles,
  type ProjectProblem,
} from "./project-reference-validation";
import {
  RENDERED_REVIEW_MIN_BUDGET_MS,
  RENDERED_REVIEW_RESERVE_MS,
  computeRenderedReviewBudget,
  runRenderedReview,
  type RenderedReviewResult,
} from "./project-rendered-review";

/** The one authoritative end-to-end deadline for a review call
 * (WS13 budget ruling): the delivery pipeline gives every
 * review call an AbortSignal.timeout of this length
 * (run-delivery-pipeline.ts), and everything inside the review
 * — the settle wait, the fetches, the rendered review, the
 * publication commit — composes from this clock instead of
 * carrying independent budgets that can overrun it. */
const REVIEW_CALLER_BUDGET_MS = 150_000;

/**
 * Technical review for agent-built projects (paul, 2026-12-08).
 *
 * The managed build path earns a version its "reviewed" status through
 * its validate/publish/visual-review tools. Projects built by the
 * Langdock agents through the MCP bridge never pass through those
 * tools: their versions are published by the delivery route with no
 * review row at all, so they can never become the promoted preview and
 * the chat panel's auto-open rule (a completed, technically verified
 * previewable project) can never fire for them.
 *
 * This module closes that gap server-side, after a primary chat run:
 * when the run produced a new version of a website project, the
 * published snapshot itself is checked with the same deterministic
 * deliverable gate the managed path uses (every local reference in the
 * HTML/CSS resolves to a project file, and every HTML page is a
 * complete document) and the verdict is recorded through the standard
 * review path, which promotes passing versions to the current preview.
 * Non-website workspaces are never reviewed or promoted, so terminal
 * and file work keeps the panel closed, as required.
 */

export interface BridgeProjectState {
  newestVersionId: string | null;
  publishable: string | null;
}

export function bridgeProjectState(
  dbPath: string,
  tenant: string,
  owner: string,
  conversation: string,
): BridgeProjectState | null {
  try {
    const delivery = projectDelivery(dbPath, tenant, owner, conversation);
    if (!delivery) return null;
    return {
      newestVersionId: delivery.versions[0]?.id ?? null,
      publishable: delivery.publishable,
    };
  } catch {
    return null;
  }
}

export type BridgeReviewOutcome =
  | "reviewed"
  | "incomplete"
  | "not-a-website"
  | "unavailable";

/** One snapshot attempt's verdict inside the run review: the
 * snapshot published as a new version, or its deliverable proved
 * byte-identical to the newest reviewed version's manifest. The
 * identity splits in two: "unchanged-verified" when the judged
 * dispatch is the reviewed version's own (or already has a
 * version) — nothing is left unattested, and the run-level
 * outcome is already-reviewed; "unchanged-unattested" when the
 * judged dispatch is NEWER verified work with no version of its
 * own — no revision is manufactured for an unchanged workspace
 * (paul, 2026-12-09), but the identity alone must not read as a
 * delivered success for the run that left that work behind
 * (battery attempt 16 build 2, 2026-12-16). */
type SnapshotAttemptResult =
  | "published"
  | "unchanged-verified"
  | "unchanged-unattested";

/** The cycle-134 seal dispatch: issue one trivially succeeding
 * platform dispatch for the conversation's project through the
 * normal bridge path and return its dispatch id, or null when
 * the seal could not be issued (bridge path unconfigured, the
 * command did not settle verified). Production dispatches the
 * `true` command via dispatchProjectSealCommand; tests
 * substitute a journal-backed fake. */
export type ProjectSealDispatch = (
  args: {
    tenantId: string;
    userId: string;
    conversationId: string;
    runId: string;
  },
  signal: AbortSignal,
) => Promise<string | null>;

const defaultSealDispatch: ProjectSealDispatch = (sealArgs, signal) =>
  dispatchProjectSealCommand(sealArgs, signal);

/** The worker handed this run its workspace snapshot and the
 * artifact store refused to publish it (as opposed to the snapshot
 * FETCH failing, where the run's work was never in hand at all).
 * The distinction decides the store fallback below: when the run's
 * own current work was fetched but could not be published, no
 * stored version may absorb the run's verdict — an older version's
 * bytes are not this run's work (battery restart build 2,
 * 2026-12-10: a modification run closed "reviewed" against the
 * previous build's leftover artifact after its own publication was
 * denied). */
class PublicationError extends Error {
  readonly cause: unknown;
  /** The publication gate's concrete problems, when the refusal
   * carried them structurally (cycle 125: the store's refusal
   * error carries the ProjectProblem[]); empty for publication
   * failures of any other kind. The review's catch surfaces them
   * in its returned problems, so the delivery pipeline's repair
   * and completion prompts can name the exact references that do
   * not resolve — before this cycle the catch returned
   * `problems: []` for every error outcome, and the repair prompt
   * quoted an empty list for exactly the failures where the list
   * mattered most. */
  readonly problems: readonly ProjectProblem[];
  /** The publication gate's refusal class and recoverability
   * category, carried structurally from the store's refusal
   * error (cycle 126); undefined for publication failures that
   * are not gate refusals. The delivery pipeline branches its
   * recovery on the category — a class S (security) refusal gets
   * no corrective pass — instead of parsing the message. */
  readonly refusalClass?: PublicationRefusalClass;
  readonly refusalCategory?: PublicationRefusalCategory;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "PublicationError";
    this.cause = cause;
    this.problems =
      cause instanceof ProjectPublicationRefusalError ? cause.problems : [];
    if (cause instanceof ProjectPublicationRefusalError) {
      this.refusalClass = cause.refusalClass;
      this.refusalCategory = cause.refusalCategory;
    }
  }
}

/** Item 17 (repair-progress verification): the freshly fetched
 * snapshot's deliverable is byte-identical to the one a previous
 * review in the same run already refused (the caller passed that
 * fingerprint as `refusedDigest`). The gate is deterministic over
 * the deliverable closure, so re-running it over identical bytes
 * can only reproduce the refusal — the review short-circuits and
 * reports the no-progress verdict instead, so the delivery
 * pipeline can count the repair pass as one that changed nothing
 * and close the run honestly rather than spend its remaining
 * passes re-judging an unchanged artifact (Munich requalification
 * on ecee1a83, run_84310457: two repair passes, zero effective
 * change to the refused snapshot, three identical refusals). */
class NoRepairProgressError extends Error {
  readonly digest: string;
  constructor(digest: string) {
    super("deliverable unchanged since the refusal already recorded for this run");
    this.name = "NoRepairProgressError";
    this.digest = digest;
  }
}

/** JavaScript syntax gate: a truncated or malformed script passes
 * the reference check (the file exists) while silently killing
 * every behavior on the page — benchmark run 5 promoted a site
 * whose main.js ended mid-function, leaving the hero text hidden
 * and the auto-scroll dead. Parse every in-scope script with the
 * TypeScript compiler's parser (diagnostics only; nothing is
 * executed) and report parse errors as gate problems. */
export function validateProjectScripts(
  files: ReadonlyMap<string, Uint8Array>,
  options: { fromDir?: string } = {},
): string[] {
  const problems: string[] = [];
  const decoder = new TextDecoder();
  for (const [path, data] of files) {
    if (options.fromDir && !path.startsWith(options.fromDir)) continue;
    if (!/\.(?:m?js|cjs)$/i.test(path)) continue;
    const parsed = ts.createSourceFile(
      path,
      decoder.decode(data),
      ts.ScriptTarget.Latest,
      true,
    ) as ts.SourceFile & { parseDiagnostics?: readonly ts.DiagnosticWithLocation[] };
    // A stub parses cleanly too: benchmark run 7 shipped a main.js
    // containing only a comment (/*END*/), which passed the syntax
    // gate while every behavior the page depended on was missing.
    // A script with no executable statements at all is not a
    // deliverable.
    if (parsed.statements.length === 0) {
      problems.push(`${path}: contains no executable code`);
      continue;
    }
    for (const diagnostic of parsed.parseDiagnostics ?? []) {
      const line = diagnostic.file
        ? ts.getLineAndCharacterOfPosition(diagnostic.file, diagnostic.start ?? 0).line + 1
        : 0;
      problems.push(
        `${path}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}${line ? ` (line ${line})` : ""}`,
      );
      if (problems.length >= 10) return problems;
    }
  }
  return problems;
}

/** Run the deliverable check over one published artifact's own files
 * and record the verdict. Purely database-local (no worker round
 * trip): the artifact archive is the deliverable of record. */
export function reviewBridgeArtifact(
  dbPath: string,
  scope: { tenant: string; owner: string; project: string },
  artifact: { id: string; dispatch: string },
  reviewId: string,
  problemsOut?: string[],
): BridgeReviewOutcome {
  const bytes = readProjectArchive(dbPath, scope, artifact.id);
  if (!bytes) return "unavailable";
  let files: Map<string, Uint8Array>;
  try {
    files = new Map(
      Object.entries(unzipSync(bytes)).map(([name, data]) => [name, data as Uint8Array]),
    );
  } catch {
    return "unavailable";
  }
  // The artifact IS the deliverable set (cycle 126: publication
  // stores exactly the entry page's reference closure), so the
  // gates run over the artifact's files as they stand — what is
  // reviewed is byte-identical to what is previewed and
  // downloaded. Before the deliverable model, the artifact held
  // the whole workspace snapshot and this gate scoped itself to
  // the entry's folder to keep the agent's research downloads and
  // scratch material (a copied reference site under ref/ failed a
  // sound portfolio on 2026-12-08 over its missing favicon) from
  // vetoing the site; that scoping is now the closure's job, done
  // once at publication. The no-entry outcome remains reachable
  // only for artifacts published before the gate refused them.
  const entry = selectSiteEntry([...files.keys()]);
  if (!entry) return "not-a-website";
  const digest = snapshotDigest(files);
  ensureArtifactReviewRow(dbPath, scope, artifact.id, digest);
  const problems = [
    ...validateProjectReferences(files).map(
      (problem) =>
        problem.reference !== undefined
          ? `${problem.file}: "${problem.reference}" - ${problem.detail}`
          : `${problem.file}: ${problem.detail}`,
    ),
    // Cycle 129: the artifact review applies the same two
    // promise checks the publication gate applies (anchor
    // targets, leftover build markers), so an artifact that
    // predates the gate — or reaches review by any other
    // path — is judged by the same standard it is previewed
    // under.
    ...validateProjectAnchors(files).map(
      (problem) =>
        problem.reference !== undefined
          ? `${problem.file}: "${problem.reference}" - ${problem.detail}`
          : `${problem.file}: ${problem.detail}`,
    ),
    ...validateProjectMarkers(files).map(
      (problem) => `${problem.file}: ${problem.detail}`,
    ),
    // Stability backlog: the review applies the publication
    // gate's form-handling check as well (a delivered form
    // must have an action or a bound submit handler), so the
    // standard is the same on every path to the preview.
    ...validateProjectForms(files).map(
      (problem) =>
        problem.reference !== undefined
          ? `${problem.file}: "${problem.reference}" - ${problem.detail}`
          : `${problem.file}: ${problem.detail}`,
    ),
    // Cycle 131: the review applies the publication gate's
    // responsive-stylesheet check as well, so a version whose
    // CSS lost its width-based @media rules before delivery
    // is judged incomplete on this path too.
    ...validateProjectResponsiveStyles(files).map(
      (problem) => `${problem.file}: ${problem.detail}`,
    ),
    // Cycle 151: the review applies the zero-rules stylesheet
    // check beside the scripts gate, so a comment-only
    // stylesheet is named as unwritten on this path too
    // (attempt 23 build 5).
    ...validateProjectStyles(files).map(
      (problem) => `${problem.file}: ${problem.detail}`,
    ),
    // Backlog item 12 (cycle 135): the review applies the
    // publication gate's fixed-overlay composition check as
    // well, so a version whose menu overlay sits inside a
    // backdrop-filtered header is judged incomplete on this
    // path too.
    ...validateProjectFixedOverlayComposition(files).map(
      (problem) =>
        problem.reference !== undefined
          ? `${problem.file}: "${problem.reference}" - ${problem.detail}`
          : `${problem.file}: ${problem.detail}`,
    ),
    ...validateProjectHtml(files).map(
      (problem) => `${problem.file}: ${problem.detail}`,
    ),
    ...validateProjectScripts(files),
  ];
  if (problemsOut) problemsOut.push(...problems);
  if (problems.length) {
    recordArtifactReview(dbPath, scope, artifact.dispatch, "incomplete");
    return "incomplete";
  }
  return recordArtifactReview(dbPath, scope, artifact.dispatch, "reviewed", {
    snapshot: digest,
    reviewId,
  })
    ? "reviewed"
    : "unavailable";
}

/** After a Langdock-primary run: if the run left a new website version
 * behind (a fresh artifact, or a completed dispatch the delivery route
 * would publish on demand), publish and review it. Returns the outcome
 * token for logging plus the gate's concrete problems (which the
 * caller's repair continuation quotes back to the agent); never
 * throws. */
export async function reviewBridgeProjectAfterRun(args: {
  tenantId: string;
  userId: string;
  conversationId: string;
  runId: string;
  before: BridgeProjectState | null;
  signal: AbortSignal;
  /** The agent run's own last dispatch, captured before any
   *  server-side follow-up dispatches (image ingest) could become
   *  the newest one. Snapshotting THAT dispatch reviews the agent's
   *  deliverable, not the platform's housekeeping. */
  preferredDispatch?: string | null;
  /** Item 17: the deliverable fingerprint (`digest` of a previous
   *  review's result) that an earlier review in this same run
   *  already refused or judged incomplete. When the snapshot this
   *  review fetches carries the same fingerprint, its deliverable
   *  is byte-identical to the one already judged, so the review
   *  short-circuits with a no-progress verdict instead of
   *  re-running the gates over unchanged bytes. Only the delivery
   *  pipeline's post-repair re-review passes this; every other
   *  caller leaves it unset and is reviewed in full. */
  refusedDigest?: string | null;
  /** Test seams: the worker round trips. Production uses the real
   *  checkpoint query and snapshot fetch; tests substitute them to
   *  exercise the anchor order and the artifact fallbacks. */
  deps?: {
    fetchSnapshot?: typeof fetchProjectSnapshot;
    fetchCheckpoint?: typeof fetchProjectCheckpoint;
    /** Test seams for the cycle-132 settle wait below: how long
     *  to poll the dispatch journal for, and the total budget.
     *  Production uses the defaults beside the wait. */
    settlePollMs?: number;
    settleTimeoutMs?: number;
    /** Test seam for the cycle-134 seal dispatch below.
     *  Production issues the platform `true` command through
     *  the normal bridge path. */
    sealDispatch?: ProjectSealDispatch;
    /** Test seam for the WS13 rendered browser review below.
     *  Production runs the real headless-Chromium review, and
     *  only when ORBA_RENDERED_REVIEW=1 (the prototype ships
     *  dark; see docs/rendered-browser-gate.md). The third
     *  argument carries the rendered budget computed from the
     *  review's one authoritative clock; injected seams may
     *  ignore it. */
    renderedReview?: (
      files: ReadonlyMap<string, Uint8Array>,
      signal: AbortSignal,
      options?: { budgetMs?: number },
    ) => Promise<RenderedReviewResult>;
  };
}): Promise<{
  outcome: string;
  problems: string[];
  reason?: string;
  /** The publication refusal's class and recoverability category
   * (cycle 126), present when the outcome is a gate refusal: the
   * delivery pipeline branches its recovery on the category
   * instead of parsing the outcome token. */
  refusalClass?: PublicationRefusalClass;
  refusalCategory?: PublicationRefusalCategory;
  /** Item 17: the fingerprint of the deliverable this review
   *  judged — the snapshot digest of the deliverable closure it
   *  fetched (or, on the store-fallback path, the judged
   *  version's review manifest, the same digest domain). Present
   *  whenever a snapshot or stored version was actually judged;
   *  the delivery pipeline carries it into the post-repair
   *  re-review as `refusedDigest`. One exception: a refusal
   *  resting on a rendered review that could not run or could
   *  not verify carries no fingerprint, because that verdict was
   *  not determined by the bytes (item 17 refinement). */
  digest?: string;
  /** Item 17: true when this review short-circuited because the
   *  fetched deliverable is byte-identical to the fingerprint
   *  the caller passed as `refusedDigest` — the repair pass
   *  being re-checked changed nothing the gate judges. The
   *  outcome token is "no-repair-progress" and the gates were
   *  NOT re-run. */
  noRepairProgress?: boolean;
  /** Cycle 150: true when the review's terminal failure is the
   *  snapshot-unavailability INFRASTRUCTURE failure — the
   *  worker's bare refusal that carries no verdict on the
   *  workspace (a stale checkpoint, an auth or lease failure) —
   *  as opposed to a content refusal, a structured snapshot
   *  refusal, an integrity failure, or a judged verdict. The
   *  delivery pipeline keys its cycle-150 terminal recovery on
   *  this flag, never on the outcome text: an infrastructure
   *  failure is not a content refusal and consumes no agent
   *  corrective slot. */
  infrastructureFailure?: boolean;
  /** Cycle 150: true when the snapshot this review judged was
   *  obtained through the one bounded infrastructure recovery
   *  (the checkpoint recapture below) rather than through a
   *  recorded anchor. */
  snapshotRecovered?: boolean;
}> {
  const dbPath = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  if (!dbPath) return { outcome: "skipped", problems: [] };
  // Item 17: the deliverable fingerprint of the snapshot this
  // review most recently fetched, carried into the result so the
  // caller can hand it back as `refusedDigest` after a repair
  // pass. Declared outside the try so the error path can report
  // it too (a gate refusal exits through the catch).
  let judgedDigest: string | null = null;
  // Item 17 refinement (independent QA): set when this review's
  // rendered gate refused because the rendered review could not
  // run ("unavailable") or could not verify ("incomplete"). That
  // verdict is NOT a pure function of the deliverable's bytes —
  // it turns on browser launch, the remaining budget recomputed
  // per call, or the caller's signal — so identical bytes could
  // pass on a later attempt once the infrastructure recovers.
  // The error path below therefore withholds the fingerprint for
  // such a refusal: no digest is carried forward, and a
  // post-repair re-review judges in full instead of
  // short-circuiting on a verdict the bytes never determined.
  let renderedUnverified = false;
  // Cycle 150: set when the snapshot this review judged was
  // obtained through the one bounded infrastructure recovery
  // (the checkpoint recapture in the anchor loop below).
  // Declared with the other cross-path review state: the
  // artifact-review return after the anchor block reports it.
  let snapshotRecovered = false;
  try {
    // The review's one authoritative clock starts here; the
    // settle wait and the rendered review below both draw
    // their budgets from it explicitly.
    const reviewStartedAt = Date.now();
    let delivery = projectDelivery(
      dbPath,
      args.tenantId,
      args.userId,
      args.conversationId,
    );
    if (!delivery) return { outcome: "skipped", problems: [] };
    const scope = {
      tenant: args.tenantId,
      owner: args.userId,
      project: delivery.project,
    };
    // Cycle 111: settle the project's recorded delivery failure
    // against this review. A review that verifies the workspace
    // (reviewed / already-reviewed) or finds nothing deliverable
    // (not-a-website) clears any earlier record outright; other
    // non-error outcomes clear it only when no unpublished work
    // remains. The error path (the catch below) is the mirror: it
    // records the failure when the run's changed work could not be
    // captured at all, so the loss is a visible state, not a silent
    // success (battery build 4, 2026-12-09).
    const clearDeliveryFailure = () => {
      try {
        clearProjectDeliveryFailure(dbPath, args.tenantId, args.userId, args.conversationId);
      } catch { /* the record is a courtesy surface; never fail a review over it */ }
    };
    const settleDeliveryFailure = () => {
      try {
        const now = projectDelivery(dbPath, args.tenantId, args.userId, args.conversationId);
        if (!now) return;
        // "No unpublished work remains" must be judged on the
        // newest VERIFIED dispatch, not on the publishable
        // pointer: a trailing dispatch that never completed (a
        // lost-result command left 'interrupted') holds publishable
        // at null even while a completed dispatch's work has no
        // version — exactly the state a recorded failure describes
        // — and keying the clear on publishable erased such a
        // record on the next non-error review (2026-12-10).
        const latestCompleted = projectLatestCompletedDispatch(
          dbPath, args.tenantId, args.userId, args.conversationId,
        );
        const unpublished = !!latestCompleted &&
          !now.versions.some((version) => version.dispatch === latestCompleted.dispatch);
        if (!unpublished) clearDeliveryFailure();
      } catch { /* as above */ }
    };
    // Cycle 132: wait for this project's in-flight dispatches to
    // settle before asking the worker for anything. The worker is
    // single-flight: while it executes a command it refuses every
    // other request (429 worker_busy), and the command deletes the
    // replay checkpoint at start and rewrites it only when it
    // settles — so a review that begins while a dispatch of the
    // very run it reviews is still executing (the run's final tool
    // execution can outlive the agent segment in a detached MCP
    // execution: Costa Azul re-proof #2, 2026-12-12, where the
    // completion pass's last command settled ~a minute after the
    // pass closed) can neither query the checkpoint nor snapshot
    // any anchor, and the bounded retries below are far shorter
    // than a legitimate command's remaining runtime. Worse, once
    // that dispatch settles, the checkpoint advances past the
    // stranded anchor and no later reconciliation can ever
    // snapshot it. The dispatch journal knows exactly what is in
    // flight, so poll it — bounded, and never past the caller's
    // signal: a dispatch that does not settle inside the budget
    // leaves the review to fail exactly as honestly as before.
    {
      // The settle wait receives the caller's clock explicitly:
      // it may spend at most the caller budget minus the
      // reserve and minus the rendered review's minimum, so a
      // maximal settle wait still leaves a runnable review
      // behind it (WS13 budget ruling). At the defaults this
      // cap (120s) does not bind the 75s wait.
      const settleTimeoutMs = Math.min(
        args.deps?.settleTimeoutMs ?? 75_000,
        Math.max(
          0,
          REVIEW_CALLER_BUDGET_MS - RENDERED_REVIEW_RESERVE_MS - RENDERED_REVIEW_MIN_BUDGET_MS,
        ),
      );
      const settlePollMs = args.deps?.settlePollMs ?? 2_000;
      let inFlight = projectInFlightDispatches(
        dbPath, args.tenantId, args.userId, args.conversationId,
      );
      if (inFlight.length) {
        console.info(
          `[BRIDGE-REVIEW] run ${args.runId} waiting for ${inFlight.length} in-flight dispatch(es) to settle before review (${inFlight.join(",")})`,
        );
        const settleDeadline = Date.now() + settleTimeoutMs;
        while (inFlight.length && !args.signal.aborted && Date.now() < settleDeadline) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, settlePollMs);
            args.signal.addEventListener(
              "abort",
              () => { clearTimeout(timer); resolve(undefined); },
              { once: true },
            );
          });
          inFlight = projectInFlightDispatches(
            dbPath, args.tenantId, args.userId, args.conversationId,
          );
        }
        if (inFlight.length)
          console.info(
            `[BRIDGE-REVIEW] run ${args.runId} ${args.signal.aborted ? "review signal aborted" : "settle budget exhausted"} with ${inFlight.length} dispatch(es) still in flight (${inFlight.join(",")}); proceeding — the worker may refuse the snapshot`,
          );
        // The wait may have changed the delivery state the anchor
        // selection and the store fallback judge against (the
        // publishable pointer was held at null by the in-flight
        // row); re-read it, as the post-publication read below
        // already does for its own transition.
        delivery =
          projectDelivery(dbPath, args.tenantId, args.userId, args.conversationId) ??
          delivery;
      }
    }
    // Snapshot anchors, in the order they are attempted. The worker
    // can only snapshot the dispatch its replay checkpoint names,
    // so the FIRST anchor is the checkpoint itself, asked from the
    // worker — the only authority on it. The dispatch-record
    // anchors follow as fallbacks for workers that cannot answer
    // the query yet: the preferred dispatch (which may predate the
    // final exit-0 command) and the newest completed dispatch (the
    // checkpoint owner in the cases where the preferred anchor
    // misses it). Guessing from the records alone wedged the
    // Form & Fold review on 2026-12-09: the records' states had
    // diverged from the worker's verified outcomes, every guessed
    // anchor was refused, and the site was never reviewed.
    const anchors: string[] = [];
    const addAnchor = (dispatch: string | null | undefined) => {
      if (
        dispatch &&
        dispatch !== args.before?.publishable &&
        !anchors.includes(dispatch)
      )
        anchors.push(dispatch);
    };
    const fetchCheckpoint = args.deps?.fetchCheckpoint ?? fetchProjectCheckpoint;
    // Cycle 116: the checkpoint query is a single-flight worker
    // read, and its failure modes are transient by construction —
    // the worker refuses every other request while it is executing
    // anything (429 worker_busy: the tail of this run's own work,
    // a media ingest), and the SSH relay can drop a result
    // outright. One bounded retry after a short wait, mirroring
    // the snapshot attempt's retry below. A null answer (the
    // worker honestly has no checkpoint: its last dispatch did
    // not complete cleanly) is an ANSWER, not a failure, and is
    // not retried. The two cases are also kept apart in the
    // refusal log line further down: before this cycle, both a
    // thrown query and a null answer rendered as "unavailable"
    // through the nullish formatting, and the battery attempt-4
    // build-2 diagnosis (2026-12-10) could not tell from the log
    // which of them had happened.
    let workerCheckpoint: string | null | undefined;
    let checkpointQueryFailed = false;
    try {
      workerCheckpoint = await fetchCheckpoint(scope, args.signal);
    } catch (error) {
      console.info(
        `[BRIDGE-REVIEW] run ${args.runId} checkpoint query failed (${error instanceof Error ? error.message.replace(/\s+/g, " ").slice(0, 120) : String(error)}); retrying once`,
      );
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      try {
        workerCheckpoint = await fetchCheckpoint(scope, args.signal);
      } catch {
        checkpointQueryFailed = true;
        workerCheckpoint = undefined;
      }
    }
    if (workerCheckpoint) addAnchor(workerCheckpoint);
    addAnchor(args.preferredDispatch ?? delivery.publishable);
    // Fallback anchor: the newest dispatch overall may not be
    // publishable (its exit code, or a trailing housekeeping
    // dispatch that failed/was interrupted) — that must not veto
    // reviewing the work. Snapshot the newest COMPLETED dispatch
    // instead, when it is newer than the last snapshotted one.
    const latest = projectLatestCompletedDispatch(
      dbPath,
      args.tenantId,
      args.userId,
      args.conversationId,
    );
    if (latest && latest.dispatch !== delivery.versions[0]?.dispatch)
      addAnchor(latest.dispatch);
    let storeFallbackVersionId: string | null = null;
    if (anchors.length) {
      // The delivery state the attempts compare against (captured
      // once; `delivery` itself is re-read after a publication).
      const deliveryAtStart = delivery;
      const fetchSnapshot = args.deps?.fetchSnapshot ?? fetchProjectSnapshot;
      const sealDispatch = args.deps?.sealDispatch ?? defaultSealDispatch;
      // WS13 rendered browser review (prototype, ships dark):
      // production runs the real headless-Chromium review only
      // when ORBA_RENDERED_REVIEW=1; tests inject it through the
      // deps seam. See docs/rendered-browser-gate.md.
      const renderedReview =
        args.deps?.renderedReview ??
        (process.env.ORBA_RENDERED_REVIEW === "1"
          ? (
              files: ReadonlyMap<string, Uint8Array>,
              signal: AbortSignal,
              options?: { budgetMs?: number },
            ) =>
              runRenderedReview(files, {
                signal,
                ...(options?.budgetMs ? { budgetMs: options.budgetMs } : {}),
              })
          : undefined);
      // One rendered verdict per distinct deliverable per review:
      // the seal below re-publishes byte-identical files, and
      // identical bytes render identically.
      const renderedVerdicts = new Map<string, RenderedReviewResult>();
      // One anchor attempt: fetch the workspace snapshot and publish
      // it as a new version — unless the content is byte-identical
      // to the newest already-verified version, in which case the
      // existing immutable version is the review's subject and no
      // new revision is manufactured for an unchanged workspace
      // (paul, 2026-12-09).
      const attempt = async (
        anchor: string,
        attemptOptions?: { retryFetch?: boolean },
      ): Promise<SnapshotAttemptResult> => {
        // The digest of this attempt's fetched snapshot, recorded
        // before any publication try: the cycle-134 seal below
        // requires the post-seal snapshot to match it exactly.
        let fetchedDigest: string | null = null;
        // WS13: the rendered browser gate, run over the fetched
        // snapshot's deliverable closure after the static gates
        // pass and before the store commits anything. The static
        // pre-check mirrors publishProjectSnapshot's own gate
        // order (sensitive member, then the reference validators
        // over the closure) so the browser only ever renders a
        // deliverable the store would accept statically — and a
        // static refusal surfaces from here with exactly the
        // problems and class the store would have produced. The
        // store remains the backstop for every other caller.
        const renderedGate = async (
          files: ReadonlyMap<string, Uint8Array>,
        ): Promise<void> => {
          if (!renderedReview) return;
          const deliverable = selectDeliverableFiles(files);
          if (!deliverable) return; // the store refuses no-entry by name
          const sensitiveMember = [...deliverable.keys()]
            .sort()
            .find((path) => isSensitiveProjectPath(path));
          if (sensitiveMember)
            throw new PublicationError(
              new ProjectPublicationRefusalError(
                [{
                  file: sensitiveMember,
                  detail: "Sensitive file: a published site must never carry credentials, keys or secrets. Remove the reference to this file (or the file itself) so it is not part of the site.",
                }],
                {
                  refusalClass: "sensitive-file",
                  message: `Project publication refused: the site references a sensitive file that must never be published: "${sensitiveMember}"`,
                },
              ),
            );
          const staticProblems = [
            ...validateProjectReferences(deliverable),
            ...validateProjectAnchors(deliverable),
            ...validateProjectMarkers(deliverable),
            ...validateProjectForms(deliverable),
            ...validateProjectResponsiveStyles(deliverable),
            ...validateProjectStyles(deliverable),
            ...validateProjectFixedOverlayComposition(deliverable),
          ];
          if (staticProblems.length)
            throw new PublicationError(
              new ProjectPublicationRefusalError(staticProblems),
            );
          const digest = snapshotDigest(deliverable);
          let result = renderedVerdicts.get(digest);
          if (!result) {
            // The rendered review receives the remaining budget
            // explicitly: the caller's clock minus what the
            // settle wait and the fetches already spent, minus
            // the reserve for the publication that follows.
            // Below the floor it fails fast as "unavailable",
            // naming the budget, instead of starting a render
            // that cannot finish (WS13 budget ruling).
            const budget = computeRenderedReviewBudget({
              callerBudgetMs: REVIEW_CALLER_BUDGET_MS,
              elapsedMs: Date.now() - reviewStartedAt,
            });
            result =
              budget.budgetMs === null
                ? {
                    status: "unavailable",
                    problems: [],
                    evidence: [],
                    reason:
                      `the settle wait and the review steps before it left ${Math.max(0, Math.round(budget.availableMs / 1000))}s of the review budget, ` +
                      `below the ${RENDERED_REVIEW_MIN_BUDGET_MS / 1000}s minimum a rendered review needs (reserve ${RENDERED_REVIEW_RESERVE_MS / 1000}s held for publication)`,
                  }
                : await renderedReview(deliverable, args.signal, { budgetMs: budget.budgetMs });
            renderedVerdicts.set(digest, result);
          }
          if (result.status === "failed")
            throw new PublicationError(
              new ProjectPublicationRefusalError(result.problems, {
                refusalClass: "rendered-review",
                message:
                  "Project publication refused: the rendered browser review found problems:\n" +
                  formatProjectProblems(result.problems),
              }),
            );
          if (result.status === "incomplete") {
            // F4: the review ran but could not verify the page
            // (a navigation control it cannot identify or
            // exercise). Refused as verification-incomplete —
            // class I like an unrun review, because it is not a
            // content defect the agent's repair pass should be
            // sent on as if the navigation were proven broken,
            // and it is never a silent pass. Item 17 refinement:
            // the verdict is not byte-determined, so this review
            // hands no fingerprint forward (see renderedUnverified
            // above).
            renderedUnverified = true;
            throw new PublicationError(
              new ProjectPublicationRefusalError([], {
                refusalClass: "integrity",
                message:
                  `Project publication refused: the rendered browser review could not verify the site (${result.reason}). ` +
                  "A publication cannot proceed on an unverified review.",
              }),
            );
          }
          if (result.status === "unavailable") {
            // Fail closed, and say so: a review that could not
            // run is an infrastructure failure (class I), never a
            // silent pass and never the agent's to repair.
            // Item 17 refinement: not byte-determined, so no
            // fingerprint is handed forward (see
            // renderedUnverified above).
            renderedUnverified = true;
            throw new PublicationError(
              new ProjectPublicationRefusalError([], {
                refusalClass: "integrity",
                message:
                  `Project publication refused: the rendered browser review could not run (${result.reason}). ` +
                  "A publication cannot proceed on an unrun review.",
              }),
            );
          }
        };
        // Publish one fetched snapshot under a dispatch: the
        // unchanged rule first, then the store's gate.
        const publishFetched = async (
          target: string,
          files: ReadonlyMap<string, Uint8Array>,
        ): Promise<SnapshotAttemptResult> => {
          const verified = deliveryAtStart.versions.find(
            (version) => version.reviewStatus === "reviewed",
          );
          // The verified version's manifest is the digest of its
          // artifact's files, and the artifact holds the
          // deliverable closure (cycle 126) — so the unchanged
          // test compares against the closure of THIS snapshot,
          // not the whole workspace: a run that only touched
          // working files has not changed the deliverable, and
          // no new revision is manufactured for it. A snapshot
          // with no entry has no deliverable subset; the whole
          // map stands in, cannot match a reviewed manifest, and
          // the publication attempt below refuses it by name.
          const closureDigest = snapshotDigest(selectDeliverableFiles(files) ?? files);
          if (verified && verified.reviewManifest === closureDigest) {
            // The judged state's deliverable is byte-identical
            // to the reviewed version's. Two shapes hide behind
            // that identity, and they must not share a verdict.
            // The judged dispatch is the reviewed version's own,
            // or already has a version: nothing is unattested,
            // and the identity is the whole story. Or the judged
            // dispatch is newer verified work with no version of
            // its own: a run dispatched commands and the
            // deliverable did not change — reading that identity
            // as a delivered success is the silent non-delivery
            // of battery attempt 16 build 2 (2026-12-16), where
            // a modification run closed already-reviewed, the
            // outcome cleared the delivery-failure record, and
            // the run's dispatch stranded for reconciliation on
            // every panel load. The verdicts now differ, the
            // digests are logged either way (the incident's
            // outcome line carried none of them, which is why
            // the agent's commands could not be told apart from
            // the platform's judgment), and a versionless judged
            // dispatch gets its digest identity recorded as an
            // attestation, so reconciliation stops re-judging
            // the same dispatch forever.
            const targetHasVersion = deliveryAtStart.versions.some(
              (version) => version.dispatch === target,
            );
            const unattested =
              !targetHasVersion &&
              target !== verified.dispatch &&
              projectDispatchNewerThan(
                dbPath, args.tenantId, args.userId, args.conversationId,
                target, verified.dispatch,
              );
            console.info(
              `[BRIDGE-REVIEW] run ${args.runId} snapshot unchanged: anchor=${target} closureDigest=${closureDigest} matchedManifest=${verified.reviewManifest} version=${verified.id} verdict=${unattested ? "unchanged-unattested" : "already-reviewed"}`,
            );
            if (!targetHasVersion) {
              try {
                recordProjectDispatchDigestAttestation(
                  dbPath, args.tenantId, args.userId, args.conversationId,
                  target, closureDigest, verified.id,
                );
              } catch { /* the attestation is a courtesy record; never fail a review over it */ }
            }
            return unattested ? "unchanged-unattested" : "unchanged-verified";
          }
          await renderedGate(files);
          try {
            publishProjectSnapshot(dbPath, scope, target, files);
          } catch (error) {
            throw new PublicationError(error);
          }
          return "published";
        };
        // Cycle 134 seal (attempt 14 build 1, run_571a024d): the
        // worker's replay checkpoint names the last SETTLED
        // dispatch regardless of exit code (cycle 123), while the
        // store's currency guard publishes only the newest
        // VERIFIED dispatch. When a run's final command settles
        // non-zero, the checkpoint anchor's snapshot is fetchable
        // and passes every content gate, but its row can never
        // satisfy the guard — and the newest verified dispatch
        // behind it can never be fetched, because the worker
        // serves only the checkpoint. The two currencies deadlock
        // and reconciliation re-strands on every load. The seal
        // reconciles them without touching either rule: ONE
        // no-op platform dispatch through the normal bridge path
        // settles exit 0 over the unchanged workspace, advancing
        // both pointers to a fresh dispatch; the review re-fetches
        // and publishes under the seal only when the bytes are
        // identical to the snapshot it already gated. Returns the
        // publication result, "mismatch" when the workspace
        // changed under the review (an honest refusal follows),
        // or null when the seal is unavailable or does not apply
        // (the caller falls back to today's honest refusal).
        const trySeal = async (): Promise<
          SnapshotAttemptResult | "mismatch" | null
        > => {
          if (!fetchedDigest) return null;
          // Never seal over work still executing: a dispatch
          // settling after the seal would advance the checkpoint
          // past it and strand exactly as before. The settle wait
          // above normally empties this set; re-check, because
          // the seal is a new dispatch of its own and time has
          // passed since the wait.
          if (
            projectInFlightDispatches(
              dbPath, args.tenantId, args.userId, args.conversationId,
            ).length
          )
            return null;
          // The shape, exactly: the anchor's row is terminal but
          // not verified. A VERIFIED anchor's denial is the
          // guard's legitimate veto (a newer verified dispatch
          // exists) and stands untouched; a still-running row is
          // not settled at all.
          const record = projectDispatchRecord(
            dbPath, args.tenantId, args.userId, args.conversationId, anchor,
          );
          if (
            !record ||
            record.state === "queued" ||
            record.state === "running" ||
            (record.state === "completed" && record.exitCode === 0)
          )
            return null;
          let sealId: string | null;
          try {
            sealId = await sealDispatch(
              {
                tenantId: args.tenantId,
                userId: args.userId,
                conversationId: args.conversationId,
                runId: args.runId,
              },
              args.signal,
            );
          } catch {
            return null;
          }
          if (!sealId) return null;
          // The worker's checkpoint must have advanced to the
          // seal dispatch (asked fresh: the answer the review
          // already holds predates the seal). If it did not, the
          // seal did not take over the workspace's attestation
          // and nothing may publish under it.
          let advanced: string | null | undefined;
          try {
            advanced = await fetchCheckpoint(scope, args.signal);
          } catch {
            return null;
          }
          if (advanced !== sealId) return null;
          let sealedFiles: ReadonlyMap<string, Uint8Array>;
          try {
            ({ files: sealedFiles } = await fetchSnapshot(scope, sealId, args.signal));
          } catch {
            return null;
          }
          // Byte-for-byte: the seal is a no-op, so the state it
          // attests must be the state the review already gated.
          // A difference means the workspace changed under the
          // review and the fetched snapshot's gates no longer
          // attest what would be published.
          if (snapshotDigest(sealedFiles) !== fetchedDigest) return "mismatch";
          // Provenance: the version's anchor is the seal
          // dispatch; its content is the run's own work, verified
          // unchanged across the seal. Say so in the log, since
          // the anchor no longer names the agent's last command.
          console.info(
            `[BRIDGE-REVIEW] run ${args.runId} sealed checkpoint anchor ${anchor} under platform dispatch ${sealId} (settled-but-unverified anchor; workspace bytes verified unchanged across the seal)`,
          );
          return publishFetched(sealId, sealedFiles);
        };
        const fetchOnce = async (): Promise<SnapshotAttemptResult> => {
          const { files } = await fetchSnapshot(scope, anchor, args.signal);
          fetchedDigest = snapshotDigest(files);
          // Item 17: fingerprint the deliverable closure — the
          // exact set the gate judges (the same digest the
          // unchanged-verified test below compares against a
          // reviewed version's manifest). When the caller is
          // re-checking a repair pass against the fingerprint of
          // the state its refusal already judged and the closure
          // is byte-identical, the repair changed nothing the
          // gate can see: stop here, before any gate or
          // publication runs over the same bytes again. (A repair
          // that changed only working files outside the closure
          // also lands here, correctly: the deliverable the user
          // would be served is unchanged.)
          const deliverableDigest = snapshotDigest(
            selectDeliverableFiles(files) ?? files,
          );
          judgedDigest = deliverableDigest;
          if (args.refusedDigest && deliverableDigest === args.refusedDigest)
            throw new NoRepairProgressError(deliverableDigest);
          return publishFetched(anchor, files);
        };
        try {
          return await fetchOnce();
        } catch (error) {
          // Item 17: a no-progress verdict is final for this
          // review — no retry and no seal can change identical
          // bytes.
          if (error instanceof NoRepairProgressError) throw error;
          if (error instanceof EmptySnapshotError) throw error;
          // A rendered-review refusal is a verdict on the exact
          // bytes just fetched: re-fetching and re-rendering the
          // same snapshot cannot change it, and a second render
          // would only spend the review's budget. It stands as
          // this anchor's outcome without the retry below.
          if (
            error instanceof PublicationError &&
            error.refusalClass === "rendered-review"
          )
            throw error;
          // The seal applies to exactly one denial shape: the
          // store's currency guard refused the worker-checkpoint
          // anchor itself (refusal class "denied" — every content
          // gate already passed) — and at most once per review.
          if (
            error instanceof PublicationError &&
            error.refusalClass === "denied" &&
            anchor === workerCheckpoint &&
            !sealUsed
          ) {
            sealUsed = true;
            const sealed = await trySeal();
            if (sealed === "mismatch")
              throw new PublicationError(
                new ProjectPublicationRefusalError([], {
                  refusalClass: "denied",
                  message:
                    "Project artifact publication denied: the workspace changed while the review sealed the checkpoint anchor, so the gated snapshot no longer attests the current state",
                }),
              );
            if (sealed) return sealed;
          }
          // Cycle 150: the checkpoint-recapture attempt (the
          // anchor loop's one bounded infrastructure recovery)
          // fetches exactly once — it IS the bounded retry, and
          // this materialization retry does not stack on top of
          // it.
          if (attemptOptions?.retryFetch === false) throw error;
          // The worker may still be materializing the snapshot when
          // the run ends; one short retry before moving on.
          await new Promise((resolve) => setTimeout(resolve, 3_000));
          return fetchOnce();
        }
      };
      let snapshotError: unknown = null;
      // Cycle 134: at most one seal per review, however many
      // anchors are attempted.
      let sealUsed = false;
      // Cycle 125: the PublicationError itself is kept, not only
      // its cause — it carries the refusal's concrete problems,
      // which the catch below surfaces in the returned problems.
      let publicationError: PublicationError | null = null;
      let snapshotted = false;
      // Cycle 150 (ChatGPT reply #23, decision A): the one
      // bounded infrastructure recovery. When every recorded
      // anchor fails at the fetch with the snapshot-unavailability
      // failure — the worker's bare refusal that carries no
      // verdict on the workspace (a stale checkpoint's 409, an
      // auth or lease failure) — and no content verdict of any
      // kind was reached, the review may recapture the intended
      // deliverable ONCE: ask the worker for its checkpoint again
      // (the answer the anchor selection holds predates the
      // failed fetches, and the failure's own shapes — the
      // checkpoint advancing past the anchor while the fetch was
      // in flight, a lease refusal on a checkpoint that has since
      // settled — mean the current answer can name the dispatch
      // whose snapshot IS the run's deliverable now) and attempt
      // that dispatch through the same gates. The candidate is
      // accepted only under all of:
      // - ownership: the dispatch is recorded in THIS
      //   conversation's dispatch journal (projectDispatchRecord
      //   is scoped by tenant/owner/conversation; a dispatch of
      //   any other conversation is unknown here and is never
      //   substituted for the run's deliverable);
      // - currency: it is one of the anchors already attempted
      //   (the same immutable dispatch, recaptured under a fresh
      //   request), or it is the journal's newest completed
      //   dispatch, or it is newer in the journal's order than
      //   that dispatch — never an earlier workspace state
      //   substituted for the intended one;
      // - the pre-run exclusion the anchors themselves observe:
      //   the run's `before` publishable pointer is not a
      //   candidate (snapshotting it would judge pre-run work).
      // Content integrity is enforced where it always is: the
      // fetch verifies the worker's result signature and every
      // file's sha256 before a single byte is judged, an
      // integrity failure is not this failure class and earns
      // no recovery, and the recovered snapshot then faces the
      // full gate unchanged. A candidate that fails any check
      // earns no attempt at all. The recovery is spent at most
      // once per review, and the recovery attempt itself fetches
      // exactly once (see the attempt's retryFetch option): the
      // bound is structural, not a counter that can be reset.
      let snapshotRecoveryUsed = false;
      const snapshotRecoveryAnchor = async (): Promise<string | null> => {
        let current: string | null | undefined;
        try {
          current = await fetchCheckpoint(scope, args.signal);
        } catch {
          return null;
        }
        if (!current) return null;
        if (current === (args.before?.publishable ?? null)) return null;
        let record: ReturnType<typeof projectDispatchRecord>;
        try {
          record = projectDispatchRecord(
            dbPath, args.tenantId, args.userId, args.conversationId, current,
          );
        } catch {
          return null;
        }
        if (!record) {
          console.info(
            `[BRIDGE-REVIEW] run ${args.runId} snapshot recovery refused: the worker checkpoint names dispatch ${current}, which is not recorded for this conversation — a foreign dispatch is never substituted for the run's deliverable`,
          );
          return null;
        }
        if (!anchors.includes(current)) {
          const newestCompleted = projectLatestCompletedDispatch(
            dbPath, args.tenantId, args.userId, args.conversationId,
          );
          const isNewest =
            newestCompleted?.dispatch === current ||
            (newestCompleted !== undefined &&
              projectDispatchNewerThan(
                dbPath, args.tenantId, args.userId, args.conversationId,
                current, newestCompleted.dispatch,
              ));
          if (!isNewest) {
            console.info(
              `[BRIDGE-REVIEW] run ${args.runId} snapshot recovery refused: the worker checkpoint names dispatch ${current}, which is older than this conversation's newest completed dispatch — an earlier workspace state is never substituted for the intended deliverable`,
            );
            return null;
          }
        }
        console.info(
          `[BRIDGE-REVIEW] run ${args.runId} snapshot unavailable for the attempted anchors (${anchors.join(",")}); infrastructure recovery: recapturing the intended deliverable under the worker checkpoint's current dispatch ${current}`,
        );
        return current;
      };
      let anchorIndex = 0;
      while (anchorIndex < anchors.length) {
        const anchor = anchors[anchorIndex];
        anchorIndex += 1;
        // The recovery attempt is the one appended by the
        // injection below (it is always the list's last entry
        // when it runs); it fetches exactly once.
        const isRecoveryAttempt =
          snapshotRecoveryUsed && anchorIndex === anchors.length;
        try {
          const result = await attempt(
            anchor,
            isRecoveryAttempt ? { retryFetch: false } : undefined,
          );
          if (isRecoveryAttempt) snapshotRecovered = true;
          if (result === "unchanged-verified") {
            clearDeliveryFailure();
            return {
              outcome: "already-reviewed",
              problems: [],
              ...(snapshotRecovered ? { snapshotRecovered: true } : {}),
            };
          }
          if (result === "unchanged-unattested") {
            // Not a delivery success, and deliberately NOT a
            // clear: the run left newer verified work whose
            // deliverable is byte-identical to the reviewed
            // version, so nothing may be promoted — no revision
            // is manufactured for an unchanged workspace — but
            // the work is unattested as a delivery, and the
            // pipeline's repair / honest-close machinery owns
            // what happens next. The delivery-failure record is
            // left exactly as it stands: clearing it here is
            // what made the attempt-16 build-2 non-delivery
            // silent (the record is the panel's only surface
            // for "the latest work is not in the preview").
            return {
              outcome: "unchanged-unattested",
              problems: [],
              ...(snapshotRecovered ? { snapshotRecovered: true } : {}),
            };
          }
          snapshotted = true;
          break;
        } catch (error) {
          // Item 17: the no-progress verdict ends the review —
          // trying the remaining anchors would only fetch older
          // states of the same workspace, and publishing one of
          // those after a repair pass would serve pre-repair
          // content under this run's name.
          if (error instanceof NoRepairProgressError) throw error;
          // An empty workspace holds nothing to deliver: a clean
          // skip, never a failed review (a commands-only
          // conversation once went through the repair loop for a
          // website that never existed).
          if (error instanceof EmptySnapshotError) {
            clearDeliveryFailure();
            return { outcome: "not-a-website", problems: [] };
          }
          if (error instanceof PublicationError) {
            // The snapshot WAS fetched — this run's current work
            // was in hand — and the store refused it. One benign
            // shape remains: the run's work is already stored
            // under this very dispatch (the panel's on-demand
            // collect published it while the run was in flight,
            // and the duplicate insert is what failed). Then the
            // review simply proceeds against that artifact below.
            // Otherwise the refusal stands as this run's outcome:
            // the store fallback further down exists for snapshots
            // that could not be fetched at all, and adopting an
            // older stored version here would record this run's
            // verdict against content that is not its work.
            const stored = projectDelivery(
              dbPath, args.tenantId, args.userId, args.conversationId,
            )?.versions.find((version) => version.dispatch === anchor);
            if (stored) {
              // Mark it as the review's subject the way the
              // store fallback does, so the target selection
              // below does not mistake it for an unchanged
              // pre-run version and skip its review.
              storeFallbackVersionId = stored.id;
              snapshotted = true;
              break;
            }
            publicationError ??= error;
            continue;
          }
          snapshotError = error;
        }
        // Cycle 150: the recorded anchors are exhausted with no
        // snapshot in hand, no publication verdict reached, and
        // the standing failure is the snapshot-unavailability
        // infrastructure failure — spend the one recovery: append
        // the recapture candidate (when it verifies) as the
        // loop's final anchor. Any other standing failure — a
        // structured snapshot refusal (a verdict on the
        // workspace), an integrity failure, a transport error —
        // is not this failure class and earns no recovery; a
        // fetched-and-refused publication (publicationError set)
        // is a content verdict and is never substituted around.
        if (
          !snapshotted &&
          anchorIndex >= anchors.length &&
          !snapshotRecoveryUsed &&
          !publicationError &&
          isSnapshotUnavailableError(snapshotError)
        ) {
          snapshotRecoveryUsed = true;
          const recoveryAnchor = await snapshotRecoveryAnchor();
          if (recoveryAnchor) anchors.push(recoveryAnchor);
        }
      }
      if (!snapshotted) {
        // Every snapshot anchor was refused AT THE FETCH — the
        // publication-denied case never reaches this fallback (it
        // throws above): when the run's own work was fetched, only
        // its own publication or an honest error may follow. The
        // newest published version is still reviewable from the
        // artifact store when it has never been reviewed — whether
        // it was published during this run (the delivery route
        // publishes on demand while a run is in flight) or left
        // unreviewed by an earlier one (Form & Fold, 2026-12-09:
        // version 8324e634 published mid-run, orphaned when every
        // later review died on the snapshot anchor). Its archive
        // already passed the publication gate when it was
        // published, and the full deterministic review gate below
        // runs over its files unchanged, so no check is weakened.
        // A version that already carries a verdict is not
        // re-reviewed from the store: identical bytes cannot
        // change the verdict, and the current workspace's
        // unverifiability is the honest outcome — surface the
        // original error.
        const fresh = delivery.versions[0];
        const isNew = !!fresh && fresh.id !== args.before?.newestVersionId;
        const unreviewed =
          !!fresh && (fresh.reviewStatus === null || fresh.reviewStatus === "pending");
        const refusal = publicationError ?? snapshotError;
        console.info(
          `[BRIDGE-REVIEW] run ${args.runId} snapshot refused: anchors=${anchors.join(",") || "none"} workerCheckpoint=${checkpointQueryFailed ? "unavailable" : (workerCheckpoint ?? "none")} publishable=${delivery.publishable ?? "null"} latestCompleted=${latest?.dispatch ?? "null"} newestVersion=${fresh ? `${fresh.id}:${fresh.reviewStatus ?? "unreviewed"}` : "none"} error=${refusal instanceof Error ? refusal.message.replace(/\s+/g, " ").slice(0, 200) : String(refusal)}`,
        );
        // A publication refusal for work this run fetched is the
        // run's outcome, full stop: it propagates to the error
        // path (repair loop, recorded delivery failure) instead of
        // being papered over by reviewing a stored version whose
        // bytes predate the run.
        if (publicationError) throw publicationError;
        if (!fresh || (!isNew && !unreviewed)) throw snapshotError;
        console.info(
          `[BRIDGE-REVIEW] run ${args.runId} reviewing ${isNew ? "published" : "existing unreviewed"} version ${fresh.id} from the artifact store`,
        );
        storeFallbackVersionId = fresh.id;
      }
      delivery =
        projectDelivery(dbPath, args.tenantId, args.userId, args.conversationId) ??
        delivery;
    }
    const target = delivery.versions[0];
    if (
      !target ||
      (target.id === args.before?.newestVersionId &&
        target.id !== storeFallbackVersionId)
    ) {
      settleDeliveryFailure();
      return { outcome: "unchanged", problems: [] };
    }
    if (target.reviewStatus === "reviewed") {
      // The stored-version producer of already-reviewed: log the
      // judged version's own anchor and manifest alongside the
      // verdict, as the snapshot producer does, so every
      // already-reviewed outcome line names what it matched.
      console.info(
        `[BRIDGE-REVIEW] run ${args.runId} stored version already reviewed: anchor=${target.dispatch} closureDigest=${target.reviewManifest ?? "unknown"} matchedManifest=${target.reviewManifest ?? "unknown"} version=${target.id} verdict=already-reviewed`,
      );
      clearDeliveryFailure();
      return { outcome: "already-reviewed", problems: [] };
    }
    const problems: string[] = [];
    const outcome = reviewBridgeArtifact(
      dbPath,
      {
        tenant: args.tenantId,
        owner: args.userId,
        project: delivery.project,
      },
      target,
      `bridge-${args.runId}`,
      problems,
    );
    if (outcome === "reviewed" || outcome === "not-a-website") clearDeliveryFailure();
    else settleDeliveryFailure();
    return {
      outcome,
      problems,
      // Item 17: on this path the judged content is a stored
      // version; its review manifest is the same snapshot-digest
      // domain as a fetched closure's fingerprint (the digest
      // reviewBridgeArtifact recorded for it).
      digest: judgedDigest ?? target.reviewManifest ?? undefined,
      ...(snapshotRecovered ? { snapshotRecovered: true } : {}),
    };
  } catch (error) {
    // Item 17: the no-progress short-circuit is a verdict, not a
    // failure — the refusal it refers to was already recorded by
    // the review that produced it, so this path records nothing
    // and clears nothing; it only reports that the re-check was
    // not re-run against identical bytes. The delivery pipeline
    // owns the run's honest close from here.
    if (error instanceof NoRepairProgressError) {
      console.info(
        `[BRIDGE-REVIEW] run ${args.runId} deliverable unchanged since the refusal already judged in this run (fingerprint ${error.digest.slice(0, 12)}…); the gate verdict is not re-run against identical bytes`,
      );
      return {
        outcome: "no-repair-progress",
        problems: [],
        digest: error.digest,
        noRepairProgress: true,
      };
    }
    // The outcome lands in the run's log line; keep the cause with it
    // (an unexplained "error" cost a full diagnosis cycle on
    // 2026-12-08).
    const message = error instanceof Error ? error.message : String(error);
    // Cycle 111: an errored review whose run changed the publishable
    // dispatch means finished work exists that never became a
    // version. Record it as the project's delivery failure, with
    // this reason, so the panel shows it instead of silently
    // serving the previous version behind the agent's success
    // summary (battery build 4, 2026-12-09). Cycle 113: the record
    // must also fire when the publishable pointer never moved —
    // verified work with no version of its own is the failure,
    // however the pointer behaved.
    try {
      const now = projectDelivery(dbPath, args.tenantId, args.userId, args.conversationId);
      // The publishable pointer alone misses the shape where a
      // trailing never-completed dispatch holds it at null on both
      // sides of the run while the run's verified work sits
      // unpublished (2026-12-10): judge unpublished work on the
      // newest verified dispatch, as settleDeliveryFailure does.
      const latestCompleted = projectLatestCompletedDispatch(
        dbPath, args.tenantId, args.userId, args.conversationId,
      );
      const unpublishedVerifiedWork = !!latestCompleted &&
        !(now?.versions.some((version) => version.dispatch === latestCompleted.dispatch));
      if (
        (now?.publishable && now.publishable !== (args.before?.publishable ?? null)) ||
        unpublishedVerifiedWork
      )
        recordProjectDeliveryFailure(
          dbPath, args.tenantId, args.userId, args.conversationId, message, args.runId,
        );
    } catch { /* the record is a courtesy surface; the outcome still stands */ }
    // Cycle 125: a publication refusal surfaces its concrete
    // problems here (capped at the five the prompts quote), in
    // the same rendering reviewBridgeArtifact uses, and the full
    // untruncated message travels as `reason`: the outcome token
    // stays truncated for the log line, but the delivery
    // pipeline's prompt builders receive the refusal whole.
    // Before this cycle the refusal's problem list existed only
    // inside the thrown message, the outcome kept ~160 characters
    // of it, and the returned problems were always empty for
    // error outcomes (battery attempt 13 build 7).
    const refusalProblems =
      error instanceof PublicationError
        ? error.problems.slice(0, 5).map((problem) =>
            problem.reference !== undefined
              ? `${problem.file}: "${problem.reference}" - ${problem.detail}`
              : `${problem.file}: ${problem.detail}`,
          )
        : [];
    // Item 17 refinement: a refusal the rendered review could
    // not run or could not verify is not a verdict on the bytes,
    // so it hands no fingerprint forward — a post-repair
    // re-review must judge in full rather than short-circuit on
    // a transient infrastructure result.
    if (renderedUnverified && judgedDigest !== null)
      console.info(
        `[BRIDGE-REVIEW] run ${args.runId} refusal rests on a rendered review that could not run or could not verify; no fingerprint carried forward — a re-check after a repair pass will judge in full`,
      );
    return {
      outcome: `error:${message.replace(/\s+/g, " ").slice(0, 160)}`,
      problems: refusalProblems,
      reason: message,
      // Cycle 126: the refusal's class travels with the outcome,
      // so the delivery pipeline's recovery branch reads the
      // category from here — never from the truncated token.
      ...(error instanceof PublicationError && error.refusalClass !== undefined
        ? {
            refusalClass: error.refusalClass,
            refusalCategory: error.refusalCategory,
          }
        : {}),
      // Item 17: the fingerprint of the snapshot this refusal
      // judged, so the caller can hand it back as `refusedDigest`
      // when it re-checks after a repair pass. Withheld when the
      // refusal rests on an unverified rendered review (see
      // renderedUnverified above): that verdict was not
      // determined by the bytes, so there is no fingerprint a
      // re-check may legitimately short-circuit on.
      ...(judgedDigest !== null && !renderedUnverified
        ? { digest: judgedDigest }
        : {}),
      // Cycle 150: the terminal failure's class, carried
      // structurally like the refusal class above. The snapshot-
      // unavailability failure is infrastructure — it judged no
      // bytes and refused nothing — and the delivery pipeline's
      // cycle-150 terminal recovery keys on exactly this flag.
      // A PublicationError is a verdict on fetched bytes even
      // when its message happens to resemble the string, so it
      // is excluded by construction.
      ...(isSnapshotUnavailableError(error) && !(error instanceof PublicationError)
        ? { infrastructureFailure: true }
        : {}),
    };
  }
}

/**
 * Checkpoint-vs-version reconciliation on the panel's delivery
 * path (cycle 114).
 *
 * The review above runs only inside a chat run's delivery phase.
 * Work a run failed to publish can therefore strand in the guest
 * worker invisibly: the worker's replay checkpoint names a
 * verified dispatch whose changes never reached the artifact
 * store, while the store's newest version is an older, fully
 * reviewed artifact — every load path sees a consistent state and
 * nothing ever looks at the worker again (battery restart build
 * 2, 2026-12-10: the appointment section existed only in the
 * guest workspace; opening the conversation produced no delivery
 * activity at all). The Bark & Bloom recovery worked on load only
 * because its stranded state was an unreviewed artifact already
 * IN the store.
 *
 * The delivery route calls this before answering, so the panel's
 * ordinary state fetch is the reconciliation surface — no polling,
 * no timers. The cheap store-side test runs first (the newest
 * verified dispatch has no version and is newer than every
 * version's anchor): only then is the worker asked for its
 * checkpoint, inside the same review pipeline a chat run uses —
 * collect, snapshot, deterministic review, promote — with the
 * same fail-closed outcomes (a recorded delivery failure, never
 * a pass against older content).
 */

/** Default in-flight test: the durable chat-run journal. A run is
 * in flight while its record reads 'running'. An interrupted run
 * the resume driver will re-drive when the conversation loads
 * counts as in flight too: its own delivery phase owns the
 * checkpoint then, and reconciling underneath it could publish a
 * state the resumed agent is about to supersede. */
function chatRunInFlight(tenantId: string, userId: string, conversationId: string): boolean {
  try {
    const store = getChatRunStore();
    if (!store) return false;
    if (
      store
        .listForConversation(conversationId, tenantId, userId)
        .some((run) => run.status === "running")
    )
      return true;
    return store.listInterruptedResumable(tenantId, userId, conversationId).length > 0;
  } catch {
    return false;
  }
}

/** Single-flight registry, shared across module instances the
 * way the chat-run controller registry is: a panel load that
 * arrives while a reconciliation for the same conversation is
 * already running awaits that attempt instead of starting a
 * duplicate snapshot of the same checkpoint. */
const reconciliationKey = Symbol.for("orba.deliveryReconciliations");
function reconciliations(): Map<string, Promise<{ outcome: string }>> {
  const g = globalThis as unknown as Record<
    symbol,
    Map<string, Promise<{ outcome: string }>> | undefined
  >;
  if (!g[reconciliationKey]) g[reconciliationKey] = new Map();
  return g[reconciliationKey] as Map<string, Promise<{ outcome: string }>>;
}

export interface DeliveryReconciliationDeps {
  fetchSnapshot?: typeof fetchProjectSnapshot;
  fetchCheckpoint?: typeof fetchProjectCheckpoint;
  /** Test seam: the cycle-134 seal dispatch, forwarded to the
   * review. Production issues the platform `true` command
   * through the normal bridge path. */
  sealDispatch?: ProjectSealDispatch;
  /** Test seam: the in-flight test. Production reads the durable
   * chat-run journal. */
  hasRunInFlight?: (tenantId: string, userId: string, conversationId: string) => boolean;
}

/** Reconcile one conversation's delivery state against the
 * worker's checkpoint, if the store shows verified work stranded
 * without a version. Returns the outcome token for logging; never
 * throws. Outcomes: "skipped" (no worker projects / no project),
 * "current" (nothing stranded), "run-in-flight" (a chat run owns
 * the delivery phase), otherwise the review pipeline's outcome
 * ("reviewed", "already-reviewed", "incomplete", "not-a-website",
 * "error:<reason>", …). */
export async function reconcileBridgeProjectDelivery(args: {
  tenantId: string;
  userId: string;
  conversationId: string;
  deps?: DeliveryReconciliationDeps;
}): Promise<{ outcome: string }> {
  const dbPath = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  if (!dbPath) return { outcome: "skipped" };
  const key = `${args.tenantId}\0${args.userId}\0${args.conversationId}`;
  const existing = reconciliations().get(key);
  if (existing) return existing;
  const attempt = (async () => {
    try {
      return await reconcileOnce(dbPath, args);
    } catch {
      return { outcome: "unavailable" };
    } finally {
      reconciliations().delete(key);
    }
  })();
  reconciliations().set(key, attempt);
  return attempt;
}

async function reconcileOnce(
  dbPath: string,
  args: {
    tenantId: string;
    userId: string;
    conversationId: string;
    deps?: DeliveryReconciliationDeps;
  },
): Promise<{ outcome: string }> {
  const delivery = projectDelivery(dbPath, args.tenantId, args.userId, args.conversationId);
  if (!delivery) return { outcome: "skipped" };
  const stranded = projectUnpublishedVerifiedDispatch(
    dbPath,
    args.tenantId,
    args.userId,
    args.conversationId,
  );
  if (!stranded) return { outcome: "current" };
  const hasRunInFlight = args.deps?.hasRunInFlight ?? chatRunInFlight;
  if (hasRunInFlight(args.tenantId, args.userId, args.conversationId))
    return { outcome: "run-in-flight" };
  const before = bridgeProjectState(dbPath, args.tenantId, args.userId, args.conversationId);
  // The review is anchored on the stranded dispatch and compares
  // against the newest stored version. Its `before.publishable`
  // is deliberately null, not the delivery state's pointer: that
  // pointer keys on the newest dispatch row of any state — the
  // exact mechanism that cannot see checkpoint-stranded work —
  // and passing it would make the review skip the very dispatch
  // it was invoked to collect whenever the pointer does name it.
  // The truthful newestVersionId still guards the verdict: it may
  // only land on a version this reconciliation produced (or on
  // the stranded dispatch's own stored artifact).
  //
  // Cycle 134 classification: the denied shape behind a stranded
  // dispatch — the worker checkpoint settled on a later command
  // that exited non-zero, so the stranded verified work's
  // snapshot is reachable only through an unpublishable anchor —
  // is RECOVERABLE, by the review's seal, not a permanent
  // category-I stranding: this call runs the same seal-capable
  // review a chat run uses, so the recovery is the seal or the
  // review's ordinary honest outcome. If the seal path fails,
  // the review records the terminal outcome exactly as before
  // (a recorded delivery failure, the error outcome returned
  // here) — the stranded pointer stays set only while the
  // underlying state persists, and no load re-runs a review that
  // could not change it once the state is collected or recorded.
  const review = await reviewBridgeProjectAfterRun({
    tenantId: args.tenantId,
    userId: args.userId,
    conversationId: args.conversationId,
    runId: `reconcile-${randomUUID()}`,
    before: before
      ? { newestVersionId: before.newestVersionId, publishable: null }
      : null,
    preferredDispatch: stranded.dispatch,
    // The attempt is detached from any single request: a panel
    // that navigates away mid-reconciliation must not abort the
    // snapshot the next load is waiting on. Worker calls carry
    // their own signed expiry, so this cannot hang indefinitely.
    signal: new AbortController().signal,
    deps: {
      fetchSnapshot: args.deps?.fetchSnapshot,
      fetchCheckpoint: args.deps?.fetchCheckpoint,
      sealDispatch: args.deps?.sealDispatch,
    },
  });
  console.info(
    `[BRIDGE-REVIEW] reconcile conversation=${args.conversationId} stranded=${stranded.dispatch} outcome=${review.outcome}`,
  );
  return { outcome: review.outcome };
}

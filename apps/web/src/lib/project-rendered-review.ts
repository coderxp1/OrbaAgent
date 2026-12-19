/**
 * Rendered browser review (WS13 prototype): the publication
 * pipeline's static gates judge a deliverable's text — references,
 * anchors, stylesheets, form bindings, fixed-overlay composition.
 * Two battery attempts were nevertheless halted by navigation
 * composition defects that only exist when the page is actually
 * rendered (a menu overlay whose geometry collapses inside a
 * filtered ancestor, images a browser cannot decode). This module
 * closes that gap: it serves the exact deliverable closure intended
 * for publication from an in-memory loopback server, drives a real
 * headless Chromium over it at phone and desktop widths, and
 * reports what the browser measured as ProjectProblem[] — the same
 * refusal currency the static gates use, so the delivery pipeline's
 * repair loop can quote the failures back to the agent verbatim.
 *
 * Honesty contract (the platform's standing rule): a review that
 * could not run must not silently pass. When no browser can be
 * launched, the budget is exhausted, or the caller's signal aborts,
 * the result is "unavailable" with the reason named, and the review
 * path treats that as an infrastructure refusal (class I) — the
 * publication does not proceed on an unrun review, and the agent is
 * not sent on a corrective pass for a failure that is not its work.
 *
 * Isolation: the artifact is served only on 127.0.0.1 from the
 * in-memory file map (no filesystem writes, no workspace access);
 * the browser context blocks service workers and every request
 * that is not to the loopback origin is aborted at the routing
 * layer, so a reviewed page can reach nothing outside its own
 * files — no production credentials exist in this process's page
 * context, and no external network is consulted. External resource
 * references (a font stylesheet, say) are therefore not judged:
 * only same-origin loads, which are the artifact's own files, can
 * fail the review.
 */
import { type Server, createServer } from "node:http";
import {
  type ProjectProblem,
  selectDeliverableFiles,
  selectSiteEntry,
} from "./project-reference-validation";

export const RENDERED_REVIEW_VIEWPORTS = [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1440, height: 900 },
] as const;

export type RenderedReviewViewportName = (typeof RENDERED_REVIEW_VIEWPORTS)[number]["name"];

/** Hard default budget for one rendered review, both viewports and
 * every interaction included. The review callers work inside a
 * ~120s signal; the settle wait before them may already have spent
 * 75s of it, so the rendered budget must leave room for the fetch
 * and publication that surround it. A review that cannot finish
 * inside its budget is "unavailable", never a partial pass. */
export const RENDERED_REVIEW_DEFAULT_BUDGET_MS = 60_000;

/** Time reserved at the end of a review call for the work that
 * follows the rendered review (snapshot fetch bookkeeping and
 * the publication commit). The rendered budget is what the
 * caller's clock leaves after this reserve. */
export const RENDERED_REVIEW_RESERVE_MS = 10_000;

/** The smallest rendered budget worth starting: below it the
 * review refuses fast, naming the budget, instead of starting
 * a render that cannot finish (WS13 budget ruling). */
export const RENDERED_REVIEW_MIN_BUDGET_MS = 20_000;

/**
 * One authoritative end-to-end deadline per review call: the
 * rendered budget is what remains of the caller's clock after
 * the time already spent (the cycle-132 settle wait above all)
 * and the reserve, capped at the rendered default. Returns a
 * null budgetMs when the remainder falls below the floor — the
 * caller then fails fast with the reason named. Pure, so the
 * floor and reserve math is pinned by tests.
 */
export function computeRenderedReviewBudget(input: {
  callerBudgetMs: number;
  elapsedMs: number;
  capMs?: number;
}): { budgetMs: number | null; availableMs: number } {
  const availableMs = input.callerBudgetMs - input.elapsedMs - RENDERED_REVIEW_RESERVE_MS;
  if (availableMs < RENDERED_REVIEW_MIN_BUDGET_MS) return { budgetMs: null, availableMs };
  return {
    budgetMs: Math.min(input.capMs ?? RENDERED_REVIEW_DEFAULT_BUDGET_MS, availableMs),
    availableMs,
  };
}

export interface RenderedImageEvidence {
  /** The URL the browser actually selected (srcset-aware). */
  src: string;
  loaded: boolean;
}

export interface RenderedFailedRequestEvidence {
  url: string;
  status: number | "failed";
  /** The driver's resource classification for the request
   * ("document", "stylesheet", "script", "image", "font",
   * "media", "fetch", "xhr", "other", …), when the driver knows
   * it. Absent in older scripted evidence: the judgment treats
   * an unclassified failure as required and refuses it — the
   * unknown never silently passes (F2 ruling). */
  resourceType?: string;
  /** Image requests only: the failed URL is the source the
   * browser actually selected for a presented <img> (its
   * currentSrc). A failed image URL that is no element's
   * selected source, on a page whose images all rendered, is a
   * request the page tolerated — an onerror or srcset fallback
   * recovered — and is recorded as an observation, not a
   * refusal (F2 ruling). */
  selectedByImage?: boolean;
}

export interface RenderedAnchorEvidence {
  /** The anchor's target element exists in the document. */
  targetFound: boolean;
  /** The share of the target that ended up meaningfully
   * visible after scrolling settled: the target's intersection
   * with the viewport, clipped by any sticky/fixed header band,
   * over the smaller of the target's height and the usable
   * viewport height. 1 means the target is as visible as the
   * page's geometry allows — an end-of-document section that
   * can never reach the top of the viewport scores 1 when it
   * sits fully in view (F3 ruling). */
  visibleFraction: number | null;
  /** A sticky/fixed element covers the target's visible centre
   * after scrolling settles. */
  obscured: boolean;
  /** How long scrolling took to settle, when measured. Smooth
   * scrolling, instant scrolling under reduced-motion, and
   * scroll-margin are all absorbed by measuring the settled
   * end state rather than the path. */
  settleMs: number | null;
}

export interface RenderedAnchorOutcome {
  verified: boolean;
  target: RenderedAnchorEvidence;
}

export interface RenderedNavItemEvidence {
  href: string;
  visible: boolean;
  /** The item's centre point hit-tests to the item itself (or its
   * own descendants) — the rendered meaning of "clickable". */
  clickable: boolean;
}

export interface RenderedNavEvidence {
  /** A menu/hamburger control is present and visible at this width. */
  menuButtonFound: boolean;
  /** The review activated the menu control and this evidence
   * was measured on the navigation it opened (the
   * open-and-measure interaction), as opposed to evidence
   * measured exactly as the page loaded. Recorded so the
   * judgment's wording describes the interaction that was
   * actually performed — it must never claim an activation
   * that did not happen. Absent (or false) when the navigation
   * was judged as loaded. */
  menuActivated?: boolean;
  /** The navigation the customer would use at this width:
   * measured after the open-and-measure interaction when one
   * was performed (see menuActivated), otherwise exactly as
   * the page loaded. */
  navVisible: boolean;
  /** The nav container's rendered height in CSS pixels, when a nav
   * container could be identified. A menu overlay collapsed into
   * its header reports a near-zero height here. */
  navHeightPx: number | null;
  items: RenderedNavItemEvidence[];
  /** The in-page anchor the reviewer activated, when one was. */
  clickedHref: string | null;
  /** After activation, the anchor's target became meaningfully
   * visible once scrolling settled (F3 ruling: the target need
   * not reach the viewport's upper half — a substantial,
   * unobscured portion in view is the rendered meaning of "the
   * click scrolled"). Detail in `anchorTarget`. */
  scrollVerified: boolean | null;
  /** Detail of the anchor verification (F3), when one ran. */
  anchorTarget?: RenderedAnchorEvidence | null;
  /** F4 ruling: a visible, clickable-looking navigation control
   * is present at this width, but it is not an element the
   * review can identify or exercise (not a button, a
   * [role="button"], or a link). The navigation then cannot be
   * verified — a distinct outcome from a functional failure. */
  menuControlUnidentified?: boolean;
  /** First-visit modal gate outcome at this width (Attempt 18
   * build 5, blocker 2; ChatGPT reply #12, option (a)): a
   * visitor-entry dialog — an age check, a welcome screen —
   * covered the page when it loaded. "dismissed": the review
   * dismissed it as a first-time visitor would, through its one
   * unambiguous, safe affirmative entry control, and judged the
   * page behind it. "blocked": a dialog was present but no
   * control could be identified as a safe affirmative, so the
   * review could not proceed past it — a verification limit,
   * never a content verdict and never a silent pass. Absent
   * when no dialog was present: the review then behaves exactly
   * as it always has. */
  visitorEntryDialog?: "dismissed" | "blocked";
  /** Accessibility observations about the navigation controls
   * (a clickable element with no accessible role, say).
   * Recorded in the review output, separate from functional
   * defects; never refusal grounds on their own. */
  accessibilityObservations?: string[];
}

export interface RenderedViewportEvidence {
  viewport: RenderedReviewViewportName;
  width: number;
  images: RenderedImageEvidence[];
  /** Images whose source is not the artifact itself (remote or
   * data: URLs): counted, never judged — the review is isolated
   * from external networks by design. */
  externalImagesSkipped: number;
  horizontalOverflowPx: number;
  pageErrors: string[];
  consoleErrors: string[];
  failedLocalRequests: RenderedFailedRequestEvidence[];
  nav: RenderedNavEvidence;
}

export type RenderedReviewResult =
  | {
      status: "passed";
      problems: [];
      evidence: RenderedViewportEvidence[];
      /** Non-refusing observations the review recorded (F2
       * tolerated request failures, F4 accessibility notes). */
      observations?: string[];
    }
  | {
      status: "failed";
      problems: ProjectProblem[];
      evidence: RenderedViewportEvidence[];
      observations?: string[];
    }
  | {
      /** The review ran but could not verify part of the page
       * (F4: a navigation control is visibly present but cannot
       * be identified or exercised). Distinct from "failed"
       * (a functional defect) and from "unavailable" (the
       * review could not run at all); the review path refuses
       * publication as verification-incomplete, never passes
       * silently. */
      status: "incomplete";
      problems: ProjectProblem[];
      evidence: RenderedViewportEvidence[];
      reason: string;
      observations?: string[];
    }
  | {
      status: "unavailable";
      problems: [];
      evidence: RenderedViewportEvidence[];
      reason: string;
      observations?: string[];
    };

/**
 * The browser seam. Production drives Playwright's Chromium (the
 * web app already depends on playwright; the agent runtime launches
 * it the same way). Tests substitute a scripted driver so the
 * harness — serving, budgeting, judgment, fail-closed mapping — is
 * proven without a browser binary, and the judgment layer is proven
 * against evidence shaped like the real incidents.
 */
export interface RenderedBrowserPage {
  /** Load the entry page and wait for the network to settle,
   * bounded by timeoutMs. Throws on a load failure. */
  load(url: string, timeoutMs: number): Promise<void>;
  /** Measure the loaded page at the current viewport. */
  measure(): Promise<Omit<RenderedViewportEvidence, "viewport" | "width" | "nav">>;
  /** Measure the navigation exactly as loaded, with no
   * interaction: the navigation a visitor sees before touching
   * any control, and its items' clickability. */
  measureNav(): Promise<RenderedNavEvidence>;
  /** Activate the menu control, then measure the navigation. */
  openMenuAndMeasureNav(timeoutMs: number): Promise<RenderedNavEvidence>;
  /** Activate an in-page anchor item and verify, once scrolling
   * settles, that its target is meaningfully visible (F3). */
  clickAnchorAndVerify(href: string, timeoutMs: number): Promise<RenderedAnchorOutcome>;
  /** Behave as a first-time visitor toward a modal visitor-entry
   * dialog (an age check, a welcome screen) that covers the
   * page: dismiss it through its affirmative entry control, but
   * only when exactly one control is identifiable as an
   * unambiguous, safe affirmative. The hard boundary (reply
   * #12): never activate a control that could authorize a
   * payment, submit personal information or a form, grant a
   * permission, or perform an external action; never fill a
   * field; never activate more than one control; when the safe
   * affirmative is ambiguous, activate none. Optional: a driver
   * that does not implement it leaves the page exactly as
   * loaded — the pre-gate behaviour. */
  dismissVisitorEntryDialog?(timeoutMs: number): Promise<RenderedEntryDialogOutcome>;
  close(): Promise<void>;
}

export interface RenderedEntryDialogOutcome {
  /** A visitor-entry dialog covered the page when it loaded. */
  present: boolean;
  /** The dialog was dismissed through its affirmative entry
   * control (one activation, of one control). */
  dismissed: boolean;
}

export interface RenderedBrowserSession {
  newPage(viewport: { width: number; height: number }): Promise<RenderedBrowserPage>;
  close(): Promise<void>;
}

export interface RenderedBrowserDriver {
  launch(): Promise<RenderedBrowserSession>;
}

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".txt": "text/plain; charset=utf-8",
};

/** Serve the deliverable file map on a loopback port. The map is
 * the whole universe: any path outside it is a 404, which the
 * review then observes exactly as a customer's browser would
 * observe a missing file in the published preview. */
export function serveProjectFiles(
  files: ReadonlyMap<string, Uint8Array>,
  entry: string,
): Promise<{ origin: string; entryUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    let path: string;
    try {
      path = decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname);
    } catch {
      response.writeHead(400).end();
      return;
    }
    const name = path === "/" ? entry : path.replace(/^\/+/, "");
    const data = files.get(name);
    if (!data) {
      response.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    const dot = name.lastIndexOf(".");
    const type =
      contentTypes[dot >= 0 ? name.slice(dot).toLowerCase() : ""] ?? "application/octet-stream";
    response.writeHead(200, { "content-type": type, "content-length": data.length }).end(data);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("rendered review server did not bind a port"));
        return;
      }
      const origin = `http://127.0.0.1:${address.port}`;
      resolve({
        origin,
        entryUrl: `${origin}/${entry.split("/").map(encodeURIComponent).join("/")}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function truncate(value: string, max = 200): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** A gate problem plus its kind: "functional" defects are the
 * site's own failures; "verification-incomplete" marks the F4
 * outcome — the review could not verify the page — which the
 * review path refuses on its own terms, never as a content
 * defect and never as a silent pass. */
export interface RenderedProblem extends ProjectProblem {
  kind: "functional" | "verification-incomplete";
}

export interface RenderedViewportJudgment {
  problems: RenderedProblem[];
  /** Non-refusing observations (F2 tolerated failures, F4
   * accessibility notes): recorded in the review output so a
   * human can see what the review saw and let pass, and why. */
  observations: string[];
}

/**
 * F2 ruling: a failed same-origin request refuses only when the
 * resource is one the page's rendering actually depends on.
 * Required: the document itself; stylesheets and scripts the
 * page declares (their failure is a broken page until proven
 * otherwise); an image failure where the failed URL is the
 * source the browser selected for a presented image, or where
 * not every image rendered (unexplained). Tolerated: an image
 * failure the page recovered from (every image rendered — an
 * onerror or srcset fallback supplied another source), and
 * request classes with designed fallbacks (fonts, media,
 * fetch/xhr probes), whose real breakage still surfaces as
 * broken images or page errors. Unclassified failures are
 * required: the unknown refuses, it never passes silently.
 */
export function classifyFailedLocalRequest(
  failed: RenderedFailedRequestEvidence,
  evidence: RenderedViewportEvidence,
): { required: boolean; reason: string } {
  const type = failed.resourceType?.toLowerCase();
  if (!type)
    return {
      required: true,
      reason: "the review could not classify the failed request, so it is treated as required",
    };
  switch (type) {
    case "document":
      return { required: true, reason: "the page's own document failed to load" };
    case "stylesheet":
      return { required: true, reason: "a stylesheet the page declares failed to load" };
    case "script":
      return { required: true, reason: "a script the page declares failed to load" };
    case "image": {
      if (failed.selectedByImage)
        return {
          required: true,
          reason: "the image source the browser selected failed to load",
        };
      if (evidence.images.every((image) => image.loaded))
        return {
          required: false,
          reason:
            "every image on the page rendered, so the page recovered through another source (an onerror or srcset fallback)",
        };
      return {
        required: true,
        reason:
          "an image request failed and not every image on the page rendered, so the failure is unexplained",
      };
    }
    default:
      return {
        required: false,
        reason: `a ${type} request is one the page's rendering does not directly depend on, and no rendered defect followed from it`,
      };
  }
}

/**
 * Judgment: measured evidence in, gate problems and observations
 * out. Pure — every rule that can refuse a publication lives
 * here, so the incident shapes are pinned by tests that need
 * no browser.
 */
export function judgeViewportReview(
  evidence: RenderedViewportEvidence,
  entry: string,
): RenderedViewportJudgment {
  const problems: RenderedProblem[] = [];
  const observations: string[] = [];
  const functional = (problem: ProjectProblem) => problems.push({ ...problem, kind: "functional" });
  const at = `${evidence.viewport} width (${evidence.width}px)`;
  for (const image of evidence.images) {
    if (!image.loaded)
      functional({
        file: entry,
        reference: image.src,
        detail: `Rendered review: this image does not load in a real browser at ${at} — the browser selected "${truncate(image.src)}" and it rendered nothing (broken or undecodable image). Fix or replace the image reference.`,
      });
  }
  if (evidence.viewport === "phone" && evidence.horizontalOverflowPx > 1)
    functional({
      file: entry,
      detail: `Rendered review: the page overflows horizontally by ${Math.round(evidence.horizontalOverflowPx)}px at ${at} — content is clipped or forces sideways scrolling on a phone. Fix the layout so the page fits the viewport width.`,
    });
  for (const error of evidence.pageErrors.slice(0, 4))
    functional({
      file: entry,
      detail: `Rendered review: an uncaught JavaScript error fires at ${at}: ${truncate(error)}. Fix the script so the page loads without errors.`,
    });
  for (const error of evidence.consoleErrors.slice(0, 4))
    functional({
      file: entry,
      detail: `Rendered review: a console error fires at ${at}: ${truncate(error)}. Fix the cause so the page loads without console errors.`,
    });
  // F2: per-resource judgment, with the reason recorded either
  // way. Required failures refuse; tolerated failures are
  // observations — visible in the review output, never silent.
  let requiredCount = 0;
  let toleratedCount = 0;
  for (const failed of evidence.failedLocalRequests) {
    const verdict = classifyFailedLocalRequest(failed, evidence);
    const what = `the page requests "${truncate(failed.url)}" from the site itself and it ${failed.status === "failed" ? "fails to load" : `answers ${failed.status}`} at ${at}`;
    if (verdict.required) {
      if (requiredCount < 6) {
        requiredCount += 1;
        functional({
          file: entry,
          reference: failed.url,
          detail: `Rendered review: ${what}. This resource is required: ${verdict.reason}. Every required file the site references must be part of the site and load.`,
        });
      }
    } else if (toleratedCount < 6) {
      toleratedCount += 1;
      observations.push(
        `Rendered review observation: ${what}. Not held against the site: ${verdict.reason}.`,
      );
    }
  }
  const nav = evidence.nav;
  // F4: accessibility observations ride along in the output,
  // separate from functional defects, whatever the verdict.
  for (const note of nav.accessibilityObservations ?? []) observations.push(note);
  // A dismissed entry gate is an observation: the review behaved
  // as a first-time visitor, and everything it judged is the
  // page behind the gate.
  if (nav.visitorEntryDialog === "dismissed")
    observations.push(
      `Rendered review observation: a visitor-entry dialog (an age check, a welcome screen, or a similar first-visit gate) covered the page when it loaded at ${at}; the review dismissed it the way a first-time visitor would — by activating its affirmative entry control — and judged the page behind it. Recorded as an observation, separate from functional defects.`,
    );
  const unusableItems = nav.items.filter((item) => !(item.visible && item.clickable));
  const menuName = evidence.viewport === "phone" ? "the mobile menu" : "the menu";
  if (nav.visitorEntryDialog === "blocked") {
    // The gate is a verification limit, not a site finding: the
    // review reached nothing behind it, so it reports nothing
    // about the navigation either way — and the publication
    // still does not proceed (reply #12: option (b) is the
    // fallback when safe dismissal is impossible).
    problems.push({
      file: entry,
      kind: "verification-incomplete",
      detail: `Rendered review: the page at ${at} could not be verified — a visitor-entry dialog (an age check, a welcome screen, or a similar first-visit gate) covers the whole page and blocks every interaction, and the review could not safely dismiss it: the dialog offered no control the review could identify as one unambiguous, safe affirmative entry action. The review never pays, submits personal information or form fields, grants permissions, or activates a control it cannot identify, so it cannot proceed past this gate. This is a verification limit, not a finding that the site behind the gate is broken. Give the gate one clear affirmative entry control (a button labelled, for example, "Enter" or "Yes, I am of age") that dismisses it without payment, sign-up, or form input, so the page behind it can be verified.`,
    });
  } else if (!nav.navVisible || nav.items.length === 0) {
    if (nav.menuControlUnidentified)
      // F4: a control is visibly there but the review cannot
      // identify or exercise it. That is not evidence the
      // navigation is broken — and it is not a pass either.
      problems.push({
        file: entry,
        kind: "verification-incomplete",
        detail: `Rendered review: the navigation at ${at} could not be verified — a navigation control is visibly present, but it is not an element the review can identify or activate (it is not a button, a [role="button"], or a link), so the review cannot open the navigation to check it. This is a verification limit, not a finding that the navigation is broken. Build the menu control as a button (or give it role="button" and an accessible label) so the navigation can be verified.`,
      });
    else
      // The wording names the interaction that actually
      // produced this evidence (cycle 149): an activation is
      // claimed only when one was performed and recorded. A
      // control that was merely present, with the navigation
      // measured as loaded, is reported as exactly that.
      functional({
        file: entry,
        detail: nav.menuActivated
          ? `Rendered review: ${menuName} at ${at} does not open a usable navigation — after activating the menu control, the navigation never becomes visible. The menu must open over the page with its items visible and tappable.`
          : nav.menuButtonFound
            ? `Rendered review: ${menuName} at ${at} does not provide a usable navigation — the navigation is not visible as the page loads at this width. The menu must open over the page with its items visible and tappable, or the navigation must be visible without opening a menu.`
            : `Rendered review: no usable navigation at ${at} — no menu control and no visible, clickable navigation links. The page must offer working navigation at this width.`,
      });
  } else if (unusableItems.length) {
    // Every item the navigation presents must be usable. The
    // incident shape is partial: the menu "opens", its first item
    // even works, and the rest are clipped inside the header that
    // contains the overlay — a customer can see the menu and
    // still cannot use most of it.
    const names = unusableItems
      .slice(0, 6)
      .map((item) => item.href)
      .join(", ");
    functional({
      file: entry,
      detail: nav.menuActivated
        ? `Rendered review: ${menuName} at ${at} opens, but ${unusableItems.length} of ${nav.items.length} menu items are clipped or covered and cannot be tapped (${names}). Every item in the opened menu must be visible and tappable.`
        : `Rendered review: ${unusableItems.length} of ${nav.items.length} navigation items at ${at} are clipped or covered and cannot be clicked (${names}). Every navigation item must be visible and clickable.`,
    });
  } else if (nav.clickedHref !== null && nav.scrollVerified === false) {
    // F3: the failure is named by what the settled end state
    // showed, when the driver measured it; scripted evidence
    // without the detail keeps the original wording.
    const target = nav.anchorTarget;
    const why = !target
      ? "does not scroll the page to its section"
      : !target.targetFound
        ? "points at a section that does not exist in the page"
        : target.obscured
          ? "scrolls, but a fixed or sticky element still covers its section once scrolling settles"
          : "scrolls, but its section never becomes meaningfully visible once scrolling settles";
    functional({
      file: entry,
      reference: nav.clickedHref,
      detail: `Rendered review: activating the navigation item "${nav.clickedHref}" at ${at} ${why}. Navigation links must bring the section they name meaningfully into view.`,
    });
  }
  return { problems, observations };
}

/** Problems only, for callers that do not carry observations. */
export function judgeViewportEvidence(
  evidence: RenderedViewportEvidence,
  entry: string,
): ProjectProblem[] {
  return judgeViewportReview(evidence, entry).problems;
}

interface Deadline {
  remaining: () => number;
  expired: () => boolean;
}

function makeDeadline(budgetMs: number): Deadline {
  const end = Date.now() + budgetMs;
  return {
    remaining: () => Math.max(0, end - Date.now()),
    expired: () => Date.now() >= end,
  };
}

async function collectViewportEvidence(
  session: RenderedBrowserSession,
  entryUrl: string,
  viewport: (typeof RENDERED_REVIEW_VIEWPORTS)[number],
  deadline: Deadline,
): Promise<RenderedViewportEvidence> {
  const page = await session.newPage({ width: viewport.width, height: viewport.height });
  try {
    await page.load(entryUrl, Math.min(20_000, deadline.remaining()));
    // First-visit modal gate (Attempt 18 build 5, blocker 2;
    // reply #12, option (a)): an age check or welcome dialog
    // covering the page is dealt with before any measurement,
    // the way a first-time visitor deals with it — the gate
    // otherwise defeats every interaction check behind it (its
    // overlay intercepts the menu click and falsifies the
    // desktop hit-tests), and the review would report "could
    // not run" for a sound site. A gate that cannot be safely
    // dismissed ends this viewport's evidence here: nothing
    // behind it was verified, and the judgment names the gate
    // as verification-incomplete rather than manufacturing
    // findings about a page the review never reached.
    let entryDialog: RenderedNavEvidence["visitorEntryDialog"];
    if (page.dismissVisitorEntryDialog) {
      const outcome = await page.dismissVisitorEntryDialog(
        Math.min(6_000, deadline.remaining()),
      );
      if (outcome.present) entryDialog = outcome.dismissed ? "dismissed" : "blocked";
    }
    if (entryDialog === "blocked")
      return {
        viewport: viewport.name,
        width: viewport.width,
        images: [],
        externalImagesSkipped: 0,
        horizontalOverflowPx: 0,
        pageErrors: [],
        consoleErrors: [],
        failedLocalRequests: [],
        nav: {
          menuButtonFound: false,
          navVisible: false,
          navHeightPx: null,
          items: [],
          clickedHref: null,
          scrollVerified: null,
          visitorEntryDialog: "blocked",
        },
      };
    const measured = await page.measure();
    let nav: RenderedNavEvidence;
    // The interaction the customer performs: a menu control,
    // when one exists, is opened and the opened navigation
    // judged — at phone width always (the navigation there
    // lives behind the control), and at any width when the
    // navigation as loaded is not usable, so a desktop menu
    // whose only navigation sits behind its control is judged
    // by what the control opens, not by the closed panel. When
    // the navigation as loaded is already usable at desktop
    // width, it is judged exactly as it stands and the control
    // is left alone.
    const probe = await page.measureNav();
    const asLoadedUnusable = !probe.navVisible || probe.items.length === 0;
    if (probe.menuButtonFound && (viewport.name === "phone" || asLoadedUnusable)) {
      nav = await page.openMenuAndMeasureNav(Math.min(6_000, deadline.remaining()));
    } else {
      nav = probe;
    }
    const anchor = nav.items.find(
      (item) => item.visible && item.clickable && item.href.startsWith("#") && item.href.length > 1,
    );
    if (anchor && nav.navVisible) {
      const outcome = await page.clickAnchorAndVerify(
        anchor.href,
        Math.min(6_000, deadline.remaining()),
      );
      nav = {
        ...nav,
        clickedHref: anchor.href,
        scrollVerified: outcome.verified,
        anchorTarget: outcome.target,
      };
    }
    if (entryDialog === "dismissed") nav = { ...nav, visitorEntryDialog: "dismissed" };
    return { viewport: viewport.name, width: viewport.width, ...measured, nav };
  } finally {
    await page.close().catch(() => undefined);
  }
}

/**
 * Run the rendered review over a snapshot's deliverable closure.
 * Never throws: every failure mode is a result — "failed" with the
 * gate's problems, or "unavailable" with the reason it could not
 * run (the caller fails closed on it).
 */
export async function runRenderedReview(
  files: ReadonlyMap<string, Uint8Array>,
  options: {
    driver?: RenderedBrowserDriver;
    budgetMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<RenderedReviewResult> {
  const budgetMs = options.budgetMs ?? RENDERED_REVIEW_DEFAULT_BUDGET_MS;
  const deadline = makeDeadline(budgetMs);
  const entry = selectSiteEntry([...files.keys()]);
  const deliverable = entry ? selectDeliverableFiles(files) : undefined;
  if (!entry || !deliverable)
    return {
      status: "failed",
      problems: [
        {
          file: "",
          detail:
            "Rendered review: the snapshot has no entry page (index.html), so there is no deliverable to render.",
        },
      ],
      evidence: [],
    };
  const driver = options.driver ?? createPlaywrightDriver();
  let session: RenderedBrowserSession | null = null;
  let server: Awaited<ReturnType<typeof serveProjectFiles>> | null = null;
  const evidence: RenderedViewportEvidence[] = [];
  try {
    if (options.signal?.aborted)
      return {
        status: "unavailable",
        problems: [],
        evidence,
        reason: "the review was aborted before it could run",
      };
    server = await serveProjectFiles(deliverable, entry);
    try {
      session = await driver.launch();
    } catch (error) {
      return {
        status: "unavailable",
        problems: [],
        evidence,
        reason: `no browser could be launched (${truncate(error instanceof Error ? error.message : String(error), 160)})`,
      };
    }
    for (const viewport of RENDERED_REVIEW_VIEWPORTS) {
      if (options.signal?.aborted)
        return {
          status: "unavailable",
          problems: [],
          evidence,
          reason: "the review was aborted before it completed",
        };
      if (deadline.expired())
        return {
          status: "unavailable",
          problems: [],
          evidence,
          reason: `the rendered review budget of ${budgetMs}ms was exhausted before the ${viewport.name} viewport could be checked`,
        };
      // Every driver operation receives a timeout derived from
      // the remaining budget, and the collection is additionally
      // raced against the deadline (plus a small grace for the
      // browser to honour its own timeouts): a rendered check
      // must never hang a run, whatever the driver does.
      let raceTimer: ReturnType<typeof setTimeout> | undefined;
      const collected = await Promise.race([
        collectViewportEvidence(session, server.entryUrl, viewport, deadline),
        new Promise<null>((resolve) => {
          raceTimer = setTimeout(() => resolve(null), deadline.remaining() + 5_000);
        }),
      ]).finally(() => clearTimeout(raceTimer));
      if (collected === null)
        return {
          status: "unavailable",
          problems: [],
          evidence,
          reason: `the rendered review budget of ${budgetMs}ms was exhausted during the ${viewport.name} viewport check`,
        };
      evidence.push(collected);
    }
    const judgments = evidence.map((item) => judgeViewportReview(item, entry));
    const allProblems = judgments.flatMap((judgment) => judgment.problems);
    const observations = judgments.flatMap((judgment) => judgment.observations);
    const functionalProblems = allProblems.filter((problem) => problem.kind === "functional");
    const incompleteProblems = allProblems.filter(
      (problem) => problem.kind === "verification-incomplete",
    );
    if (functionalProblems.length)
      return {
        status: "failed",
        problems: functionalProblems,
        evidence,
        observations: [
          ...observations,
          ...incompleteProblems.map((problem) => problem.detail),
        ],
      };
    if (incompleteProblems.length)
      return {
        status: "incomplete",
        problems: incompleteProblems,
        evidence,
        reason: incompleteProblems[0]!.detail,
        observations,
      };
    return { status: "passed", problems: [], evidence, observations };
  } catch (error) {
    if (deadline.expired())
      return {
        status: "unavailable",
        problems: [],
        evidence,
        reason: `the rendered review budget of ${budgetMs}ms was exhausted (${truncate(error instanceof Error ? error.message : String(error), 120)})`,
      };
    return {
      status: "unavailable",
      problems: [],
      evidence,
      reason: `the rendered review could not complete (${truncate(error instanceof Error ? error.message : String(error), 160)})`,
    };
  } finally {
    await session?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
  }
}

/**
 * The production driver: Playwright's Chromium, launched the way
 * the agent runtime launches it (headless, no sandbox inside the
 * platform's containers), with an optional executable override for
 * environments that provide their own Chromium build. The import
 * is dynamic so the module — and every test that imports the
 * judgment layer — loads without a browser present.
 */
export function createPlaywrightDriver(
  options: { executablePath?: string } = {},
): RenderedBrowserDriver {
  return {
    async launch(): Promise<RenderedBrowserSession> {
      const { chromium } = await import("playwright");
      const executablePath =
        options.executablePath ?? process.env.ORBA_RENDERED_REVIEW_CHROMIUM_PATH ?? undefined;
      const browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
      });
      return {
        async newPage(viewport) {
          const context = await browser.newContext({
            viewport,
            serviceWorkers: "block",
          });
          const page = await context.newPage();
          return new PlaywrightRenderedPage(page, context);
        },
        async close() {
          await browser.close();
        },
      };
    },
  };
}

/** The Playwright page adapter. All DOM knowledge lives here, in
 * evaluate payloads that measure — never mutate, beyond tagging
 * the element the reviewer is about to activate so Playwright's
 * own actionability checks (visible, stable, receives events) do
 * the clicking exactly as a customer's tap would be judged. */
class PlaywrightRenderedPage implements RenderedBrowserPage {
  private readonly pageErrors: string[] = [];
  private readonly consoleErrors: Array<{ text: string; url: string }> = [];
  private readonly failedLocalRequests: RenderedFailedRequestEvidence[] = [];
  private origin = "";

  constructor(
    private readonly page: import("playwright").Page,
    private readonly context: import("playwright").BrowserContext,
  ) {
    page.on("pageerror", (error) => {
      if (this.pageErrors.length < 8) this.pageErrors.push(String(error?.message ?? error));
    });
    page.on("console", (message) => {
      if (message.type() !== "error" || this.consoleErrors.length >= 8) return;
      // A resource error whose source is outside the artifact was
      // caused by this review's own isolation (the request was
      // aborted before it left the browser); it is not the site's
      // error and is never counted against it.
      const source = message.location()?.url ?? "";
      if (source && !source.startsWith(this.origin) && !source.startsWith("data:")) return;
      this.consoleErrors.push({ text: message.text(), url: source });
    });
    page.on("response", (response) => {
      const url = response.url();
      if (
        url.startsWith(this.origin) &&
        response.status() >= 400 &&
        this.failedLocalRequests.length < 12
      )
        this.failedLocalRequests.push({
          url: url.slice(this.origin.length) || "/",
          status: response.status(),
          // F2: the judgment is per-resource, so the driver
          // records what kind of request failed.
          resourceType: response.request().resourceType(),
        });
    });
    page.on("requestfailed", (request) => {
      const url = request.url();
      if (url.startsWith(this.origin) && this.failedLocalRequests.length < 12)
        this.failedLocalRequests.push({
          url: url.slice(this.origin.length) || "/",
          status: "failed",
          resourceType: request.resourceType(),
        });
    });
  }

  async load(url: string, timeoutMs: number): Promise<void> {
    this.origin = new URL(url).origin;
    // Isolation: the artifact may load only its own files. Every
    // other request is aborted before it leaves the browser.
    await this.page.route("**/*", (route) => {
      const target = route.request().url();
      if (target.startsWith(this.origin) || target.startsWith("data:") || target === "about:blank")
        void route.continue();
      else void route.abort();
    });
    await this.page.goto(url, { waitUntil: "load", timeout: timeoutMs });
    await this.page
      .waitForLoadState("networkidle", { timeout: Math.min(5_000, timeoutMs) })
      .catch(() => undefined);
  }

  async measure(): Promise<Omit<RenderedViewportEvidence, "viewport" | "width" | "nav">> {
    // Lazy-loaded images load as the customer scrolls; scroll
    // through the page once so the image verdict covers the whole
    // page, not just the first viewport, then return to the top.
    // The scrolls are instant: these sites animate scrolling
    // (scroll-behavior: smooth), and an animated scroll-through
    // restarts its animation at every step and never dwells
    // anywhere long enough for lazy loads to fire — measured on
    // the real battery artifacts, whose lazy images all stayed
    // unloaded under an animated pass.
    await this.page
      .evaluate(async () => {
        const step = Math.max(200, innerHeight);
        for (
          let y = 0, guard = 0;
          guard < 60 && y <= document.documentElement.scrollHeight;
          y += step, guard += 1
        ) {
          scrollTo({ top: y, behavior: "instant" as ScrollBehavior });
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
      })
      .catch(() => undefined);
    // Then wait until every image has finished (loaded or
    // errored — `complete` is true either way; naturalWidth is
    // what separates them in the measurement below).
    await this.page
      .waitForFunction(
        () => Array.from(document.images).every((image) => image.complete),
        undefined,
        { timeout: 10_000 },
      )
      .catch(() => undefined);
    await this.page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined);
    const measured = await this.page.evaluate(() => {
      const images: Array<{ src: string; loaded: boolean; external: boolean }> = [];
      let externalImagesSkipped = 0;
      for (const img of Array.from(document.querySelectorAll("img"))) {
        const src = (img as HTMLImageElement).currentSrc || (img as HTMLImageElement).src;
        if (!src) continue;
        let external = false;
        try {
          external = new URL(src).origin !== location.origin;
        } catch {
          external = true;
        }
        if (external) {
          externalImagesSkipped += 1;
          continue;
        }
        images.push({
          src: src.slice(location.origin.length) || "/",
          loaded: (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0,
          external,
        });
      }
      const root = document.documentElement;
      const horizontalOverflowPx = Math.max(
        root.scrollWidth - root.clientWidth,
        document.body ? document.body.scrollWidth - root.clientWidth : 0,
      );
      return { images, externalImagesSkipped, horizontalOverflowPx };
    });
    return {
      images: measured.images.map(({ src, loaded }) => ({ src, loaded })),
      externalImagesSkipped: measured.externalImagesSkipped,
      horizontalOverflowPx: measured.horizontalOverflowPx,
      pageErrors: [...this.pageErrors],
      // A "Failed to load resource" console line whose URL is a
      // recorded failed local request is the echo of that
      // request, not a second error: the F2 per-resource
      // judgment owns the failure (required → refusal,
      // tolerated → observation). Counting the echo as a
      // console error would re-impose the blanket refusal the
      // F2 ruling removed. Console errors from the page's own
      // code are untouched.
      consoleErrors: this.consoleErrors
        .filter(
          (error) =>
            !(
              error.text.startsWith("Failed to load resource") &&
              error.url.startsWith(this.origin) &&
              this.failedLocalRequests.some(
                (failed) => failed.url === (error.url.slice(this.origin.length) || "/"),
              )
            ),
        )
        .map((error) => error.text),
      // F2: mark image failures whose URL the browser actually
      // selected for a presented <img>; an unselected image
      // failure on a page whose images all rendered is one the
      // page tolerated (a fallback recovered).
      failedLocalRequests: this.failedLocalRequests.map((failed) =>
        failed.resourceType === "image"
          ? {
              ...failed,
              selectedByImage: measured.images.some((image) => image.src === failed.url),
            }
          : failed,
      ),
    };
  }

  /** Locate the navigation the customer would use: the menu
   * control's target when one is declared, else the page's
   * <nav> elements, else the header's link list — among those
   * candidates, the first one actually visible at this width.
   * Tags the container and (when present) the control for the
   * interaction methods. */
  private async tagNav(menuButtonOnly: boolean): Promise<RenderedNavEvidence> {
    return this.page.evaluate((onlyButton) => {
      // Every tagging pass starts from a clean slate. Container
      // selection is visibility-dependent (cycle 149): the
      // as-loaded probe and the post-activation measurement can
      // legitimately judge DIFFERENT containers — the probe the
      // first visible candidate, the measurement the panel the
      // control opened. The anchor step scopes its search to the
      // first element carrying the nav marker, so a marker left
      // by an earlier pass would send it to a container the
      // current evidence was not measured on (it would report a
      // section missing that exists, or spend its click budget
      // on an anchor the opened panel now covers). Clearing both
      // markers here means only the most recently judged
      // container — and, within the anchor step, only the anchor
      // it just chose — ever carries one.
      for (const el of document.querySelectorAll(
        "[data-orba-rendered-nav='1'], [data-orba-rendered-anchor='1']",
      )) {
        el.removeAttribute("data-orba-rendered-nav");
        el.removeAttribute("data-orba-rendered-anchor");
      }
      const visible = (el: Element | null): boolean => {
        if (!el) return false;
        const style = getComputedStyle(el as HTMLElement);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number(style.opacity) === 0
        )
          return false;
        const rect = (el as HTMLElement).getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      // The menu control, identified by evidence, not by any
      // single attribute: aria-controls alone also matches tab
      // lists and accordions (the Munich artifact's services
      // tabs carry aria-controls to their panels, and an early
      // version of this detection mistook one for the menu
      // button at desktop width). A candidate must score on
      // several signals, and at least one must tie it to
      // navigation: controlling a nav (or a container of links),
      // a menu-ish label, or aria-expanded.
      const candidates = Array.from(
        document.querySelectorAll<HTMLElement>("button, [role='button'], a"),
      ).map((el) => {
        const label = `${el.getAttribute("aria-label") ?? ""} ${el.id} ${typeof el.className === "string" ? el.className : ""} ${el.textContent ?? ""}`;
        const controlledId = el.getAttribute("aria-controls");
        const controlled = controlledId ? document.getElementById(controlledId) : null;
        const controlsNav =
          !!controlled &&
          (controlled.tagName === "NAV" || controlled.querySelectorAll("a[href]").length >= 2);
        let score = 0;
        if (controlsNav) score += 4;
        if (el.closest("header, [role='banner']")) score += 3;
        if (/menu|hamburger|burger/i.test(label)) score += 2;
        if (el.hasAttribute("aria-expanded")) score += 1;
        const tiedToNav =
          controlsNav || /menu|hamburger|burger/i.test(label) || el.hasAttribute("aria-expanded");
        return { el, score, tiedToNav };
      });
      const button =
        candidates
          .filter(({ score, tiedToNav }) => tiedToNav && score >= 4)
          .sort((a, b) => b.score - a.score)
          .find(({ el }) => visible(el))?.el ?? null;
      if (button) button.setAttribute("data-orba-rendered-menu-button", "1");
      // F4: when no qualifying control exists, look for a
      // control that is visibly present but built from elements
      // the review cannot identify or exercise — a clickable
      // div/span hamburger. Rendered signals only: pointer
      // cursor, visible, and either a menu-ish identity, an
      // inline click handler, or focusability. Finding one makes
      // the navigation unverifiable (a distinct outcome), and
      // the missing accessible role is recorded as an
      // accessibility observation, separate from functional
      // defects.
      let menuControlUnidentified = false;
      const accessibilityObservations: string[] = [];
      if (!button) {
        const scope = document.querySelector("header, [role='banner']") ?? document.body;
        const probable = Array.from(scope.querySelectorAll<HTMLElement>("*")).filter((el) => {
          if (el.closest("button, [role='button'], a")) return false;
          const style = getComputedStyle(el);
          if (style.cursor !== "pointer") return false;
          if (!visible(el)) return false;
          const identity = `${el.id} ${typeof el.className === "string" ? el.className : ""} ${(el.textContent ?? "").trim().slice(0, 40)}`;
          return (
            /menu|hamburger|burger|nav|toggle|☰/i.test(identity) ||
            el.hasAttribute("onclick") ||
            el.hasAttribute("tabindex")
          );
        });
        const leaves = probable.filter(
          (el) => !probable.some((other) => other !== el && el.contains(other)),
        );
        if (leaves.length) {
          menuControlUnidentified = true;
          for (const el of leaves.slice(0, 3)) {
            const label = (el.getAttribute("aria-label") ?? el.textContent ?? "").trim();
            accessibilityObservations.push(
              `Rendered review observation: a clickable ${el.tagName.toLowerCase()} element${el.id ? ` (#${el.id})` : ""} at this width appears to act as a navigation control but is not a button, a [role="button"], or a link${label ? "" : " and carries no accessible label"} — recorded as an accessibility observation, separate from functional defects.`,
            );
          }
        }
      }
      if (onlyButton)
        return {
          menuButtonFound: !!button,
          navVisible: false,
          navHeightPx: null,
          items: [],
          clickedHref: null,
          scrollVerified: null,
          menuControlUnidentified,
          accessibilityObservations,
        };
      // Candidate containers, in the order they have always
      // been preferred: the menu control's declared target,
      // then every <nav> in document order, then (only when
      // neither exists) the header's link list. The container
      // judged is the first candidate that is actually visible
      // at this width; only when none is visible does the
      // historical first candidate stand. A hidden panel the
      // control points at — a closed overlay or dropdown is
      // hidden by design — must not shadow a navigation a
      // visitor can see and use, and when every candidate is
      // hidden the refusal evidence still names the container
      // the page put forward first.
      const navCandidates: HTMLElement[] = [];
      const controls = button?.getAttribute("aria-controls");
      if (controls) {
        const controlled = document.getElementById(controls) as HTMLElement | null;
        if (controlled && (controlled.tagName === "NAV" || controlled.querySelector("a[href]")))
          navCandidates.push(controlled);
      }
      for (const element of document.querySelectorAll("nav"))
        if (!navCandidates.includes(element)) navCandidates.push(element as HTMLElement);
      if (!navCandidates.length) {
        const header = document.querySelector("header");
        if (header?.querySelectorAll("a[href]").length) navCandidates.push(header as HTMLElement);
      }
      const nav: HTMLElement | null =
        navCandidates.find((candidate) => visible(candidate)) ?? navCandidates[0] ?? null;
      if (!nav)
        return {
          menuButtonFound: !!button,
          navVisible: false,
          navHeightPx: null,
          items: [],
          clickedHref: null,
          scrollVerified: null,
          menuControlUnidentified,
          accessibilityObservations,
        };
      nav.setAttribute("data-orba-rendered-nav", "1");
      const navRect = nav.getBoundingClientRect();
      // A genuinely scrollable menu (its container covers a real
      // share of the viewport) lets the customer scroll items
      // into reach, and the measurement below does the same. A
      // collapsed container — the incident shape, a menu squeezed
      // into its header's strip — offers no such reach: scrolling
      // it programmatically would manufacture usability a
      // customer does not have, so its items are judged exactly
      // as they lie.
      const containerScrollable = navRect.height >= innerHeight * 0.25;
      const items = Array.from(nav.querySelectorAll<HTMLAnchorElement>("a[href]"))
        // Deliberately hidden items (the `hidden` attribute or
        // aria-hidden on the item or an ancestor) are the author's
        // explicit choice, not a rendering defect; they are not
        // judged. Clipping by an ancestor's box is not a choice
        // the author signalled, and it IS judged — that is the
        // incident shape.
        .filter((anchor) => !anchor.closest("[hidden], [aria-hidden='true']"))
        // Items the page itself does not present at this width
        // — display:none or visibility:hidden on the item or an
        // ancestor inside the nav (a contact block shown only in
        // the mobile menu, say) — are responsive design, not a
        // defect, and are not judged. The incident items are the
        // opposite: presented, painted, and still unusable.
        .filter((anchor) => {
          let el: HTMLElement | null = anchor;
          while (el && el !== nav) {
            const style = getComputedStyle(el);
            if (style.display === "none" || style.visibility === "hidden") return false;
            el = el.parentElement;
          }
          return true;
        })
        .map((anchor) => {
          if (containerScrollable)
            anchor.scrollIntoView({ block: "nearest", behavior: "instant" as ScrollBehavior });
          const rect = anchor.getBoundingClientRect();
          const style = getComputedStyle(anchor);
          const isVisible =
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > 0 &&
            rect.right > 0 &&
            rect.top < innerHeight &&
            rect.left < innerWidth;
          let clickable = false;
          if (isVisible) {
            const hit = document.elementFromPoint(
              rect.left + rect.width / 2,
              rect.top + rect.height / 2,
            );
            clickable = !!hit && (hit === anchor || anchor.contains(hit) || hit.contains(anchor));
          }
          return { href: anchor.getAttribute("href") ?? "", visible: isVisible, clickable };
        });
      return {
        menuButtonFound: !!button,
        navVisible: visible(nav),
        navHeightPx: Math.round(navRect.height),
        items,
        clickedHref: null,
        scrollVerified: null,
        menuControlUnidentified,
        accessibilityObservations,
      };
    }, menuButtonOnly);
  }

  /** First-visit modal gate handling (reply #12, option (a)).
   * Detection and the safety classification run in one evaluate:
   * find the layer a first-time visitor is actually blocked by,
   * decide whether it carries exactly one control that is safe
   * to activate, and tag that control. The activation itself is
   * a real Playwright click, so the dismissal happens exactly
   * as a visitor's tap would — never by removing elements,
   * forcing state, or dispatching synthetic events. */
  async dismissVisitorEntryDialog(timeoutMs: number): Promise<RenderedEntryDialogOutcome> {
    const detection = await this.page
      .evaluate((): "none" | "blocked" | "ready" => {
        const visible = (el: Element | null): boolean => {
          if (!el) return false;
          const style = getComputedStyle(el as HTMLElement);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            Number(style.opacity) === 0
          )
            return false;
          const rect = (el as HTMLElement).getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        // The gate is identified from what a tap at the centre
        // of the screen would land on: walk up from that element
        // to the outermost layer that could be the gate — a
        // fixed/absolute layer covering (nearly) the whole
        // viewport, or a modal <dialog>. Anything above it is
        // page structure, not a gate. Recognition is structural
        // only: no site's ids, classes, or wording are known
        // here.
        const centreHit = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
        if (!centreHit) return "none";
        let gate: HTMLElement | null = null;
        for (
          let el: HTMLElement | null = centreHit as HTMLElement;
          el && el !== document.body && el !== document.documentElement;
          el = el.parentElement
        ) {
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          const coversViewport =
            (style.position === "fixed" || style.position === "absolute") &&
            rect.left <= innerWidth * 0.05 &&
            rect.top <= innerHeight * 0.05 &&
            rect.right >= innerWidth * 0.95 &&
            rect.bottom >= innerHeight * 0.95;
          let modalDialog = false;
          if (el.tagName === "DIALOG") {
            try {
              modalDialog = (el as HTMLDialogElement).open && el.matches(":modal");
            } catch {
              modalDialog = false;
            }
          }
          if (coversViewport || modalDialog) gate = el;
        }
        if (!gate || !visible(gate)) return "none";
        // Gate character: dialog semantics, or the structural
        // shape of an entry gate — a handful of controls and a
        // short text. A navigation presented over the page is a
        // menu, not a gate, and the menu checks own it; page
        // content is not a gate either.
        const fragmentLinks = Array.from(gate.querySelectorAll("a[href]")).filter((anchor) =>
          (anchor.getAttribute("href") ?? "").trim().startsWith("#"),
        );
        if (gate.querySelector("nav") || fragmentLinks.length >= 3) return "none";
        const buttonLike = Array.from(
          gate.querySelectorAll<HTMLElement>("button, [role='button'], input, a[href]"),
        ).filter((el) => {
          if (!visible(el)) return false;
          if (el.tagName === "BUTTON" || el.getAttribute("role") === "button") return true;
          if (el.tagName === "INPUT")
            return ["button", "submit"].includes((el as HTMLInputElement).type);
          if (el.tagName === "A") {
            // Only inert anchors can act as entry controls; an
            // anchor that navigates anywhere is an external
            // action and is never activated.
            const href = (el.getAttribute("href") ?? "").trim();
            return (
              href === "" ||
              href.startsWith("#") ||
              href.toLowerCase().startsWith("javascript:void")
            );
          }
          return false;
        });
        const dialogSemantics =
          gate.tagName === "DIALOG" ||
          gate.getAttribute("role") === "dialog" ||
          gate.getAttribute("aria-modal") === "true";
        const textLength = (gate.textContent ?? "").trim().length;
        if (
          !dialogSemantics &&
          !(buttonLike.length >= 1 && buttonLike.length <= 6 && textLength <= 1500)
        )
          return "none";
        // A gate whose dismissal needs information — a date of
        // birth, an email, an attestation tick — cannot be
        // passed honestly: the review fills in nothing, ever.
        const fillable = Array.from(
          gate.querySelectorAll<HTMLElement>("input, select, textarea"),
        ).some((el) => {
          if (!visible(el)) return false;
          if (el.tagName !== "INPUT") return true;
          return !["hidden", "button", "submit"].includes((el as HTMLInputElement).type);
        });
        if (fillable) return "blocked";
        // The safety classification. A control is a candidate
        // only when its label carries affirmative entry
        // semantics and no transactional, account, permission,
        // or external-action semantics; the veto is checked
        // first, so "continue to checkout" is a payment, not an
        // entry. Negative controls (the "no / exit" side of the
        // dialog) are simply not candidates. A control inside a
        // form would submit it, so it is never a candidate.
        const UNSAFE =
          /(pay|payment|buy|purchase|checkout|check\s?out|subscribe|sign\s?up|sign\s?in|log\s?in|register|donate|download|install|allow|grant|permission|notification|order|reserve|claim|prize|credit|debit|bank|\bbook\b|\bjoin\b|\bfree\b)/i;
        const CURRENCY = /[$€£¥]|\b(usd|eur|gbp|dollars?|euros?|pounds?)\b/i;
        const NEGATIVE =
          /^(no|exit|leave|go back|take me|i am not|i'm not|under\s?\d|not old enough|not of age|return)\b/i;
        const AFFIRMATIVE =
          /(enter|continue|confirm|yes|i am|i'm|of age|over\s?\d|understood|proceed|begin|explore|got it|okay|\bok\b|dismiss|close)/i;
        const candidates: HTMLElement[] = [];
        for (const el of buttonLike) {
          if ((el as HTMLButtonElement).disabled) continue;
          if (el.getAttribute("aria-disabled") === "true") continue;
          if (el.closest("form")) continue;
          const label = `${el.getAttribute("aria-label") ?? ""} ${
            el.tagName === "INPUT" ? (el as HTMLInputElement).value : ""
          } ${el.textContent ?? ""}`
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
          if (!label) continue;
          if (UNSAFE.test(label) || CURRENCY.test(label)) continue;
          if (NEGATIVE.test(label)) continue;
          if (AFFIRMATIVE.test(label)) candidates.push(el);
        }
        // Exactly one safe affirmative, or the review activates
        // nothing: two candidates are an ambiguity about which
        // action the visitor "means", and none means the gate
        // cannot be passed without an action the review must
        // never take.
        if (candidates.length !== 1) return "blocked";
        gate.setAttribute("data-orba-rendered-entry-dialog", "1");
        candidates[0]!.setAttribute("data-orba-rendered-entry-control", "1");
        return "ready";
      })
      .catch(() => "none" as const);
    if (detection === "none") return { present: false, dismissed: false };
    if (detection === "blocked") return { present: true, dismissed: false };
    try {
      await this.page.click("[data-orba-rendered-entry-control='1']", { timeout: timeoutMs });
    } catch {
      return { present: true, dismissed: false };
    }
    // The click must actually lift the gate: the dialog is gone,
    // hidden, or no longer what covers the centre of the screen.
    // A control that does not dismiss leaves the review blocked,
    // and no second control is ever tried.
    const lifted = await this.page
      .waitForFunction(
        () => {
          const dialog = document.querySelector("[data-orba-rendered-entry-dialog='1']");
          if (!dialog) return true;
          const style = getComputedStyle(dialog as HTMLElement);
          if (style.display === "none" || style.visibility === "hidden") return true;
          const rect = (dialog as HTMLElement).getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return true;
          const hit = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
          return !hit || (hit !== dialog && !dialog.contains(hit));
        },
        undefined,
        { timeout: 3_000 },
      )
      .then(() => true)
      .catch(() => false);
    if (lifted) await this.page.waitForTimeout(250);
    return { present: true, dismissed: lifted };
  }

  async measureNav(): Promise<RenderedNavEvidence> {
    // Judge the navigation from the top of the page, the state a
    // customer lands in.
    await this.page
      .evaluate(() => scrollTo({ top: 0, behavior: "instant" as ScrollBehavior }))
      .catch(() => undefined);
    await this.page.waitForTimeout(150);
    return { ...(await this.tagNav(false)), menuActivated: false };
  }

  async openMenuAndMeasureNav(timeoutMs: number): Promise<RenderedNavEvidence> {
    const probe = await this.tagNav(true);
    if (!probe.menuButtonFound) return this.measureNav();
    // The incident class lives in the header's SCROLLED state:
    // the filter that collapses the menu is commonly applied only
    // once the header turns solid on scroll, and the coordinator's
    // manual checks reproduce it from exactly there. Scroll first
    // (instantly — the site's smooth-scroll animation would still
    // be travelling when the menu opens), let the scroll handler
    // apply the state, then open the menu.
    await this.page
      .evaluate(() => scrollTo({ top: 600, behavior: "instant" as ScrollBehavior }))
      .catch(() => undefined);
    await this.page.waitForTimeout(250);
    // A hide-on-scroll header answers the scroll above by moving
    // itself — and the tagged button inside it — entirely out of
    // the viewport (the Attempt 18 build 5 shape: the handler hid
    // the header at top ≈ −67px). A fixed element outside the
    // viewport can never be scrolled back by the click, so the
    // click would spend its whole budget on an impossible target
    // and the review would report "could not run" for a sound
    // site. When the button has left the viewport, first scroll
    // back to the top — the gesture a customer makes to bring
    // the header back — and let it reappear before clicking. The
    // scrolled-state evidence this method exists for is gathered
    // by the scroll and settle above; a header that stays in the
    // viewport takes the original path untouched.
    const buttonOutsideViewport = await this.page
      .evaluate(() => {
        const button = document.querySelector("[data-orba-rendered-menu-button='1']");
        if (!button) return false;
        const rect = button.getBoundingClientRect();
        return (
          rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth
        );
      })
      .catch(() => false);
    if (buttonOutsideViewport) {
      await this.page
        .evaluate(() => scrollTo({ top: 0, behavior: "instant" as ScrollBehavior }))
        .catch(() => undefined);
      await this.page.waitForTimeout(250);
    }
    await this.page.click("[data-orba-rendered-menu-button='1']", { timeout: timeoutMs });
    // Menu transitions settle before measurement.
    await this.page.waitForTimeout(450);
    // The click above is the activation the evidence must
    // record: the judgment may only speak of an activated
    // control because this path actually activated one. (The
    // no-button fallback above returns measureNav's evidence,
    // which records that no activation happened.)
    return { ...(await this.tagNav(false)), menuActivated: true };
  }

  async clickAnchorAndVerify(
    href: string,
    timeoutMs: number,
  ): Promise<RenderedAnchorOutcome> {
    const tagged = await this.page.evaluate((target) => {
      const nav = document.querySelector("[data-orba-rendered-nav='1']");
      const scope: ParentNode = nav ?? document;
      const anchor = Array.from(scope.querySelectorAll<HTMLAnchorElement>("a[href]")).find(
        (candidate) => candidate.getAttribute("href") === target,
      );
      if (!anchor) return false;
      anchor.setAttribute("data-orba-rendered-anchor", "1");
      return true;
    }, href);
    const missing: RenderedAnchorEvidence = {
      targetFound: false,
      visibleFraction: null,
      obscured: false,
      settleMs: null,
    };
    if (!tagged) return { verified: false, target: missing };
    await this.page.click("[data-orba-rendered-anchor='1']", { timeout: timeoutMs });
    // F3: judge the settled end state, not the path and not the
    // target's position against the viewport's upper half. Poll
    // until the scroll position is stable across samples (the
    // site's smooth-scroll animation may still be travelling;
    // under reduced-motion the jump is instant and settles on
    // the first samples; scroll-margin and the document-end
    // scroll limit are already reflected in the final geometry),
    // then measure how much of the target is meaningfully in
    // view, clipped by any sticky/fixed header band, and whether
    // something else covers its visible centre.
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(1_500, timeoutMs);
    let lastScrollY: number | null = null;
    let stableSamples = 0;
    let state: (RenderedAnchorEvidence & { scrollY: number }) | null = null;
    for (;;) {
      state = await this.page.evaluate((target) => {
        const id = target.slice(1);
        let element: HTMLElement | null = null;
        try {
          element = document.getElementById(decodeURIComponent(id));
        } catch {
          element = document.getElementById(id);
        }
        if (!element)
          return {
            targetFound: false,
            visibleFraction: null,
            obscured: false,
            settleMs: null,
            scrollY,
          };
        const rect = element.getBoundingClientRect();
        // The sticky/fixed header band: a header pinned to the
        // top of the viewport hides whatever scrolls beneath
        // it, so the usable viewport starts at its bottom edge.
        let bandBottom = 0;
        const header = document.querySelector("header");
        if (header) {
          const headerStyle = getComputedStyle(header);
          const headerRect = header.getBoundingClientRect();
          if (
            (headerStyle.position === "fixed" || headerStyle.position === "sticky") &&
            headerRect.top <= 0 &&
            headerRect.bottom > 0
          )
            bandBottom = headerRect.bottom;
        }
        const visibleTop = Math.max(rect.top, bandBottom);
        const visibleBottom = Math.min(rect.bottom, innerHeight);
        const visibleHeight = Math.max(0, visibleBottom - visibleTop);
        const denominator = Math.min(rect.height, Math.max(1, innerHeight - bandBottom));
        const visibleFraction = denominator > 0 ? visibleHeight / denominator : 0;
        let obscured = false;
        if (visibleHeight > 0) {
          const cx = Math.min(Math.max(rect.left + rect.width / 2, 1), innerWidth - 1);
          const cy = (visibleTop + visibleBottom) / 2;
          const hit = document.elementFromPoint(cx, cy);
          obscured = !!hit && hit !== element && !element.contains(hit) && !hit.contains(element);
        }
        return { targetFound: true, visibleFraction, obscured, settleMs: null, scrollY };
      }, href);
      if (state.scrollY === lastScrollY) {
        stableSamples += 1;
        if (stableSamples >= 2) break;
      } else {
        stableSamples = 0;
        lastScrollY = state.scrollY;
      }
      if (Date.now() >= deadline) break;
      await this.page.waitForTimeout(150);
    }
    if (!state) return { verified: false, target: missing };
    const target: RenderedAnchorEvidence = {
      targetFound: state.targetFound,
      visibleFraction: state.visibleFraction,
      obscured: state.obscured,
      settleMs: Date.now() - startedAt,
    };
    return {
      verified:
        target.targetFound &&
        target.visibleFraction !== null &&
        target.visibleFraction >= 0.5 &&
        !target.obscured,
      target,
    };
  }

  async close(): Promise<void> {
    await this.context.close();
  }
}

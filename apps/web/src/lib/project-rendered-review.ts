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

export interface RenderedImageEvidence {
  /** The URL the browser actually selected (srcset-aware). */
  src: string;
  loaded: boolean;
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
  /** After activating the control (or, with no control, as loaded):
   * the navigation the customer would use. */
  navVisible: boolean;
  /** The nav container's rendered height in CSS pixels, when a nav
   * container could be identified. A menu overlay collapsed into
   * its header reports a near-zero height here. */
  navHeightPx: number | null;
  items: RenderedNavItemEvidence[];
  /** The in-page anchor the reviewer activated, when one was. */
  clickedHref: string | null;
  /** After activation, the anchor's target sat at the top of the
   * viewport — the rendered meaning of "the click scrolled". */
  scrollVerified: boolean | null;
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
  failedLocalRequests: Array<{ url: string; status: number | "failed" }>;
  nav: RenderedNavEvidence;
}

export type RenderedReviewResult =
  | { status: "passed"; problems: []; evidence: RenderedViewportEvidence[] }
  | { status: "failed"; problems: ProjectProblem[]; evidence: RenderedViewportEvidence[] }
  | { status: "unavailable"; problems: []; evidence: RenderedViewportEvidence[]; reason: string };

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
  /** Measure the navigation as loaded (no menu control present,
   * or desktop): the header nav's items and their clickability. */
  measureNav(): Promise<RenderedNavEvidence>;
  /** Activate the menu control, then measure the navigation. */
  openMenuAndMeasureNav(timeoutMs: number): Promise<RenderedNavEvidence>;
  /** Activate an in-page anchor item and report whether the page
   * scrolled its target to the top of the viewport. */
  clickAnchorAndVerifyScroll(href: string, timeoutMs: number): Promise<boolean>;
  close(): Promise<void>;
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

/**
 * Judgment: measured evidence in, gate problems out. Pure — every
 * rule that can refuse a publication lives here, so the incident
 * shapes are pinned by tests that need no browser.
 */
export function judgeViewportEvidence(
  evidence: RenderedViewportEvidence,
  entry: string,
): ProjectProblem[] {
  const problems: ProjectProblem[] = [];
  const at = `${evidence.viewport} width (${evidence.width}px)`;
  for (const image of evidence.images) {
    if (!image.loaded)
      problems.push({
        file: entry,
        reference: image.src,
        detail: `Rendered review: this image does not load in a real browser at ${at} — the browser selected "${truncate(image.src)}" and it rendered nothing (broken or undecodable image). Fix or replace the image reference.`,
      });
  }
  if (evidence.viewport === "phone" && evidence.horizontalOverflowPx > 1)
    problems.push({
      file: entry,
      detail: `Rendered review: the page overflows horizontally by ${Math.round(evidence.horizontalOverflowPx)}px at ${at} — content is clipped or forces sideways scrolling on a phone. Fix the layout so the page fits the viewport width.`,
    });
  for (const error of evidence.pageErrors.slice(0, 4))
    problems.push({
      file: entry,
      detail: `Rendered review: an uncaught JavaScript error fires at ${at}: ${truncate(error)}. Fix the script so the page loads without errors.`,
    });
  for (const error of evidence.consoleErrors.slice(0, 4))
    problems.push({
      file: entry,
      detail: `Rendered review: a console error fires at ${at}: ${truncate(error)}. Fix the cause so the page loads without console errors.`,
    });
  for (const failed of evidence.failedLocalRequests.slice(0, 6))
    problems.push({
      file: entry,
      reference: failed.url,
      detail: `Rendered review: the page requests "${truncate(failed.url)}" from the site itself and it ${failed.status === "failed" ? "fails to load" : `answers ${failed.status}`} at ${at}. Every file the site references must be part of the site and load.`,
    });
  const nav = evidence.nav;
  const unusableItems = nav.items.filter((item) => !(item.visible && item.clickable));
  const menuName = evidence.viewport === "phone" ? "the mobile menu" : "the menu";
  if (!nav.navVisible || nav.items.length === 0) {
    problems.push({
      file: entry,
      detail: nav.menuButtonFound
        ? `Rendered review: ${menuName} at ${at} does not open a usable navigation — after activating the menu control, the navigation never becomes visible. The menu must open over the page with its items visible and tappable.`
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
    problems.push({
      file: entry,
      detail: nav.menuButtonFound
        ? `Rendered review: ${menuName} at ${at} opens, but ${unusableItems.length} of ${nav.items.length} menu items are clipped or covered and cannot be tapped (${names}). Every item in the opened menu must be visible and tappable.`
        : `Rendered review: ${unusableItems.length} of ${nav.items.length} navigation items at ${at} are clipped or covered and cannot be clicked (${names}). Every navigation item must be visible and clickable.`,
    });
  } else if (nav.clickedHref !== null && nav.scrollVerified === false) {
    problems.push({
      file: entry,
      reference: nav.clickedHref,
      detail: `Rendered review: activating the navigation item "${nav.clickedHref}" at ${at} does not scroll the page to its section. Navigation links must scroll to the section they name.`,
    });
  }
  return problems;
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
    const measured = await page.measure();
    let nav: RenderedNavEvidence;
    // The interaction the customer performs: at phone width a menu
    // control, when one exists, is opened and an item activated;
    // at desktop width (or with no control) the header navigation
    // is used as it stands.
    const probe = await page.measureNav();
    if (viewport.name === "phone" && probe.menuButtonFound) {
      nav = await page.openMenuAndMeasureNav(Math.min(6_000, deadline.remaining()));
    } else {
      nav = probe;
    }
    const anchor = nav.items.find(
      (item) => item.visible && item.clickable && item.href.startsWith("#") && item.href.length > 1,
    );
    if (anchor && nav.navVisible) {
      const scrolled = await page.clickAnchorAndVerifyScroll(
        anchor.href,
        Math.min(6_000, deadline.remaining()),
      );
      nav = { ...nav, clickedHref: anchor.href, scrollVerified: scrolled };
    }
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
    const problems = evidence.flatMap((item) => judgeViewportEvidence(item, entry));
    return problems.length
      ? { status: "failed", problems, evidence }
      : { status: "passed", problems: [], evidence };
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
  private readonly consoleErrors: string[] = [];
  private readonly failedLocalRequests: Array<{ url: string; status: number | "failed" }> = [];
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
      this.consoleErrors.push(message.text());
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
        });
    });
    page.on("requestfailed", (request) => {
      const url = request.url();
      if (url.startsWith(this.origin) && this.failedLocalRequests.length < 12)
        this.failedLocalRequests.push({
          url: url.slice(this.origin.length) || "/",
          status: "failed",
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
      consoleErrors: [...this.consoleErrors],
      failedLocalRequests: [...this.failedLocalRequests],
    };
  }

  /** Locate the navigation the customer would use: the menu
   * control's target when one is declared, else the first <nav>,
   * else the header's link list. Tags the container and (when
   * present) the control for the interaction methods. */
  private async tagNav(menuButtonOnly: boolean): Promise<RenderedNavEvidence> {
    return this.page.evaluate((onlyButton) => {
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
      if (onlyButton)
        return {
          menuButtonFound: !!button,
          navVisible: false,
          navHeightPx: null,
          items: [],
          clickedHref: null,
          scrollVerified: null,
        };
      let nav: HTMLElement | null = null;
      const controls = button?.getAttribute("aria-controls");
      if (controls) {
        const controlled = document.getElementById(controls) as HTMLElement | null;
        if (controlled && (controlled.tagName === "NAV" || controlled.querySelector("a[href]")))
          nav = controlled;
      }
      if (!nav) nav = document.querySelector("nav");
      if (!nav) {
        const header = document.querySelector("header");
        if (header?.querySelectorAll("a[href]").length) nav = header as HTMLElement;
      }
      if (!nav)
        return {
          menuButtonFound: !!button,
          navVisible: false,
          navHeightPx: null,
          items: [],
          clickedHref: null,
          scrollVerified: null,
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
      };
    }, menuButtonOnly);
  }

  async measureNav(): Promise<RenderedNavEvidence> {
    // Judge the navigation from the top of the page, the state a
    // customer lands in.
    await this.page
      .evaluate(() => scrollTo({ top: 0, behavior: "instant" as ScrollBehavior }))
      .catch(() => undefined);
    await this.page.waitForTimeout(150);
    return this.tagNav(false);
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
    await this.page.click("[data-orba-rendered-menu-button='1']", { timeout: timeoutMs });
    // Menu transitions settle before measurement.
    await this.page.waitForTimeout(450);
    return this.tagNav(false);
  }

  async clickAnchorAndVerifyScroll(href: string, timeoutMs: number): Promise<boolean> {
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
    if (!tagged) return false;
    await this.page.click("[data-orba-rendered-anchor='1']", { timeout: timeoutMs });
    // The site's own smooth-scroll animation may still be
    // travelling; poll until the target settles at the top of
    // the viewport or the wait expires.
    const deadline = Date.now() + 3_000;
    for (;;) {
      const arrived = await this.page.evaluate((target) => {
        const id = target.slice(1);
        let element: HTMLElement | null = null;
        try {
          element = document.getElementById(decodeURIComponent(id));
        } catch {
          element = document.getElementById(id);
        }
        if (!element) return false;
        const rect = element.getBoundingClientRect();
        return rect.top > -100 && rect.top < innerHeight / 2;
      }, href);
      if (arrived || Date.now() >= deadline) return arrived;
      await this.page.waitForTimeout(200);
    }
  }

  async close(): Promise<void> {
    await this.context.close();
  }
}

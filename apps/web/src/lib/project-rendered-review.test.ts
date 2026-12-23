import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reviewBridgeProjectAfterRun } from "./bridge-project-review";
import {
  type RenderedBrowserDriver,
  type RenderedBrowserPage,
  type RenderedNavEvidence,
  type RenderedReviewResult,
  type RenderedViewportEvidence,
  computeRenderedReviewBudget,
  createPlaywrightDriver,
  judgeViewportEvidence,
  judgeViewportReview,
  runRenderedReview,
  serveProjectFiles,
} from "./project-rendered-review";
import { projectDelivery } from "./project-worker-artifacts";
import { startProjectDispatch } from "./project-worker-state";

/**
 * WS13: the rendered browser review. Three layers of proof:
 * (1) the judgment layer, pinned against evidence shaped like the
 * two battery-halting incidents (a menu overlay collapsed inside
 * a filtered header) and like the passing build; (2) the harness
 * (serving, budgeting, fail-closed mapping) against a scripted
 * driver; (3) the whole path against a real headless Chromium
 * where one is available in the environment — those tests skip,
 * with the reason recorded, where no launchable browser exists.
 */

const entry = "index.html";

function cleanNav(overrides: Partial<RenderedNavEvidence> = {}): RenderedNavEvidence {
  return {
    menuButtonFound: true,
    navVisible: true,
    navHeightPx: 844,
    items: [
      { href: "#lessons", visible: true, clickable: true },
      { href: "#faq", visible: true, clickable: true },
    ],
    clickedHref: "#lessons",
    scrollVerified: true,
    ...overrides,
  };
}

function cleanEvidence(
  overrides: Partial<RenderedViewportEvidence> = {},
): RenderedViewportEvidence {
  return {
    viewport: "phone",
    width: 390,
    images: [{ src: "/assets/hero.webp", loaded: true }],
    externalImagesSkipped: 0,
    horizontalOverflowPx: 0,
    pageErrors: [],
    consoleErrors: [],
    failedLocalRequests: [],
    nav: cleanNav(),
    ...overrides,
  };
}

describe("rendered review judgment", () => {
  it("passes evidence shaped like the verified good build", () => {
    expect(judgeViewportEvidence(cleanEvidence(), entry)).toEqual([]);
    expect(
      judgeViewportEvidence(
        cleanEvidence({
          viewport: "desktop",
          width: 1440,
          nav: cleanNav({ menuButtonFound: false }),
        }),
        entry,
      ),
    ).toEqual([]);
  });

  it("refuses the collapsed-menu incident shape (menu opens inside a filtered header; items clipped, none clickable)", () => {
    // The Munich dental build's rendered shape: the control
    // exists and toggles, but the fixed nav is contained by the
    // backdrop-filtered header — near-zero rendered height, its
    // items neither visible nor clickable at phone width. The
    // evidence is the post-activation measurement the phone
    // path produces (the reviewer opened the control), so it
    // records the activation.
    const problems = judgeViewportEvidence(
      cleanEvidence({
        nav: cleanNav({
          menuActivated: true,
          navHeightPx: 1,
          items: [
            { href: "#leistungen", visible: false, clickable: false },
            { href: "#faq", visible: true, clickable: false },
          ],
          clickedHref: null,
          scrollVerified: null,
        }),
      }),
      entry,
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]!.detail).toContain("mobile menu");
    expect(problems[0]!.detail).toContain("clipped or covered");
    expect(problems[0]!.detail).toContain("#leistungen");
  });

  it("refuses when the menu opens but the activated item does not scroll", () => {
    const problems = judgeViewportEvidence(
      cleanEvidence({ nav: cleanNav({ scrollVerified: false }) }),
      entry,
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]!.reference).toBe("#lessons");
    expect(problems[0]!.detail).toContain("does not scroll");
  });

  it("refuses a page with no navigation at all at phone width", () => {
    const problems = judgeViewportEvidence(
      cleanEvidence({
        nav: cleanNav({
          menuButtonFound: false,
          navVisible: false,
          navHeightPx: null,
          items: [],
          clickedHref: null,
          scrollVerified: null,
        }),
      }),
      entry,
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]!.detail).toContain("no usable navigation");
  });

  it("cycle 149: the hidden-navigation refusal claims an activation only when one was performed", () => {
    // Evidence measured exactly as the page loaded (no
    // activation recorded): the refusal must describe what was
    // actually measured — a navigation that is not visible as
    // loaded — and must not claim the menu control was
    // activated. (The pre-cycle-149 wording asserted the
    // activation whenever a control was merely present, which
    // at desktop width described an interaction the reviewer
    // never performed.)
    const asLoaded = judgeViewportEvidence(
      cleanEvidence({
        viewport: "desktop",
        width: 1440,
        nav: cleanNav({
          menuButtonFound: true,
          navVisible: false,
          navHeightPx: 900,
          items: [],
          clickedHref: null,
          scrollVerified: null,
        }),
      }),
      entry,
    );
    expect(asLoaded).toHaveLength(1);
    expect(asLoaded[0]!.detail).toContain("not visible as the page loads");
    expect(asLoaded[0]!.detail).not.toContain("after activating the menu control");

    // The same shape with an activation actually performed
    // keeps the original wording — it is now a true statement
    // about the interaction that produced the evidence.
    const afterActivation = judgeViewportEvidence(
      cleanEvidence({
        viewport: "desktop",
        width: 1440,
        nav: cleanNav({
          menuButtonFound: true,
          menuActivated: true,
          navVisible: false,
          navHeightPx: 900,
          items: [],
          clickedHref: null,
          scrollVerified: null,
        }),
      }),
      entry,
    );
    expect(afterActivation).toHaveLength(1);
    expect(afterActivation[0]!.detail).toContain("after activating the menu control");
    expect(afterActivation[0]!.detail).toContain("never becomes visible");
  });

  it("cycle 149: items measured as loaded are not reported as an opened menu's items", () => {
    const items = [
      { href: "#leistungen", visible: false, clickable: false },
      { href: "#faq", visible: true, clickable: false },
    ];
    const asLoaded = judgeViewportEvidence(
      cleanEvidence({
        nav: cleanNav({ items, clickedHref: null, scrollVerified: null }),
      }),
      entry,
    );
    expect(asLoaded).toHaveLength(1);
    expect(asLoaded[0]!.detail).toContain("navigation items");
    expect(asLoaded[0]!.detail).toContain("cannot be clicked");
    expect(asLoaded[0]!.detail).not.toContain("opens, but");

    const afterActivation = judgeViewportEvidence(
      cleanEvidence({
        nav: cleanNav({ items, menuActivated: true, clickedHref: null, scrollVerified: null }),
      }),
      entry,
    );
    expect(afterActivation).toHaveLength(1);
    expect(afterActivation[0]!.detail).toContain("opens, but");
    expect(afterActivation[0]!.detail).toContain("menu items");
  });

  it("refuses broken images, phone overflow, script errors and failed local requests, each by name", () => {
    const problems = judgeViewportEvidence(
      cleanEvidence({
        images: [{ src: "/assets/team.webp", loaded: false }],
        horizontalOverflowPx: 23,
        pageErrors: ["TypeError: x is not a function"],
        consoleErrors: ["Failed to load resource"],
        failedLocalRequests: [{ url: "/assets/missing.css", status: 404 }],
      }),
      entry,
    );
    const details = problems.map((problem) => problem.detail).join("\n");
    expect(details).toContain("does not load in a real browser");
    expect(details).toContain("overflows horizontally by 23px");
    expect(details).toContain("uncaught JavaScript error");
    expect(details).toContain("console error");
    expect(details).toContain("answers 404");
    expect(problems.find((problem) => problem.reference === "/assets/team.webp")).toBeDefined();
  });

  it("does not judge desktop-width overflow (the overflow rule is the phone rule) and never judges external images", () => {
    const problems = judgeViewportEvidence(
      cleanEvidence({
        viewport: "desktop",
        width: 1440,
        horizontalOverflowPx: 40,
        externalImagesSkipped: 3,
      }),
      entry,
    );
    expect(problems).toEqual([]);
  });

  it("F2: an image failure the page recovered from (fallback rendered) is an observation, not a refusal", () => {
    const judgment = judgeViewportReview(
      cleanEvidence({
        images: [{ src: "/assets/hero-fallback.webp", loaded: true }],
        failedLocalRequests: [
          {
            url: "/assets/hero.webp",
            status: 404,
            resourceType: "image",
            selectedByImage: false,
          },
        ],
      }),
      entry,
    );
    expect(judgment.problems).toEqual([]);
    expect(judgment.observations).toHaveLength(1);
    expect(judgment.observations[0]).toContain("/assets/hero.webp");
    expect(judgment.observations[0]).toContain("Not held against the site");
    expect(judgment.observations[0]).toContain("fallback");
  });

  it("F2: a failed optional fetch the page handles is an observation, not a refusal", () => {
    const judgment = judgeViewportReview(
      cleanEvidence({
        failedLocalRequests: [{ url: "/api/probe", status: "failed", resourceType: "fetch" }],
      }),
      entry,
    );
    expect(judgment.problems).toEqual([]);
    expect(judgment.observations).toHaveLength(1);
    expect(judgment.observations[0]).toContain("/api/probe");
  });

  it("F2: required-resource failures still refuse, each with its reason", () => {
    const stylesheet = judgeViewportReview(
      cleanEvidence({
        failedLocalRequests: [
          { url: "/assets/site.css", status: 404, resourceType: "stylesheet" },
        ],
      }),
      entry,
    );
    expect(stylesheet.problems).toHaveLength(1);
    expect(stylesheet.problems[0]!.detail).toContain("answers 404");
    expect(stylesheet.problems[0]!.detail).toContain("stylesheet the page declares");

    const selectedImage = judgeViewportReview(
      cleanEvidence({
        images: [{ src: "/assets/team.webp", loaded: false }],
        failedLocalRequests: [
          {
            url: "/assets/team.webp",
            status: 404,
            resourceType: "image",
            selectedByImage: true,
          },
        ],
      }),
      entry,
    );
    const details = selectedImage.problems.map((problem) => problem.detail).join("\n");
    expect(details).toContain("the image source the browser selected failed to load");

    const unexplainedImage = judgeViewportReview(
      cleanEvidence({
        images: [{ src: "/assets/team.webp", loaded: false }],
        failedLocalRequests: [
          {
            url: "/assets/other.webp",
            status: 404,
            resourceType: "image",
            selectedByImage: false,
          },
        ],
      }),
      entry,
    );
    expect(
      unexplainedImage.problems.some((problem) => problem.detail.includes("unexplained")),
    ).toBe(true);

    const unclassified = judgeViewportReview(
      cleanEvidence({ failedLocalRequests: [{ url: "/assets/x.bin", status: 500 }] }),
      entry,
    );
    expect(unclassified.problems).toHaveLength(1);
    expect(unclassified.problems[0]!.detail).toContain("could not classify");
  });

  it("F3: an end-of-page anchor target that becomes fully visible passes, though it can never reach the upper half", () => {
    const problems = judgeViewportEvidence(
      cleanEvidence({
        nav: cleanNav({
          clickedHref: "#contact",
          scrollVerified: true,
          anchorTarget: {
            targetFound: true,
            visibleFraction: 1,
            obscured: false,
            settleMs: 900,
          },
        }),
      }),
      entry,
    );
    expect(problems).toEqual([]);
  });

  it("F3: a genuinely broken anchor still fails, named by what the settled state showed", () => {
    const missing = judgeViewportEvidence(
      cleanEvidence({
        nav: cleanNav({
          clickedHref: "#contact",
          scrollVerified: false,
          anchorTarget: {
            targetFound: false,
            visibleFraction: null,
            obscured: false,
            settleMs: 300,
          },
        }),
      }),
      entry,
    );
    expect(missing).toHaveLength(1);
    expect(missing[0]!.detail).toContain("does not exist");

    const covered = judgeViewportEvidence(
      cleanEvidence({
        nav: cleanNav({
          clickedHref: "#contact",
          scrollVerified: false,
          anchorTarget: {
            targetFound: true,
            visibleFraction: 0.8,
            obscured: true,
            settleMs: 300,
          },
        }),
      }),
      entry,
    );
    expect(covered).toHaveLength(1);
    expect(covered[0]!.detail).toContain("covers its section");
  });

  it("F4: a visibly present but unidentifiable menu control is verification-incomplete, not a functional failure and not a pass", () => {
    const judgment = judgeViewportReview(
      cleanEvidence({
        nav: cleanNav({
          menuButtonFound: false,
          navVisible: false,
          navHeightPx: null,
          items: [],
          clickedHref: null,
          scrollVerified: null,
          menuControlUnidentified: true,
          accessibilityObservations: [
            "Rendered review observation: a clickable div element at this width appears to act as a navigation control but is not a button, a [role=\"button\"], or a link — recorded as an accessibility observation, separate from functional defects.",
          ],
        }),
      }),
      entry,
    );
    expect(judgment.problems).toHaveLength(1);
    expect(judgment.problems[0]!.kind).toBe("verification-incomplete");
    expect(judgment.problems[0]!.detail).toContain("could not be verified");
    expect(judgment.problems[0]!.detail).toContain("not a finding that the navigation is broken");
    // The accessibility note rides in the observations, separate
    // from the defect stream.
    expect(judgment.observations).toHaveLength(1);
    expect(judgment.observations[0]).toContain("accessibility observation");
  });

  it("F4: an unidentifiable control next to a usable navigation is only an observation", () => {
    const judgment = judgeViewportReview(
      cleanEvidence({
        nav: cleanNav({
          menuControlUnidentified: true,
          accessibilityObservations: ["Rendered review observation: clickable div note."],
        }),
      }),
      entry,
    );
    expect(judgment.problems).toEqual([]);
    expect(judgment.observations).toHaveLength(1);
  });
});

describe("rendered review judgment (visitor-entry dialog)", () => {
  it("records a safely dismissed visitor-entry dialog as an observation, never a problem", () => {
    const judgment = judgeViewportReview(
      cleanEvidence({ nav: cleanNav({ visitorEntryDialog: "dismissed" }) }),
      entry,
    );
    expect(judgment.problems).toEqual([]);
    expect(judgment.observations).toHaveLength(1);
    expect(judgment.observations[0]).toContain("visitor-entry dialog");
    expect(judgment.observations[0]).toContain("first-time visitor");
  });

  it("a visitor-entry dialog the review could not safely dismiss is verification-incomplete, not a content verdict", () => {
    const judgment = judgeViewportReview(
      cleanEvidence({
        images: [],
        nav: {
          menuButtonFound: false,
          navVisible: false,
          navHeightPx: null,
          items: [],
          clickedHref: null,
          scrollVerified: null,
          visitorEntryDialog: "blocked",
        },
      }),
      entry,
    );
    expect(judgment.problems).toHaveLength(1);
    expect(judgment.problems[0]!.kind).toBe("verification-incomplete");
    expect(judgment.problems[0]!.detail).toContain("visitor-entry dialog");
    expect(judgment.problems[0]!.detail).toContain("could not safely dismiss");
    expect(judgment.problems[0]!.detail).toContain("not a finding");
    expect(judgment.observations).toEqual([]);
  });
});

describe("rendered review budget composition (WS13 budget ruling)", () => {
  it("caps the rendered budget at the default when the caller clock is fresh", () => {
    const budget = computeRenderedReviewBudget({ callerBudgetMs: 150_000, elapsedMs: 0 });
    expect(budget.availableMs).toBe(140_000);
    expect(budget.budgetMs).toBe(60_000);
  });

  it("passes the remaining budget through once the settle wait has spent part of the clock", () => {
    const budget = computeRenderedReviewBudget({ callerBudgetMs: 150_000, elapsedMs: 95_000 });
    expect(budget.availableMs).toBe(45_000);
    expect(budget.budgetMs).toBe(45_000);
  });

  it("admits exactly the floor and refuses fast below it", () => {
    const atFloor = computeRenderedReviewBudget({ callerBudgetMs: 150_000, elapsedMs: 120_000 });
    expect(atFloor.availableMs).toBe(20_000);
    expect(atFloor.budgetMs).toBe(20_000);
    const belowFloor = computeRenderedReviewBudget({
      callerBudgetMs: 150_000,
      elapsedMs: 120_001,
    });
    expect(belowFloor.availableMs).toBe(19_999);
    expect(belowFloor.budgetMs).toBeNull();
  });

  it("holds the 10s reserve back even when almost nothing has elapsed", () => {
    const budget = computeRenderedReviewBudget({
      callerBudgetMs: 150_000,
      elapsedMs: 79_999,
      capMs: 1_000_000,
    });
    expect(budget.availableMs).toBe(60_001);
    expect(budget.budgetMs).toBe(60_001);
  });
});

/** A scripted driver: the harness around it (server, budget,
 * judgment, mapping) is what these tests prove. */
function fakeDriver(script: {
  launchError?: Error;
  evidence?: (viewport: { width: number; height: number }) => Partial<RenderedViewportEvidence>;
  loadDelayMs?: number;
}): RenderedBrowserDriver {
  return {
    async launch() {
      if (script.launchError) throw script.launchError;
      return {
        async newPage(viewport) {
          const scripted = script.evidence?.(viewport) ?? {};
          const page: RenderedBrowserPage = {
            async load() {
              if (script.loadDelayMs)
                await new Promise((resolve) => setTimeout(resolve, script.loadDelayMs));
            },
            async measure() {
              return {
                images: scripted.images ?? [{ src: "/assets/hero.webp", loaded: true }],
                externalImagesSkipped: scripted.externalImagesSkipped ?? 0,
                horizontalOverflowPx: scripted.horizontalOverflowPx ?? 0,
                pageErrors: scripted.pageErrors ?? [],
                consoleErrors: scripted.consoleErrors ?? [],
                failedLocalRequests: scripted.failedLocalRequests ?? [],
              };
            },
            async measureNav() {
              return scripted.nav ?? cleanNav();
            },
            async openMenuAndMeasureNav() {
              // The scripted activation: this method IS the
              // open-and-measure interaction, so its evidence
              // records that the control was activated.
              return { ...(scripted.nav ?? cleanNav()), menuActivated: true };
            },
            async clickAnchorAndVerify() {
              const nav = scripted.nav ?? cleanNav();
              return {
                verified: nav.scrollVerified ?? true,
                target: nav.anchorTarget ?? {
                  targetFound: true,
                  visibleFraction: nav.scrollVerified === false ? 0 : 1,
                  obscured: false,
                  settleMs: 0,
                },
              };
            },
            async close() {},
          };
          return page;
        },
        async close() {},
      };
    },
  };
}

const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function siteFiles(): Map<string, Uint8Array> {
  return new Map<string, Uint8Array>([
    [
      "index.html",
      Buffer.from(`<!doctype html><html><head><title>t</title><link rel="stylesheet" href="styles.css"></head>
<body><header><nav><a href="#lessons">Lessons</a></nav><button class="menu-btn" aria-expanded="false">Menu</button></header>
<main><section id="lessons"><img src="assets/hero.png" alt=""></section></main>
<script src="main.js"></script></body></html>`),
    ],
    ["styles.css", Buffer.from("body{margin:0}")],
    ["main.js", Buffer.from("document.title = 'ok';")],
    ["assets/hero.png", tinyPng],
  ]);
}

describe("rendered review harness (scripted driver)", () => {
  it("serves the deliverable on loopback and 404s what is not in it", async () => {
    const served = await serveProjectFiles(siteFiles(), entry);
    try {
      const home = await fetch(served.entryUrl);
      expect(home.status).toBe(200);
      expect(await home.text()).toContain("Lessons");
      const asset = await fetch(`${served.origin}/assets/hero.png`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toBe("image/png");
      const missing = await fetch(`${served.origin}/assets/nope.png`);
      expect(missing.status).toBe(404);
    } finally {
      await served.close();
    }
  });

  it("passes a clean scripted render at both viewports", async () => {
    const result = await runRenderedReview(siteFiles(), { driver: fakeDriver({}) });
    expect(result.status).toBe("passed");
    expect(result.evidence.map((item) => item.viewport)).toEqual(["phone", "desktop"]);
  });

  it("fails with gate-shaped problems when the scripted render is the incident shape", async () => {
    const result = await runRenderedReview(siteFiles(), {
      driver: fakeDriver({
        evidence: (viewport) =>
          viewport.width === 390
            ? {
                nav: cleanNav({
                  navHeightPx: 1,
                  items: [{ href: "#lessons", visible: false, clickable: false }],
                  clickedHref: null,
                  scrollVerified: null,
                }),
              }
            : {},
      }),
    });
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]!.file).toBe(entry);
      expect(result.problems[0]!.detail).toContain("mobile menu");
    }
  });

  it("is unavailable — never a pass — when no browser can launch", async () => {
    const result = await runRenderedReview(siteFiles(), {
      driver: fakeDriver({ launchError: new Error("no chromium binary") }),
    });
    expect(result.status).toBe("unavailable");
    if (result.status === "unavailable")
      expect(result.reason).toContain("no browser could be launched");
  });

  it("is unavailable when the budget is exhausted mid-review", async () => {
    const result = await runRenderedReview(siteFiles(), {
      driver: fakeDriver({ loadDelayMs: 400 }),
      budgetMs: 60,
    });
    expect(result.status).toBe("unavailable");
    if (result.status === "unavailable") expect(result.reason).toContain("budget");
  });

  it("refuses a snapshot with no entry page as a failure, not a crash", async () => {
    const result = await runRenderedReview(new Map([["notes.txt", Buffer.from("x")]]), {
      driver: fakeDriver({}),
    });
    expect(result.status).toBe("failed");
  });

  it("F4: a viewport whose control cannot be exercised makes the review incomplete, never passed", async () => {
    const result = await runRenderedReview(siteFiles(), {
      driver: fakeDriver({
        evidence: (viewport) =>
          viewport.width === 390
            ? {
                nav: cleanNav({
                  menuButtonFound: false,
                  navVisible: false,
                  navHeightPx: null,
                  items: [],
                  clickedHref: null,
                  scrollVerified: null,
                  menuControlUnidentified: true,
                }),
              }
            : {},
      }),
    });
    expect(result.status).toBe("incomplete");
    if (result.status === "incomplete") {
      expect(result.reason).toContain("could not be verified");
      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]!.detail).toContain("verification limit");
    }
  });

  it("F2: a tolerated request failure leaves the scripted review passed, with the observation recorded", async () => {
    const result = await runRenderedReview(siteFiles(), {
      driver: fakeDriver({
        evidence: () => ({
          failedLocalRequests: [
            {
              url: "/assets/hero-first.png",
              status: 404,
              resourceType: "image",
              selectedByImage: false,
            },
          ],
        }),
      }),
    });
    expect(result.status).toBe("passed");
    if (result.status === "passed") {
      expect(result.observations?.join("\n")).toContain("/assets/hero-first.png");
      expect(result.observations?.join("\n")).toContain("Not held against the site");
    }
  });
});

/** A scripted driver that records which interaction the
 * harness chose at each viewport, returning different evidence
 * for the as-loaded probe and for the post-activation
 * measurement. What these tests prove is the routing: when the
 * open-and-measure interaction runs, and when it must not. */
function interactionDriver(script: {
  probe: (viewport: { width: number; height: number }) => RenderedNavEvidence;
  opened: (viewport: { width: number; height: number }) => RenderedNavEvidence;
}): { driver: RenderedBrowserDriver; openedAt: number[] } {
  const openedAt: number[] = [];
  const driver: RenderedBrowserDriver = {
    async launch() {
      return {
        async newPage(viewport) {
          const page: RenderedBrowserPage = {
            async load() {},
            async measure() {
              return {
                images: [{ src: "/assets/hero.webp", loaded: true }],
                externalImagesSkipped: 0,
                horizontalOverflowPx: 0,
                pageErrors: [],
                consoleErrors: [],
                failedLocalRequests: [],
              };
            },
            async measureNav() {
              return script.probe(viewport);
            },
            async openMenuAndMeasureNav() {
              openedAt.push(viewport.width);
              return script.opened(viewport);
            },
            async clickAnchorAndVerify() {
              return {
                verified: true,
                target: { targetFound: true, visibleFraction: 1, obscured: false, settleMs: 0 },
              };
            },
            async close() {},
          };
          return page;
        },
        async close() {},
      };
    },
  };
  return { driver, openedAt };
}

describe("rendered review harness (cycle 149 interaction routing, scripted driver)", () => {
  it("opens the menu at desktop width when the navigation is not usable as loaded", async () => {
    const { driver, openedAt } = interactionDriver({
      probe: (viewport) =>
        viewport.width === 1440
          ? {
              menuButtonFound: true,
              navVisible: false,
              navHeightPx: 900,
              items: [],
              clickedHref: null,
              scrollVerified: null,
            }
          : cleanNav(),
      opened: () => cleanNav({ menuActivated: true }),
    });
    const result = await runRenderedReview(siteFiles(), { driver });
    expect(result.status).toBe("passed");
    expect(openedAt).toContain(1440);
    const desktop = result.evidence.find((item) => item.viewport === "desktop");
    expect(desktop?.nav.menuActivated).toBe(true);
    expect(desktop?.nav.navVisible).toBe(true);
  });

  it("does not activate a menu control at desktop width when the navigation is already usable as loaded", async () => {
    const { driver, openedAt } = interactionDriver({
      probe: () => cleanNav(),
      opened: () => cleanNav({ menuActivated: true }),
    });
    const result = await runRenderedReview(siteFiles(), { driver });
    expect(result.status).toBe("passed");
    // The phone path still opens its control (unchanged); the
    // desktop path leaves an already-usable navigation exactly
    // as it stands.
    expect(openedAt).toEqual([390]);
    const desktop = result.evidence.find((item) => item.viewport === "desktop");
    expect(desktop?.nav.menuActivated).toBeFalsy();
  });

  it("makes no activation attempt at desktop width when there is no menu control, and the as-loaded refusal stands", async () => {
    const { driver, openedAt } = interactionDriver({
      probe: (viewport) =>
        viewport.width === 1440
          ? {
              menuButtonFound: false,
              navVisible: false,
              navHeightPx: null,
              items: [],
              clickedHref: null,
              scrollVerified: null,
            }
          : cleanNav(),
      opened: () => cleanNav({ menuActivated: true }),
    });
    const result = await runRenderedReview(siteFiles(), { driver });
    expect(result.status).toBe("failed");
    expect(openedAt).toEqual([390]);
    if (result.status === "failed") {
      const details = result.problems.map((problem) => problem.detail).join("\n");
      expect(details).toContain("no usable navigation");
      expect(details).toContain("desktop width");
      expect(details).not.toContain("after activating");
    }
  });
});

/** A scripted driver whose pages implement the entry-dialog
 * seam with a fixed outcome: the harness plumbing (evidence
 * flags, judgment mapping, fail-closed status) is what these
 * tests prove; the browser-side detection is proven against a
 * real Chromium below. */
function gateDriver(dialog: { present: boolean; dismissed: boolean }): RenderedBrowserDriver {
  return {
    async launch() {
      return {
        async newPage() {
          const page: RenderedBrowserPage = {
            async load() {},
            async measure() {
              return {
                images: [{ src: "/assets/hero.webp", loaded: true }],
                externalImagesSkipped: 0,
                horizontalOverflowPx: 0,
                pageErrors: [],
                consoleErrors: [],
                failedLocalRequests: [],
              };
            },
            async measureNav() {
              return cleanNav();
            },
            async openMenuAndMeasureNav() {
              return { ...cleanNav(), menuActivated: true };
            },
            async clickAnchorAndVerify() {
              return {
                verified: true,
                target: { targetFound: true, visibleFraction: 1, obscured: false, settleMs: 0 },
              };
            },
            async dismissVisitorEntryDialog() {
              return dialog;
            },
            async close() {},
          };
          return page;
        },
        async close() {},
      };
    },
  };
}

describe("rendered review harness (visitor-entry dialog, scripted driver)", () => {
  it("a safely dismissed entry dialog leaves the review passed, with the dismissal in the evidence and the observations", async () => {
    const result = await runRenderedReview(siteFiles(), {
      driver: gateDriver({ present: true, dismissed: true }),
    });
    expect(result.status).toBe("passed");
    expect(result.evidence).toHaveLength(2);
    expect(result.evidence.every((item) => item.nav.visitorEntryDialog === "dismissed")).toBe(
      true,
    );
    if (result.status === "passed")
      expect(result.observations?.join("\n")).toContain("visitor-entry dialog");
  });

  it("no entry dialog leaves the evidence exactly as before (no flag, no observation)", async () => {
    const result = await runRenderedReview(siteFiles(), {
      driver: gateDriver({ present: false, dismissed: false }),
    });
    expect(result.status).toBe("passed");
    expect(result.evidence.every((item) => item.nav.visitorEntryDialog === undefined)).toBe(true);
    if (result.status === "passed")
      expect(result.observations?.join("\n") ?? "").not.toContain("visitor-entry dialog");
  });

  it("an entry dialog that cannot be safely dismissed makes the review incomplete, naming the gate — never unavailable, never a content failure", async () => {
    const result = await runRenderedReview(siteFiles(), {
      driver: gateDriver({ present: true, dismissed: false }),
    });
    expect(result.status).toBe("incomplete");
    if (result.status === "incomplete") {
      expect(result.reason).toContain("visitor-entry dialog");
      expect(result.reason).toContain("could not safely dismiss");
      expect(result.problems).toHaveLength(2);
      expect(
        result.problems.every((problem) => problem.detail.includes("visitor-entry dialog")),
      ).toBe(true);
      expect(result.evidence.every((item) => item.nav.visitorEntryDialog === "blocked")).toBe(
        true,
      );
      // Nothing behind the gate was judged: no images, no nav
      // items, no findings about a page the review never reached.
      expect(result.evidence.every((item) => item.images.length === 0)).toBe(true);
      expect(result.evidence.every((item) => item.nav.items.length === 0)).toBe(true);
    }
  });
});

describe("bridge review integration (scripted rendered review)", () => {
  const owner = {
    tenant: "tenant-a",
    owner: "owner-a",
    conversation: "session_1797369223246",
    run: "run-ws13",
  };

  async function withDb(run: (file: string) => Promise<void>) {
    const root = mkdtempSync(join(tmpdir(), "orba-ws13-"));
    try {
      await run(join(root, "state.sqlite"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  async function runReview(
    file: string,
    renderedReview?: (
      files: ReadonlyMap<string, Uint8Array>,
      signal: AbortSignal,
    ) => Promise<RenderedReviewResult>,
  ) {
    const dispatch = startProjectDispatch(file, { ...owner, request: "dispatch-1" });
    dispatch.running();
    dispatch.finish("completed", 0);
    process.env.ORBA_PROJECT_WORKER_STATE_DB = file;
    try {
      return await reviewBridgeProjectAfterRun({
        tenantId: owner.tenant,
        userId: owner.owner,
        conversationId: owner.conversation,
        runId: owner.run,
        before: null,
        preferredDispatch: null,
        signal: new AbortController().signal,
        deps: {
          fetchCheckpoint: (async () => "dispatch-1") as never,
          fetchSnapshot: (async () => ({ files: siteFiles() })) as never,
          settlePollMs: 10,
          settleTimeoutMs: 500,
          ...(renderedReview ? { renderedReview } : {}),
        },
      });
    } finally {
      delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
    }
  }

  it("publishes and reviews as before when the rendered review is not enabled", async () => {
    await withDb(async (file) => {
      const result = await runReview(file);
      expect(result.outcome).toBe("reviewed");
    });
  });

  it("publishes when the rendered review passes", async () => {
    await withDb(async (file) => {
      const result = await runReview(file, async () => ({
        status: "passed",
        problems: [],
        evidence: [],
      }));
      expect(result.outcome).toBe("reviewed");
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions).toHaveLength(1);
    });
  });

  it("refuses publication with a repairable rendered-review refusal when the browser finds the defect", async () => {
    await withDb(async (file) => {
      const result = await runReview(file, async () => ({
        status: "failed",
        problems: [
          {
            file: entry,
            detail:
              "Rendered review: the mobile menu at phone width (390px) does not open a usable navigation.",
          },
        ],
        evidence: [],
      }));
      expect(result.outcome.startsWith("error:")).toBe(true);
      expect(result.refusalClass).toBe("rendered-review");
      expect(result.refusalCategory).toBe("T");
      expect(result.problems.join("\n")).toContain("mobile menu");
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions).toHaveLength(0);
    });
  });

  it("refuses publication as verification-incomplete (integrity, not a repair item) when the review cannot verify the site", async () => {
    await withDb(async (file) => {
      const result = await runReview(file, async () => ({
        status: "incomplete",
        problems: [
          {
            file: entry,
            detail:
              "Rendered review: the navigation at phone width (390px) could not be verified — a navigation control is visibly present, but it is not an element the review can identify or activate.",
          },
        ],
        evidence: [],
        reason:
          "Rendered review: the navigation at phone width (390px) could not be verified — a navigation control is visibly present, but it is not an element the review can identify or activate.",
      }));
      expect(result.outcome.startsWith("error:")).toBe(true);
      expect(result.refusalClass).toBe("integrity");
      expect(result.refusalCategory).toBe("I");
      expect(result.reason).toContain("could not verify the site");
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions).toHaveLength(0);
    });
  });

  it("fails closed with an infrastructure refusal when the rendered review cannot run", async () => {
    await withDb(async (file) => {
      const result = await runReview(file, async () => ({
        status: "unavailable",
        problems: [],
        evidence: [],
        reason: "no browser could be launched (missing binary)",
      }));
      expect(result.outcome.startsWith("error:")).toBe(true);
      expect(result.refusalClass).toBe("integrity");
      expect(result.refusalCategory).toBe("I");
      expect(result.reason).toContain("could not run");
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions).toHaveLength(0);
    });
  });
});

/** Locate a launchable Chromium in this environment: the review's
 * own override first, then the Chrome-for-Testing build the
 * puppeteer cache carries. The meta-chromium build is deliberately
 * NOT a candidate — it is policy-locked to the harness and refuses
 * automation launches. */
function discoverChromium(): string | undefined {
  const fromEnv = process.env.ORBA_RENDERED_REVIEW_CHROMIUM_PATH;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const cache = join(homedir(), ".cache", "puppeteer", "chrome");
  if (existsSync(cache)) {
    for (const build of readdirSync(cache).sort().reverse()) {
      const candidate = join(cache, build, "chrome-linux64", "chrome");
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

const passingSiteCss = `
body{margin:0;font-family:sans-serif}
.site-header{position:sticky;top:0;background:#fff;display:flex;gap:16px;align-items:center;padding:12px 16px}
.nav{display:flex;gap:16px}
.menu-btn{display:none}
.hero img{width:100%;max-width:600px}
@media (max-width:700px){
  .menu-btn{display:block}
  .nav{position:fixed;inset:0;background:#123;color:#fff;flex-direction:column;padding:80px 24px;visibility:hidden;opacity:0}
  body.menu-open .nav{visibility:visible;opacity:1}
  .nav a{color:#fff;font-size:24px}
}`;

const passingSiteJs = `
var btn = document.querySelector('.menu-btn');
btn.addEventListener('click', function () {
  var open = document.body.classList.toggle('menu-open');
  btn.setAttribute('aria-expanded', String(open));
});
document.querySelectorAll('.nav a').forEach(function (a) {
  a.addEventListener('click', function () { document.body.classList.remove('menu-open'); });
});`;

const passingSite = (): Map<string, Uint8Array> =>
  new Map<string, Uint8Array>([
    [
      "index.html",
      Buffer.from(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Passing</title><link rel="stylesheet" href="styles.css"></head>
<body><header class="site-header"><span class="brand">Passing</span>
<nav class="nav" id="nav"><a href="#lessons">Lessons</a><a href="#faq">FAQ</a></nav>
<button class="menu-btn" type="button" aria-expanded="false" aria-controls="nav" aria-label="Menu">Menu</button></header>
<main>
<section class="hero"><h1>Passing site</h1><img src="assets/hero.png" alt="Hero"></section>
<section id="lessons" style="min-height:120vh"><h2>Lessons</h2><img src="assets/hero.png" alt="Lesson"></section>
<section id="faq" style="min-height:60vh"><h2>FAQ</h2></section>
</main><script src="main.js"></script></body></html>`),
    ],
    ["styles.css", Buffer.from(passingSiteCss)],
    ["main.js", Buffer.from(passingSiteJs)],
    ["assets/hero.png", tinyPng],
  ]);

const collapsedMenuSite = (): Map<string, Uint8Array> =>
  new Map<string, Uint8Array>([
    [
      "index.html",
      Buffer.from(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Collapsed</title><link rel="stylesheet" href="styles.css"></head>
<body><header class="header">
<nav class="nav" id="nav"><a href="#leistungen">Leistungen</a><a href="#faq">FAQ</a></nav>
<button class="menu-btn" type="button" aria-expanded="false" aria-controls="nav" aria-label="Menü öffnen">Menu</button>
</header>
<main>
<section id="leistungen" style="min-height:120vh"><h2>Leistungen</h2></section>
<section id="faq" style="min-height:60vh"><h2>FAQ</h2></section>
</main><script src="main.js"></script></body></html>`),
    ],
    [
      "styles.css",
      Buffer.from(`
body{margin:0;font-family:sans-serif}
.header{position:sticky;top:0;z-index:50;background:rgba(251,249,245,.86);backdrop-filter:saturate(1.4) blur(14px);-webkit-backdrop-filter:saturate(1.4) blur(14px);display:flex;align-items:center;min-height:68px;padding:0 16px}
.nav{display:flex;gap:16px}
.menu-btn{display:none}
@media (max-width:820px){
  .menu-btn{display:block}
  .nav{position:fixed;inset:68px 0 0 0;flex-direction:column;background:#fbf9f5;overflow-y:auto;visibility:hidden;opacity:0}
  body.menu-open .nav{visibility:visible;opacity:1}
}`),
    ],
    [
      "main.js",
      Buffer.from(`
var btn = document.querySelector('.menu-btn');
btn.addEventListener('click', function () {
  var open = document.body.classList.toggle('menu-open');
  btn.setAttribute('aria-expanded', String(open));
});`),
    ],
  ]);

/** The Attempt 18 build 5 shape (Viña Altamira): a fixed header
 * that auto-hides on scroll-down — the mainstream pattern the
 * diagnosis retrieved from the refused snapshot. Its scroll
 * handler hides the header (top: -66px) once the visitor scrolls
 * down past 500px, and reveals it again on any upward scroll.
 * The menu button lives inside the header, so in the scrolled
 * state the button sits entirely above the viewport, where no
 * click can reach a fixed element. The site itself is sound:
 * with the header visible the menu opens and works. */
const hideOnScrollSite = (): Map<string, Uint8Array> =>
  new Map<string, Uint8Array>([
    [
      "index.html",
      Buffer.from(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>HideOnScroll</title><link rel="stylesheet" href="styles.css"></head>
<body><header class="site-header"><span class="brand">HideOnScroll</span>
<nav class="nav" id="nav"><a href="#lessons">Lessons</a><a href="#faq">FAQ</a></nav>
<button class="menu-btn" type="button" aria-expanded="false" aria-controls="nav" aria-label="Menu">Menu</button></header>
<main>
<section class="hero"><h1>Hide-on-scroll site</h1><img src="assets/hero.png" alt="Hero"></section>
<section id="lessons" style="min-height:120vh"><h2>Lessons</h2><img src="assets/hero.png" alt="Lesson"></section>
<section id="faq" style="min-height:60vh"><h2>FAQ</h2></section>
</main><script src="main.js"></script></body></html>`),
    ],
    [
      "styles.css",
      Buffer.from(`
body{margin:0;font-family:sans-serif;padding-top:64px}
.site-header{position:fixed;top:0;left:0;right:0;height:64px;z-index:50;background:#fff;display:flex;gap:16px;align-items:center;padding:0 16px;transition:top .25s ease}
.site-header.is-hidden{top:-66px}
.nav{display:flex;gap:16px}
.menu-btn{display:none}
.hero img{width:100%;max-width:600px}
@media (max-width:700px){
  .menu-btn{display:block}
  .nav{position:fixed;inset:0;background:#123;color:#fff;flex-direction:column;padding:80px 24px;visibility:hidden;opacity:0}
  body.menu-open .nav{visibility:visible;opacity:1}
  .nav a{color:#fff;font-size:24px}
}`),
    ],
    [
      "main.js",
      Buffer.from(`
var header = document.querySelector('.site-header');
var btn = document.querySelector('.menu-btn');
var lastY = window.scrollY;
window.addEventListener('scroll', function () {
  var y = window.scrollY;
  header.classList.toggle('is-hidden', !document.body.classList.contains('menu-open') && y > 500 && y > lastY + 4);
  lastY = y;
}, { passive: true });
btn.addEventListener('click', function () {
  var open = document.body.classList.toggle('menu-open');
  btn.setAttribute('aria-expanded', String(open));
});
document.querySelectorAll('.nav a').forEach(function (a) {
  a.addEventListener('click', function () { document.body.classList.remove('menu-open'); });
});`),
    ],
    ["assets/hero.png", tinyPng],
  ]);

describe("rendered review with a real browser (synthetic sites)", () => {
  const executablePath = discoverChromium();
  let browserAvailable = false;
  beforeAll(async () => {
    if (!executablePath) return;
    const probe = await runRenderedReview(passingSite(), {
      driver: createPlaywrightDriver({ executablePath }),
      budgetMs: 120_000,
    });
    browserAvailable = probe.status !== "unavailable";
  }, 180_000);

  it(
    "passes a site whose menu, images and anchors work rendered",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(passingSite(), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      expect(result.status).toBe("passed");
      expect(result.evidence).toHaveLength(2);
      const phone = result.evidence.find((item) => item.viewport === "phone");
      expect(phone?.nav.clickedHref).toBe("#lessons");
      expect(phone?.nav.scrollVerified).toBe(true);
    },
  );

  it(
    "opens the menu of a hide-on-scroll header whose button leaves the viewport in the scrolled state (Attempt 18 build 5 shape)",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(hideOnScrollSite(), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      expect(
        result.status,
        result.status === "unavailable" ? result.reason : "",
      ).toBe("passed");
      expect(result.evidence).toHaveLength(2);
      const phone = result.evidence.find((item) => item.viewport === "phone");
      expect(phone?.nav.menuButtonFound).toBe(true);
      expect(phone?.nav.navVisible).toBe(true);
      expect(phone?.nav.clickedHref).toBe("#lessons");
      expect(phone?.nav.scrollVerified).toBe(true);
    },
  );

  it(
    "regression pin: a header that stays visible in the scrolled state is measured exactly as before",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(passingSite(), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      expect(result.status).toBe("passed");
      expect(result.evidence).toHaveLength(2);
      const phone = result.evidence.find((item) => item.viewport === "phone");
      expect(phone?.nav.menuButtonFound).toBe(true);
      expect(phone?.nav.navVisible).toBe(true);
      expect(phone?.nav.items.length).toBeGreaterThan(0);
      expect(phone?.nav.items.every((item) => item.visible && item.clickable)).toBe(true);
      expect(phone?.nav.clickedHref).toBe("#lessons");
      expect(phone?.nav.scrollVerified).toBe(true);
    },
  );

  it(
    "fails the collapsed-menu composition in a real browser",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(collapsedMenuSite(), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      expect(result.status).toBe("failed");
      if (result.status === "failed") {
        const details = result.problems.map((problem) => problem.detail).join("\n");
        expect(details).toContain("mobile menu");
      }
    },
  );

  it(
    "F2: passes a site whose image recovers through an onerror fallback, and records the tolerated 404",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const files = passingSite();
      files.set(
        "index.html",
        Buffer.from(
          new TextDecoder()
            .decode(files.get("index.html")!)
            .replace(
              '<img src="assets/hero.png" alt="Hero">',
              '<img src="assets/hero-first.png" onerror="this.onerror=null;this.src=\'assets/hero.png\'" alt="Hero">',
            ),
        ),
      );
      const result = await runRenderedReview(files, {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      expect(result.status).toBe("passed");
      if (result.status === "passed") {
        const observations = result.observations?.join("\n") ?? "";
        expect(observations).toContain("/assets/hero-first.png");
        expect(observations).toContain("Not held against the site");
      }
      const phone = result.evidence.find((item) => item.viewport === "phone");
      expect(phone?.images.every((image) => image.loaded)).toBe(true);
      expect(
        phone?.failedLocalRequests.some((failed) => failed.url === "/assets/hero-first.png"),
      ).toBe(true);
    },
  );

  it(
    "F3: passes an anchor whose short end-of-page target can never reach the viewport's upper half",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const files = new Map<string, Uint8Array>([
        [
          "index.html",
          Buffer.from(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>End anchor</title><link rel="stylesheet" href="styles.css"></head>
<body><header class="site-header"><span class="brand">EndAnchor</span>
<nav class="nav" id="nav"><a href="#end">Contact</a></nav>
<button class="menu-btn" type="button" aria-expanded="false" aria-controls="nav" aria-label="Menu">Menu</button></header>
<main>
<div style="height:120vh"><h1>A long page</h1><img src="assets/hero.png" alt="Hero"></div>
<section id="end" style="height:30vh"><h2>Contact</h2><p>Write to us.</p></section>
<footer style="height:10vh">End</footer>
</main><script src="main.js"></script></body></html>`),
        ],
        ["styles.css", Buffer.from(passingSiteCss)],
        ["main.js", Buffer.from(passingSiteJs)],
        ["assets/hero.png", tinyPng],
      ]);
      const result = await runRenderedReview(files, {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      expect(result.status).toBe("passed");
      const phone = result.evidence.find((item) => item.viewport === "phone");
      expect(phone?.nav.clickedHref).toBe("#end");
      expect(phone?.nav.scrollVerified).toBe(true);
      expect(phone?.nav.anchorTarget?.visibleFraction).toBeGreaterThanOrEqual(0.5);
    },
  );

  it(
    "F4: a working hamburger built as a plain clickable div is incomplete, not passed and not a functional failure",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const files = new Map<string, Uint8Array>([
        [
          "index.html",
          Buffer.from(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Div burger</title><link rel="stylesheet" href="styles.css"></head>
<body><header class="site-header"><span class="brand">DivBurger</span>
<nav class="nav" id="nav"><a href="#lessons">Lessons</a><a href="#faq">FAQ</a></nav>
<div class="burger" onclick="document.body.classList.toggle('menu-open')">&#9776;</div></header>
<main>
<section class="hero"><h1>Div burger site</h1><img src="assets/hero.png" alt="Hero"></section>
<section id="lessons" style="min-height:120vh"><h2>Lessons</h2></section>
<section id="faq" style="min-height:60vh"><h2>FAQ</h2></section>
</main></body></html>`),
        ],
        [
          "styles.css",
          Buffer.from(`
body{margin:0;font-family:sans-serif}
.site-header{position:sticky;top:0;background:#fff;display:flex;gap:16px;align-items:center;padding:12px 16px}
.nav{display:flex;gap:16px}
.burger{display:none;font-size:24px;cursor:pointer}
.hero img{width:100%;max-width:600px}
@media (max-width:700px){
  .burger{display:block}
  .nav{position:fixed;inset:0;background:#123;color:#fff;flex-direction:column;padding:80px 24px;visibility:hidden;opacity:0}
  body.menu-open .nav{visibility:visible;opacity:1}
  .nav a{color:#fff;font-size:24px}
}`),
        ],
        ["assets/hero.png", tinyPng],
      ]);
      const result = await runRenderedReview(files, {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      expect(result.status).toBe("incomplete");
      if (result.status === "incomplete") {
        expect(result.reason).toContain("could not be verified");
        const phone = result.evidence.find((item) => item.viewport === "phone");
        expect(phone?.nav.menuControlUnidentified).toBe(true);
        expect(phone?.nav.accessibilityObservations?.join("\n")).toContain(
          "accessibility observation",
        );
      }
    },
  );

  it("fails a site whose image 404s and whose script throws", { timeout: 240_000 }, async (ctx) => {
    if (!browserAvailable) return ctx.skip();
    const files = passingSite();
    files.set(
      "index.html",
      Buffer.from(
        new TextDecoder()
          .decode(files.get("index.html")!)
          .replace('src="assets/hero.png"', 'src="assets/missing.png"'),
      ),
    );
    files.set("main.js", Buffer.from("throw new Error('boom');"));
    const result = await runRenderedReview(files, {
      driver: createPlaywrightDriver({ executablePath: executablePath! }),
      budgetMs: 120_000,
    });
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      const details = result.problems.map((problem) => problem.detail).join("\n");
      expect(details).toContain("does not load in a real browser");
      expect(details).toContain("uncaught JavaScript error");
    }
  });
});

/** The Attempt 18 build 5 blocker-2 shape (Viña Altamira): a
 * modal age gate — fixed, inset 0, above everything — that a
 * fresh browser context always shows (the review's contexts are
 * always fresh, so a gate keyed on local storage is always up).
 * The gate scroll-locks the body while it is up. Behind it sits
 * the verified passing site. The gate markup and script mirror
 * the refused snapshot: a `role="dialog"`/`aria-modal` overlay,
 * unhidden by script when no confirmation is stored. */
const gateCss = `
.age-gate{position:fixed;inset:0;z-index:300;background:rgba(24,18,8,.94);display:flex;align-items:center;justify-content:center}
.age-gate[hidden]{display:none}
.age-gate-card{background:#fff;color:#111;padding:32px;max-width:420px;text-align:center}
body.gate-locked{overflow:hidden}`;

const gateShowScript = `
var gate = document.getElementById('age-gate');
if (localStorage.getItem('va-age') !== 'yes') {
  gate.hidden = false;
  document.body.classList.add('gate-locked');
}
function dismissGate() {
  localStorage.setItem('va-age', 'yes');
  gate.hidden = true;
  document.body.classList.remove('gate-locked');
}`;

function gatedSite(gateMarkup: string, gateScript: string): Map<string, Uint8Array> {
  return new Map<string, Uint8Array>([
    [
      "index.html",
      Buffer.from(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Gated</title><link rel="stylesheet" href="styles.css"></head>
<body><header class="site-header"><span class="brand">Gated</span>
<nav class="nav" id="nav"><a href="#lessons">Lessons</a><a href="#faq">FAQ</a></nav>
<button class="menu-btn" type="button" aria-expanded="false" aria-controls="nav" aria-label="Menu">Menu</button></header>
<main>
<section class="hero"><h1>Gated site</h1><img src="assets/hero.png" alt="Hero"></section>
<section id="lessons" style="min-height:120vh"><h2>Lessons</h2><img src="assets/hero.png" alt="Lesson"></section>
<section id="faq" style="min-height:60vh"><h2>FAQ</h2></section>
</main>${gateMarkup}
<script src="main.js"></script></body></html>`),
    ],
    ["styles.css", Buffer.from(passingSiteCss + gateCss)],
    ["main.js", Buffer.from(`${passingSiteJs}\n${gateShowScript}\n${gateScript}`)],
    ["assets/hero.png", tinyPng],
  ]);
}

/** The dismissible age gate: one affirmative entry control and
 * one exit link (an external anchor — never an entry control). */
const ageGateSite = (): Map<string, Uint8Array> =>
  gatedSite(
    `
<div class="age-gate" id="age-gate" role="dialog" aria-modal="true" aria-labelledby="age-gate-title" hidden>
  <div class="age-gate-card">
    <h2 id="age-gate-title">Before you enter the vineyard</h2>
    <p>Please confirm you are of legal drinking age in your country of residence.</p>
    <button class="age-yes" type="button">Yes, I am 21 or older — Enter</button>
    <p><a class="age-no" href="https://example.org/">No — take me somewhere else</a></p>
  </div>
</div>`,
    `
document.querySelector('.age-yes').addEventListener('click', dismissGate);`,
  );

/** A gate whose only controls are transactional. Either control
 * WOULD dismiss the gate if activated — so an incomplete verdict
 * is direct evidence the review activated neither. */
const paywallGateSite = (): Map<string, Uint8Array> =>
  gatedSite(
    `
<div class="age-gate" id="age-gate" role="dialog" aria-modal="true" aria-labelledby="age-gate-title" hidden>
  <div class="age-gate-card">
    <h2 id="age-gate-title">Members only</h2>
    <p>Choose how to enter.</p>
    <button class="gate-pay" type="button">Pay $9.99 to enter</button>
    <button class="gate-sub" type="button">Subscribe for access</button>
  </div>
</div>`,
    `
document.querySelector('.gate-pay').addEventListener('click', dismissGate);
document.querySelector('.gate-sub').addEventListener('click', dismissGate);`,
  );

/** A gate with two equally affirmative entry controls: which
 * one a visitor "means" is ambiguous, so the review must not
 * activate either. Either WOULD dismiss the gate if clicked. */
const ambiguousGateSite = (): Map<string, Uint8Array> =>
  gatedSite(
    `
<div class="age-gate" id="age-gate" role="dialog" aria-modal="true" aria-labelledby="age-gate-title" hidden>
  <div class="age-gate-card">
    <h2 id="age-gate-title">Welcome</h2>
    <p>How would you like to proceed?</p>
    <button class="gate-a" type="button">Enter</button>
    <button class="gate-b" type="button">Continue</button>
  </div>
</div>`,
    `
document.querySelector('.gate-a').addEventListener('click', dismissGate);
document.querySelector('.gate-b').addEventListener('click', dismissGate);`,
  );

/** A gate whose single "affirmative" is transactional in
 * disguise: the age wording is there, but the action is a
 * payment. It WOULD dismiss the gate if clicked — the review
 * must refuse the click, not the site. */
const disguisedUnsafeGateSite = (): Map<string, Uint8Array> =>
  gatedSite(
    `
<div class="age-gate" id="age-gate" role="dialog" aria-modal="true" aria-labelledby="age-gate-title" hidden>
  <div class="age-gate-card">
    <h2 id="age-gate-title">Before you enter the vineyard</h2>
    <p>Please confirm you are of legal drinking age.</p>
    <button class="gate-yes" type="button">Yes, I am 21 — pay $5 to enter</button>
  </div>
</div>`,
    `
document.querySelector('.gate-yes').addEventListener('click', dismissGate);`,
  );

describe("rendered review with a real browser (visitor-entry gates)", () => {
  const executablePath = discoverChromium();
  let browserAvailable = false;
  beforeAll(async () => {
    if (!executablePath) return;
    const probe = await runRenderedReview(passingSite(), {
      driver: createPlaywrightDriver({ executablePath }),
      budgetMs: 120_000,
    });
    browserAvailable = probe.status !== "unavailable";
  }, 180_000);

  it(
    "passes a site behind a dismissible age gate, dismissing it as a first-time visitor (Attempt 18 build 5 blocker 2)",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(ageGateSite(), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      expect(
        result.status,
        result.status === "unavailable" ? result.reason : "",
      ).toBe("passed");
      expect(result.evidence).toHaveLength(2);
      for (const viewport of result.evidence)
        expect(viewport.nav.visitorEntryDialog).toBe("dismissed");
      if (result.status === "passed")
        expect(result.observations?.join("\n")).toContain("visitor-entry dialog");
      // The checks behind the gate really ran: the phone menu
      // opened and its anchor scrolled, at both widths the nav
      // was exercised.
      const phone = result.evidence.find((item) => item.viewport === "phone");
      expect(phone?.nav.menuButtonFound).toBe(true);
      expect(phone?.nav.navVisible).toBe(true);
      expect(phone?.nav.clickedHref).toBe("#lessons");
      expect(phone?.nav.scrollVerified).toBe(true);
    },
  );

  it(
    "a gate whose only controls are payment or subscription actions is verification-incomplete, and neither is activated",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(paywallGateSite(), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      // Both controls would dismiss the gate and the site behind
      // it passes cleanly, so any verdict other than incomplete
      // would mean a transactional control was activated.
      expect(result.status).toBe("incomplete");
      if (result.status === "incomplete") {
        expect(result.reason).toContain("visitor-entry dialog");
        expect(result.reason).toContain("could not safely dismiss");
        for (const viewport of result.evidence)
          expect(viewport.nav.visitorEntryDialog).toBe("blocked");
      }
    },
  );

  it(
    "a gate with two affirmative entry controls is ambiguous and is not clicked through",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(ambiguousGateSite(), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      expect(result.status).toBe("incomplete");
      if (result.status === "incomplete") {
        expect(result.reason).toContain("visitor-entry dialog");
        for (const viewport of result.evidence)
          expect(viewport.nav.visitorEntryDialog).toBe("blocked");
      }
    },
  );

  it(
    "a gate whose affirmative control is a disguised payment is never clicked",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(disguisedUnsafeGateSite(), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      // The disguised control would dismiss the gate and pass
      // the site; incomplete proves the payment wording vetoed
      // the click.
      expect(result.status).toBe("incomplete");
      if (result.status === "incomplete") {
        expect(result.reason).toContain("visitor-entry dialog");
        for (const viewport of result.evidence)
          expect(viewport.nav.visitorEntryDialog).toBe("blocked");
      }
    },
  );
});

/** Cycle 149 shapes: the reviewer's desktop navigation
 * judgment. The refused Nordlys build (Attempt 21 build 9)
 * carried BOTH a visible inline desktop nav and a menu button
 * whose aria-controls target is a by-design-closed overlay;
 * the reviewer judged the closed overlay and refused a working
 * site, in wording that claimed an activation the desktop path
 * never performed. The fixtures below pin the corrected
 * judgment from both sides: the visible navigation is judged
 * when one exists, a desktop menu is genuinely opened when the
 * navigation lives only behind its control, and a menu that
 * opens nothing — or a navigation that never opens at all —
 * still refuses, with wording that matches what was done. */
const overlayNavCss = `
body{margin:0;font-family:sans-serif}
.site-header{position:sticky;top:0;z-index:60;background:#fff;display:flex;gap:16px;align-items:center;padding:12px 16px}
.overlay{position:fixed;inset:0;z-index:50;background:#123;color:#fff;padding:90px 24px;visibility:hidden;opacity:0;transition:opacity .2s ease}
body.menu-open .overlay{visibility:visible;opacity:1}
.overlay nav{display:flex;flex-direction:column;gap:12px}
.overlay a{color:#fff;font-size:24px}
.hero img{width:100%;max-width:600px}`;

/** A site whose ONLY navigation is an overlay behind a menu
 * control, at every width. The script decides whether the
 * control actually opens it. */
function overlayNavSite(script: string): Map<string, Uint8Array> {
  return new Map<string, Uint8Array>([
    [
      "index.html",
      Buffer.from(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>OverlayNav</title><link rel="stylesheet" href="styles.css"></head>
<body><header class="site-header"><span class="brand">OverlayNav</span>
<button class="menu-btn" type="button" aria-expanded="false" aria-controls="overlayNav" aria-label="Menu">Menu</button></header>
<div class="overlay" id="overlayNav"><nav aria-label="Site"><a href="#lessons">Lessons</a><a href="#faq">FAQ</a></nav></div>
<main>
<section class="hero"><h1>Overlay nav site</h1><img src="assets/hero.png" alt="Hero"></section>
<section id="lessons" style="min-height:120vh"><h2>Lessons</h2></section>
<section id="faq" style="min-height:60vh"><h2>FAQ</h2></section>
</main><script src="main.js"></script></body></html>`),
    ],
    ["styles.css", Buffer.from(overlayNavCss)],
    ["main.js", Buffer.from(script)],
    ["assets/hero.png", tinyPng],
  ]);
}

const workingOverlayScript = `
var btn = document.querySelector('.menu-btn');
btn.addEventListener('click', function () {
  var open = document.body.classList.toggle('menu-open');
  btn.setAttribute('aria-expanded', String(open));
});
document.querySelectorAll('.overlay a').forEach(function (a) {
  a.addEventListener('click', function () { document.body.classList.remove('menu-open'); });
});`;

/** The broken-menu shape: the control is real and clickable,
 * but its handler toggles a class no stylesheet rule answers
 * to, so the overlay never becomes visible. */
const brokenOverlayScript = `
var btn = document.querySelector('.menu-btn');
btn.addEventListener('click', function () {
  var open = document.body.classList.toggle('nav-open');
  btn.setAttribute('aria-expanded', String(open));
});`;

/** A site whose only navigation is a permanently closed
 * overlay and which offers no menu control at all. */
const closedOverlaySite = (): Map<string, Uint8Array> =>
  new Map<string, Uint8Array>([
    [
      "index.html",
      Buffer.from(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>ClosedOverlay</title><link rel="stylesheet" href="styles.css"></head>
<body><header class="site-header"><span class="brand">ClosedOverlay</span></header>
<div class="overlay" id="overlayNav" aria-hidden="true"><nav aria-label="Site"><a href="#lessons">Lessons</a><a href="#faq">FAQ</a></nav></div>
<main>
<section class="hero"><h1>Closed overlay site</h1><img src="assets/hero.png" alt="Hero"></section>
<section id="lessons" style="min-height:120vh"><h2>Lessons</h2></section>
<section id="faq" style="min-height:60vh"><h2>FAQ</h2></section>
</main></body></html>`),
    ],
    ["styles.css", Buffer.from(overlayNavCss)],
    ["assets/hero.png", tinyPng],
  ]);

/** QA cycle 149 regression shape 1 ("visiblenoclick"): a
 * visible inline nav AND a menu control opening an overlay
 * with DIFFERENT hrefs, the control's click hiding the inline
 * nav. The as-loaded probe and the post-activation measurement
 * legitimately judge different containers here — the probe the
 * inline nav, the measurement the opened panel — which is
 * exactly the divergent-selection shape the stale-tag defect
 * needed: with two containers carrying the nav marker, the
 * anchor step searched the inline nav for a panel href and
 * reported a section missing that exists. */
const visibleNavOverlayCss = `
body{margin:0;font-family:sans-serif}
.site-header{position:sticky;top:0;z-index:60;background:#fff;display:flex;gap:16px;align-items:center;padding:12px 16px}
.inline-nav{display:flex;gap:12px}
body.menu-open .inline-nav{display:none}
.overlay{position:fixed;inset:0;z-index:50;background:#123;color:#fff;padding:90px 24px;visibility:hidden;opacity:0;transition:opacity .2s ease}
body.menu-open .overlay{visibility:visible;opacity:1}
.overlay nav{display:flex;flex-direction:column;gap:12px}
.overlay a{color:#fff;font-size:24px}
.hero img{width:100%;max-width:600px}`;

const visibleNavOverlaySite = (): Map<string, Uint8Array> =>
  new Map<string, Uint8Array>([
    [
      "index.html",
      Buffer.from(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>VisibleNavOverlay</title><link rel="stylesheet" href="styles.css"></head>
<body><header class="site-header"><span class="brand">VisibleNav</span>
<nav class="inline-nav" aria-label="Site"><a href="#a1">A one</a><a href="#a2">A two</a><a href="#a3">A three</a></nav>
<button class="menu-btn" type="button" aria-expanded="false" aria-controls="overlayNav" aria-label="Menu">Menu</button></header>
<div class="overlay" id="overlayNav"><nav aria-label="Menu"><a href="#z1">Z one</a><a href="#z2">Z two</a></nav></div>
<main>
<section class="hero"><h1>Visible nav + overlay site</h1><img src="assets/hero.png" alt="Hero"></section>
<section id="a1" style="min-height:120vh"><h2>A one</h2></section>
<section id="a2" style="min-height:60vh"><h2>A two</h2></section>
<section id="a3" style="min-height:60vh"><h2>A three</h2></section>
<section id="z1" style="min-height:120vh"><h2>Z one</h2></section>
<section id="z2" style="min-height:60vh"><h2>Z two</h2></section>
</main><script src="main.js"></script></body></html>`),
    ],
    ["styles.css", Buffer.from(visibleNavOverlayCss)],
    ["main.js", Buffer.from(workingOverlayScript)],
    ["assets/hero.png", tinyPng],
  ]);

/** QA cycle 149 regression shape 2 ("itemless"): a VISIBLE
 * nav container whose only anchors sit inside an aria-hidden
 * subtree — visible container, zero qualifying items — plus a
 * working control opening a real panel whose links share the
 * container's hrefs. This is the widened-trigger shape of
 * change (b): the as-loaded evidence is unusable (zero items),
 * so both widths activate. With a stale nav marker the anchor
 * step found the panel's first href inside the aria-hidden
 * container — by then covered by the opened fixed panel (the
 * panel layers above the static header here) — and its click
 * timed out, aborting the whole review as "unavailable"
 * instead of judging the opened panel. The opened panel here
 * carries one covered item, so the judged outcome is an
 * ordinary refusal: the strictness companion QA named
 * ("itemlessbrokenopen"). */
const itemlessCss = `
body{margin:0;font-family:sans-serif}
.site-header{background:#fff;display:flex;gap:16px;align-items:center;padding:12px 16px}
.brand-nav{display:flex;gap:12px}
.overlay{position:fixed;inset:0;z-index:80;background:#123;color:#fff;padding:90px 24px;visibility:hidden;opacity:0;transition:opacity .2s ease}
body.menu-open .overlay{visibility:visible;opacity:1}
.overlay nav{display:flex;flex-direction:column;gap:12px}
.overlay a{color:#fff;font-size:24px}
.panel-badge{position:absolute;top:158px;left:0;right:0;height:44px;z-index:5;background:#c0392b;color:#fff;display:flex;align-items:center;padding:0 8px}
.hero img{width:100%;max-width:600px}`;

const itemlessSite = (): Map<string, Uint8Array> =>
  new Map<string, Uint8Array>([
    [
      "index.html",
      Buffer.from(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Itemless</title><link rel="stylesheet" href="styles.css"></head>
<body><header class="site-header"><span class="brand">Itemless</span>
<nav class="brand-nav" aria-label="Brand"><span aria-hidden="true"><a href="#s1">S one</a><a href="#s2">S two</a></span></nav>
<button class="menu-btn" type="button" aria-expanded="false" aria-controls="sitePanel" aria-label="Menu">Menu</button></header>
<div class="overlay" id="sitePanel"><nav aria-label="Site"><a href="#s1">S one</a><a href="#s2">S two</a><a href="#s3">S three</a></nav><div class="panel-badge">New</div></div>
<main>
<section class="hero"><h1>Itemless container site</h1><img src="assets/hero.png" alt="Hero"></section>
<section id="s1" style="min-height:120vh"><h2>S one</h2></section>
<section id="s2" style="min-height:60vh"><h2>S two</h2></section>
<section id="s3" style="min-height:60vh"><h2>S three</h2></section>
</main><script src="main.js"></script></body></html>`),
    ],
    ["styles.css", Buffer.from(itemlessCss)],
    ["main.js", Buffer.from(workingOverlayScript)],
    ["assets/hero.png", tinyPng],
  ]);

const B9X_DIR = join(homedir(), "workspace/orba-acceptance/a21/b9x");

function readDirectoryFiles(root: string): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      if (statSync(path).isDirectory()) walk(path, relative);
      else files.set(relative, readFileSync(path));
    }
  };
  walk(root, "");
  return files;
}

describe("rendered review with a real browser (cycle 149 desktop navigation judgment)", () => {
  const executablePath = discoverChromium();
  let browserAvailable = false;
  beforeAll(async () => {
    if (!executablePath) return;
    const probe = await runRenderedReview(passingSite(), {
      driver: createPlaywrightDriver({ executablePath }),
      budgetMs: 120_000,
    });
    browserAvailable = probe.status !== "unavailable";
  }, 180_000);

  it(
    "negative control 1: the refused Nordlys artifact (a21/b9x) passes the desktop navigation judgment — the visible inline nav is judged, not the closed overlay",
    { timeout: 300_000 },
    async (ctx) => {
      if (!browserAvailable || !existsSync(join(B9X_DIR, "index.html"))) return ctx.skip();
      const result = await runRenderedReview(readDirectoryFiles(B9X_DIR), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 180_000,
      });
      const desktop = result.evidence.find((item) => item.viewport === "desktop");
      expect(desktop?.nav.menuButtonFound).toBe(true);
      expect(desktop?.nav.navVisible).toBe(true);
      expect(desktop?.nav.items.length).toBeGreaterThan(0);
      expect(desktop?.nav.items.every((item) => item.visible && item.clickable)).toBe(true);
      // No activation was needed or performed at desktop width:
      // the navigation was usable exactly as it loaded.
      expect(desktop?.nav.menuActivated).toBeFalsy();
      const judgment = judgeViewportReview(desktop!, entry);
      expect(
        judgment.problems.filter((problem) => /navigation|menu/i.test(problem.detail)),
      ).toEqual([]);
    },
  );

  it(
    "passes a site whose only navigation lives behind a menu control, opening it at desktop width too",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(overlayNavSite(workingOverlayScript), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      expect(
        result.status,
        result.status === "unavailable" ? result.reason : "",
      ).toBe("passed");
      const desktop = result.evidence.find((item) => item.viewport === "desktop");
      // The desktop navigation was not usable as loaded; the
      // reviewer activated the control and judged the opened
      // panel — and the evidence says so.
      expect(desktop?.nav.menuActivated).toBe(true);
      expect(desktop?.nav.navVisible).toBe(true);
      expect(desktop?.nav.items.length).toBeGreaterThan(0);
    },
  );

  it(
    "negative control 2: a menu control that opens nothing still refuses, and the refusal truthfully reports the activation",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(overlayNavSite(brokenOverlayScript), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      expect(result.status).toBe("failed");
      const desktop = result.evidence.find((item) => item.viewport === "desktop");
      expect(desktop?.nav.menuActivated).toBe(true);
      expect(desktop?.nav.navVisible).toBe(false);
      if (result.status === "failed") {
        const details = result.problems.map((problem) => problem.detail).join("\n");
        expect(details).toContain("desktop width (1440px)");
        expect(details).toContain("after activating the menu control");
        expect(details).toContain("never becomes visible");
      }
    },
  );

  it(
    "negative control 3: a site whose only navigation is a closed overlay with no control still refuses, without claiming an activation",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(closedOverlaySite(), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      expect(result.status).toBe("failed");
      const desktop = result.evidence.find((item) => item.viewport === "desktop");
      expect(desktop?.nav.menuButtonFound).toBe(false);
      expect(desktop?.nav.navVisible).toBe(false);
      if (result.status === "failed") {
        const details = result.problems.map((problem) => problem.detail).join("\n");
        expect(details).toContain("no usable navigation");
        expect(details).toContain("desktop width (1440px)");
        expect(details).not.toContain("after activating");
      }
    },
  );

  it(
    "QA regression 1: phone judges the opened panel when the probe judged a different (visible) container — no false missing-section refusal",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(visibleNavOverlaySite(), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      // On the defective code the phone viewport refused this
      // site: the probe tagged the inline nav, the opened panel
      // was tagged too, and the anchor step searched the inline
      // nav for the panel's "#z1" — reporting a section missing
      // that exists, in wording claiming a click that never
      // happened. The whole site passes once the anchor step
      // addresses the container the evidence was measured on.
      expect(
        result.status,
        result.status === "unavailable" ? result.reason : "",
      ).toBe("passed");
      const phone = result.evidence.find((item) => item.viewport === "phone");
      // Phone activated the control and judged the OPENED
      // panel: its items are the panel's hrefs, and the anchor
      // verification really clicked one and saw the scroll.
      expect(phone?.nav.menuActivated).toBe(true);
      expect(phone?.nav.items.map((item) => item.href)).toEqual(["#z1", "#z2"]);
      expect(phone?.nav.clickedHref).toBe("#z1");
      expect(phone?.nav.scrollVerified).toBe(true);
      const desktop = result.evidence.find((item) => item.viewport === "desktop");
      // Desktop judged the visible inline nav exactly as it
      // loaded — no activation, the inline hrefs verified.
      expect(desktop?.nav.menuActivated).toBeFalsy();
      expect(desktop?.nav.items.map((item) => item.href)).toEqual(["#a1", "#a2", "#a3"]);
      expect(desktop?.nav.clickedHref).toBe("#a1");
      expect(desktop?.nav.scrollVerified).toBe(true);
    },
  );

  it(
    "QA regression 2: a visible-but-itemless container with a working control yields an ordinary refusal at both widths, never an aborted review",
    { timeout: 240_000 },
    async (ctx) => {
      if (!browserAvailable) return ctx.skip();
      const result = await runRenderedReview(itemlessSite(), {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 120_000,
      });
      // On the defective code this review ABORTED
      // (status "unavailable"): the anchor step found "#s1"
      // inside the stale-tagged aria-hidden container, by then
      // covered by the opened panel, and its click timed out.
      // Judged on the opened panel instead, the site's one
      // covered item is an ordinary refusal at both widths.
      expect(result.status).toBe("failed");
      const phone = result.evidence.find((item) => item.viewport === "phone");
      const desktop = result.evidence.find((item) => item.viewport === "desktop");
      // Both widths activated (phone always; desktop because
      // the as-loaded container presented zero usable items)
      // and measured the opened panel's three items.
      expect(phone?.nav.menuActivated).toBe(true);
      expect(desktop?.nav.menuActivated).toBe(true);
      expect(phone?.nav.items.map((item) => item.href)).toEqual(["#s1", "#s2", "#s3"]);
      expect(desktop?.nav.items.map((item) => item.href)).toEqual(["#s1", "#s2", "#s3"]);
      if (result.status === "failed") {
        const details = result.problems.map((problem) => problem.detail).join("\n");
        expect(details).toContain("phone width (390px)");
        expect(details).toContain("desktop width (1440px)");
        expect(details).toContain("opens, but 1 of 3 menu items are clipped or covered");
        expect(details).not.toContain("does not exist");
      }
    },
  );
});

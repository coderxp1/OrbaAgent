import { existsSync, readdirSync } from "node:fs";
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
    // items neither visible nor clickable at phone width.
    const problems = judgeViewportEvidence(
      cleanEvidence({
        nav: cleanNav({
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
              return scripted.nav ?? cleanNav();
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
              return cleanNav();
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

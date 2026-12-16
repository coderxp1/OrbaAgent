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
  createPlaywrightDriver,
  judgeViewportEvidence,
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
            async clickAnchorAndVerifyScroll() {
              return scripted.nav?.scrollVerified ?? true;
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
    [
      "styles.css",
      Buffer.from(`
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
}`),
    ],
    [
      "main.js",
      Buffer.from(`
var btn = document.querySelector('.menu-btn');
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

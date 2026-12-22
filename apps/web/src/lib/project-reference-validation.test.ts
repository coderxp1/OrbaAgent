import { describe, expect, it } from "vitest";
import {
  computeDeliverableClosure,
  extractCssReferences,
  extractHtmlPageLinks,
  extractHtmlReferences,
  formatProjectProblems,
  isBackupCopyPath,
  parseSrcsetCandidates,
  placeholderFileToken,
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
} from "./project-reference-validation";

const digest = "a".repeat(64);
const image = `assets/orba-image-${digest}.webp`;
const files = (entries: Record<string, string>) =>
  new Map(Object.entries(entries).map(([name, text]) => [name, Buffer.from(text)]));
const page = (body: string) => `<!doctype html>\n<html><head><title>t</title></head><body>${body}</body></html>`;

it("accepts the canonical assets/ reference from a root page and from a nested page", () => {
  const snapshot = files({
    "index.html": page(`<img src="${image}" alt="Hero">`),
    "pages/about.html": page(`<img src="../${image}" alt="Hero">`),
    "pages/deep/story.html": page(`<img src="../../${image}" alt="Hero">`),
    [image]: "webp-bytes",
  });
  expect(validateProjectReferences(snapshot)).toEqual([]);
});

it("resolves stylesheet url() references relative to the stylesheet", () => {
  const snapshot = files({
    "index.html": page(""),
    "css/site.css": `.hero { background: url("../${image}"); } .ext { background: url("https://cdn.example/x.png"); } .inline { background: url(data:image/png;base64,AAAA); }`,
    [image]: "webp-bytes",
  });
  expect(validateProjectReferences(snapshot)).toEqual([]);
  expect(extractCssReferences(`a{background:url( '../${image}' )}/* url("gone.png") */`)).toEqual([`../${image}`]);
});

// Regression fixture built from the recovered Form & Fold snapshot facts:
// its stylesheet set the hero background to a file the snapshot never held.
it("refuses a stylesheet background whose file is missing from the snapshot", () => {
  const snapshot = files({
    "index.html": page(`<section class="hero"><h1>Form &amp; Fold</h1></section>`),
    "style.css": `.hero { background: url('hero.jpg') center/cover no-repeat; }`,
  });
  const problems = validateProjectReferences(snapshot);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toMatchObject({ file: "style.css", reference: "hero.jpg" });
  expect(formatProjectProblems(problems)).toContain("hero.jpg");
});

it("itemizes every reference that does not resolve, with its resolved path", () => {
  const missing = `assets/orba-image-${"b".repeat(64)}.webp`;
  const snapshot = files({
    "index.html": page(`<img src="${missing}"><script src="app.js"></script>`),
    "pages/about.html": page(`<img src="orba-image-${digest}.webp">`),
  });
  const problems = validateProjectReferences(snapshot);
  expect(problems).toHaveLength(3);
  expect(problems).toContainEqual({ file: "index.html", reference: missing,
    detail: `Does not resolve to a file in the project (resolved to "${missing}").` });
  expect(problems).toContainEqual({ file: "index.html", reference: "app.js",
    detail: `Does not resolve to a file in the project (resolved to "app.js").` });
  // The bare filename that used to be the contract only resolves from the root.
  expect(problems).toContainEqual({ file: "pages/about.html", reference: `orba-image-${digest}.webp`,
    detail: `Does not resolve to a file in the project (resolved to "pages/orba-image-${digest}.webp").` });
  const formatted = formatProjectProblems(problems);
  for (const problem of problems) expect(formatted).toContain(problem.reference!);
});

it("refuses root-absolute references and references escaping the project root", () => {
  const snapshot = files({
    "index.html": page(`<img src="/${image}"><link rel="stylesheet" href="/styles.css">`),
    "pages/about.html": page(`<img src="../../../${image}">`),
    [image]: "webp-bytes",
    "styles.css": "body{}",
  });
  const problems = validateProjectReferences(snapshot);
  expect(problems).toHaveLength(3);
  expect(problems.filter((p) => p.detail.includes("Root-absolute"))).toHaveLength(2);
  expect(problems).toContainEqual({ file: "pages/about.html", reference: `../../../${image}`,
    detail: "Reference escapes the project root." });
});

it("exempts external, protocol-relative, fragment and query-bearing references", () => {
  const snapshot = files({
    "index.html": page(`<img src="https://cdn.example/x.png"><img src="//cdn.example/y.png"><img src="#frag"><img src="${image}?v=2#hero"><link rel="icon" href="data:image/png;base64,AAAA">`),
    [image]: "webp-bytes",
  });
  expect(validateProjectReferences(snapshot)).toEqual([]);
  // Cycle 133: the srcset candidate "b.png" IS a reference now
  // (it was the blind spot this test originally pinned as a
  // decoy); data-src remains a non-reference.
  expect(extractHtmlReferences(`<img src="a.png" srcset="b.png"><source src='c.mp4'><img data-src="skip.png">`))
    .toEqual(["a.png", "b.png", "c.mp4"]);
});

it("flags incomplete HTML documents for the managed website path", () => {
  const snapshot = files({
    "index.html": page(""),
    "fragment.html": "<h1>Partial</h1>",
    "no-doctype.html": "<html><body>x</body></html>",
    "styles.css": "body{}",
  });
  const problems = validateProjectHtml(snapshot);
  expect(problems).toContainEqual({ file: "fragment.html", detail: "Missing <!doctype html> declaration." });
  expect(problems).toContainEqual({ file: "fragment.html", detail: "Missing <html> root element." });
  expect(problems).toContainEqual({ file: "fragment.html", detail: "Missing closing </html> tag." });
  expect(problems).toContainEqual({ file: "no-doctype.html", detail: "Missing <!doctype html> declaration." });
  expect(problems.filter((p) => p.file === "index.html")).toEqual([]);
  expect(problems.filter((p) => p.file === "styles.css")).toEqual([]);
});

it("refuses media references carried by the video/audio tags themselves and poster attributes", () => {
  const filesMap = files({
    "index.html": page(`
      <video src="assets/hero.mp4" poster="assets/hero-poster.jpg" autoplay muted loop></video>
      <audio src="assets/theme.mp3"></audio>
      <video controls><source src="assets/clip.webm"></video>
    `),
    "assets/hero-poster.jpg": "x",
  });
  const problems = validateProjectReferences(filesMap);
  const refs = problems.map((p) => p.reference);
  expect(refs).toContain("assets/hero.mp4");
  expect(refs).toContain("assets/theme.mp3");
  expect(refs).toContain("assets/clip.webm");
  expect(refs).not.toContain("assets/hero-poster.jpg");
});

it("accepts a video element whose src and poster both resolve", () => {
  const filesMap = files({
    "index.html": page(`<video src="assets/hero.mp4" poster="assets/poster.jpg"></video>`),
    "assets/hero.mp4": "x",
    "assets/poster.jpg": "x",
  });
  expect(validateProjectReferences(filesMap)).toEqual([]);
});

describe("page links and the deliverable closure (cycle 126)", () => {
  it("extracts page links from anchors only", () => {
    expect(
      extractHtmlPageLinks(
        `<a href="impressum.html">Impressum</a><a href='datenschutz.pdf'>Datenschutz</a><a href="https://example.com/x">Ext</a><a href="#top">Top</a><link rel="stylesheet" href="styles.css">`,
      ),
    ).toEqual(["impressum.html", "datenschutz.pdf", "https://example.com/x", "#top"]);
  });

  it("judges page links like any other local reference (the A11-2 gap)", () => {
    const filesMap = files({
      "index.html": page(`<a href="impressum.html">Impressum</a><a href="datenschutz.pdf">Datenschutz</a>`),
      "impressum.html": page(`<p>Legal</p>`),
    });
    const problems = validateProjectReferences(filesMap);
    expect(problems).toEqual([
      {
        file: "index.html",
        reference: "datenschutz.pdf",
        detail: 'Does not resolve to a file in the project (resolved to "datenschutz.pdf").',
      },
    ]);
  });

  it("computes the closure from the entry over media, link, css and page-link edges", () => {
    const filesMap = files({
      "index.html": page(
        `<link rel="stylesheet" href="styles.css"><img src="assets/hero.jpg"><a href="pages/about.html">About</a>`,
      ),
      "styles.css": `body { background: url("assets/bg.png"); }`,
      "assets/hero.jpg": "x",
      "assets/bg.png": "x",
      "pages/about.html": page(`<img src="../assets/team.jpg">`),
      "assets/team.jpg": "x",
      "parts/fragment.html": `<img src="missing.jpg">`,
      "notes.txt": "working notes",
    });
    const closure = computeDeliverableClosure(filesMap, "index.html");
    expect([...closure].sort()).toEqual([
      "assets/bg.png",
      "assets/hero.jpg",
      "assets/team.jpg",
      "index.html",
      "pages/about.html",
      "styles.css",
    ]);
  });

  it("follows url() targets of inline <style> blocks", () => {
    const filesMap = files({
      "index.html": page(`<style>body { background-image: url("assets/inline.png"); }</style>`),
      "assets/inline.png": "x",
      "assets/other.png": "x",
    });
    expect([...computeDeliverableClosure(filesMap, "index.html")].sort()).toEqual([
      "assets/inline.png",
      "index.html",
    ]);
  });

  it("includes a referenced dependency that lives under a working-folder name", () => {
    const filesMap = files({
      "index.html": page(`<a href="parts/section.html">Section</a>`),
      "parts/section.html": page(`<p>Section</p>`),
      "parts/unused.html": page(`<p>Unused</p>`),
    });
    const deliverable = selectDeliverableFiles(filesMap);
    expect(deliverable).toBeDefined();
    expect([...deliverable!.keys()].sort()).toEqual(["index.html", "parts/section.html"]);
  });

  it("never lets a pre-edit backup copy shadow the working site (Munich re-proof, cycle 142)", () => {
    // The incident shape: the site lives under site/, the run
    // copied it whole into backups/site-before-booking-<time>/
    // before editing. Both subtrees are complete and equal in
    // size, so the old tie-break (lexicographic) picked
    // "backups/…" and the pre-change copy was published as the
    // new version.
    const paths = [
      "site/index.html",
      "site/styles.css",
      "site/script.js",
      "backups/site-before-booking-091856/index.html",
      "backups/site-before-booking-091856/styles.css",
      "backups/site-before-booking-091856/script.js",
    ];
    expect(selectSiteEntry(paths)).toBe("site/index.html");
    // A backup subtree that is LARGER than the working site
    // (the copy kept files the edit deleted) must not win either.
    expect(
      selectSiteEntry([...paths, "backups/site-before-booking-091856/extra.html"]),
    ).toBe("site/index.html");
    // The deliverable closure follows the working site, so the
    // edited files — and only they — are what gets published.
    const snapshot = files({
      "site/index.html": page('<section id="termin-buchen"><h2>Termin buchen</h2></section>'),
      "backups/site-before-booking-091856/index.html": page("<section><h2>Leistungen</h2></section>"),
    });
    expect([...selectDeliverableFiles(snapshot)!.keys()]).toEqual(["site/index.html"]);
  });

  it("still selects a backup-named entry when it is the only candidate", () => {
    // The deprioritization is relative, never an exclusion: a
    // project that genuinely lives under a backup-named folder
    // (no other candidate exists) still has a deliverable.
    expect(
      selectSiteEntry(["backups/site-before-booking-091856/index.html", "notes.txt"]),
    ).toBe("backups/site-before-booking-091856/index.html");
    expect(isBackupCopyPath("backups/site-before-booking-091856/index.html")).toBe(true);
    expect(isBackupCopyPath("site/index.html")).toBe(false);
    expect(isBackupCopyPath("pages/before-you-visit.html")).toBe(false);
  });

  it("has no deliverable when the snapshot has no entry page", () => {
    const filesMap = files({
      "parts/h01.html": `<h1>Fragment</h1>`,
      "styles.css": `body { color: red; }`,
    });
    expect(selectSiteEntry([...filesMap.keys()])).toBeUndefined();
    expect(selectDeliverableFiles(filesMap)).toBeUndefined();
  });

  it("a missing reference target never joins the closure and never throws", () => {
    const filesMap = files({
      "index.html": page(`<img src="assets/missing.jpg"><a href="gone.html">Gone</a>`),
    });
    expect([...computeDeliverableClosure(filesMap, "index.html")]).toEqual(["index.html"]);
  });
});

describe("v2 scenario coverage — canonical root selection (ChatGPT reply #8)", () => {
  it("scenario 3: a backup tree that sorts first alphabetically never wins over the working site", () => {
    // "backup/…" and "backups-…" both sort before "site/…"; with
    // equal subtrees the pre-v2 tie-break picked the copy purely
    // on spelling.
    expect(
      selectSiteEntry([
        "backup/index.html",
        "backup/styles.css",
        "site/index.html",
        "site/styles.css",
      ]),
    ).toBe("site/index.html");
    expect(
      selectSiteEntry([
        "backups-2026-12-17/index.html",
        "backups-2026-12-17/styles.css",
        "site/index.html",
        "site/styles.css",
      ]),
    ).toBe("site/index.html");
  });

  it("scenario 4: multiple nested backup copies never shadow the working site", () => {
    const paths = [
      "site/index.html",
      "site/styles.css",
      "backups/first/index.html",
      "backups/first/styles.css",
      "backups/second/index.html",
      "backups/second/styles.css",
      // a backup copy nested INSIDE the working tree
      "site/backups/site-old/index.html",
      "site/backups/site-old/styles.css",
    ];
    expect(selectSiteEntry(paths)).toBe("site/index.html");
    const snapshot = files({
      "site/index.html": page('<section id="neu"><h2>Neu</h2></section>'),
      "backups/first/index.html": page("<section><h2>Alt</h2></section>"),
      "backups/second/index.html": page("<section><h2>Alt</h2></section>"),
    });
    expect([...selectDeliverableFiles(snapshot)!.keys()]).toEqual(["site/index.html"]);
  });

  it("scenario 5 (selection layer): a scratch or temporary full-site copy is deprioritized like a backup", () => {
    // Both scratch subtrees are LARGER than the working site;
    // size must not rescue a copy (the worker snapshot also
    // excludes these names at the top level — see
    // projectSnapshot tests — this pins the second layer).
    const paths = [
      "site/index.html",
      "site/styles.css",
      "scratch/index.html",
      "scratch/styles.css",
      "scratch/extra.html",
      "tmp/index.html",
      "tmp/styles.css",
      "tmp/extra.html",
    ];
    expect(selectSiteEntry(paths)).toBe("site/index.html");
    expect(isBackupCopyPath("scratch/index.html")).toBe(true);
    expect(isBackupCopyPath("tmp/index.html")).toBe(true);
    // and a scratch copy never joins the deliverable of a
    // root-entry site (the closure is entry-anchored).
    const snapshot = files({
      "index.html": page("<p>root</p>"),
      "scratch/index.html": page("<p>copy</p>"),
    });
    expect([...selectDeliverableFiles(snapshot)!.keys()]).toEqual(["index.html"]);
  });

  it("scenarios 6+7: nested pages and responsive assets of the working site are preserved; the backup copy is not delivered", () => {
    const snapshot = files({
      "site/index.html": page(
        `<a href="pages/about.html">About</a><img src="assets/hero-800.webp" srcset="assets/hero-800.webp 800w, assets/hero-1600.webp 1600w">`,
      ),
      "site/pages/about.html": page("<p>About</p>"),
      "site/assets/hero-800.webp": "x",
      "site/assets/hero-1600.webp": "x",
      "backups/site-before-booking-091856/index.html": page("<p>old</p>"),
    });
    expect([...selectDeliverableFiles(snapshot)!.keys()].sort()).toEqual([
      "site/assets/hero-1600.webp",
      "site/assets/hero-800.webp",
      "site/index.html",
      "site/pages/about.html",
    ]);
  });
});

describe("in-page anchor targets (cycle 129)", () => {
  it("refuses an anchor whose target id does not exist in the same page", () => {
    const snapshot = files({
      "index.html": page(
        `<nav><a href="#instructors">Instructors</a><a href="#gallery">Gallery</a></nav>` +
          `<section id="lessons"><h2>Lessons</h2></section>`,
      ),
    });
    const problems = validateProjectAnchors(snapshot);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatchObject({ file: "index.html", reference: "#instructors" });
    expect(problems[0]!.detail).toContain('"#instructors"');
    expect(problems[1]).toMatchObject({ file: "index.html", reference: "#gallery" });
  });

  it("accepts anchors that resolve to an element id or name in the same page", () => {
    const snapshot = files({
      "index.html": page(
        `<nav><a href="#instructors">Instructors</a><a href="#visit">Visit</a></nav>` +
          `<section id="instructors"><h2>Instructors</h2></section>` +
          `<a name="visit"></a><section><h2>Visit</h2></section>`,
      ),
    });
    expect(validateProjectAnchors(snapshot)).toEqual([]);
  });

  it("judges a cross-page anchor against the linked page's targets", () => {
    const snapshot = files({
      "index.html": page(
        `<a href="legal.html#imprint">Imprint</a><a href="legal.html#privacy">Privacy</a>`,
      ),
      "legal.html": page(`<section id="imprint"><h2>Imprint</h2></section>`),
    });
    const problems = validateProjectAnchors(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: "index.html", reference: "legal.html#privacy" });
    expect(problems[0]!.detail).toContain('"legal.html"');
  });

  it("accepts a cross-page anchor that resolves in the linked page", () => {
    const snapshot = files({
      "index.html": page(`<a href="legal.html#imprint">Imprint</a>`),
      "legal.html": page(`<section id="imprint"><h2>Imprint</h2></section>`),
    });
    expect(validateProjectAnchors(snapshot)).toEqual([]);
  });

  it("exempts placeholder hrefs and the #top fragment, and leaves a missing target page to the reference gate", () => {
    const snapshot = files({
      "index.html": page(
        `<a href="#">Home</a><a href="#top">Back to top</a><a href="gone.html#frag">Gone</a>` +
          `<a href="https://example.com/page#frag">External</a>`,
      ),
    });
    expect(validateProjectAnchors(snapshot)).toEqual([]);
  });

  it("reports a repeated dead anchor once per page", () => {
    const snapshot = files({
      "index.html": page(
        `<nav><a href="#gallery">Gallery</a></nav><footer><a href="#gallery">Gallery</a></footer>`,
      ),
    });
    expect(validateProjectAnchors(snapshot)).toHaveLength(1);
  });
});

describe("leftover build markers (cycle 129)", () => {
  it("refuses a stylesheet carrying the @@END@@ marker", () => {
    const snapshot = files({
      "index.html": page(`<link rel="stylesheet" href="styles.css">`),
      "styles.css": `body { color: #123; }\n/*@@END@@*/`,
    });
    const problems = validateProjectMarkers(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: "styles.css" });
    expect(problems[0]!.detail).toContain('"@@END@@"');
  });

  it("refuses the marker in a script and in the entry page itself", () => {
    const snapshot = files({
      "index.html": page(`<script src="main.js"></script>`) + "\n@@END@@",
      "main.js": `console.log("ready");\n@@END@@`,
    });
    const problems = validateProjectMarkers(snapshot);
    expect(problems.map((problem) => problem.file).sort()).toEqual(["index.html", "main.js"]);
  });

  it("accepts clean text assets and ignores binary members", () => {
    const snapshot = new Map<string, Uint8Array>([
      ["index.html", Buffer.from(page(`<p>Done — no markers here, just a TODO note in copy.</p>`))],
      ["styles.css", Buffer.from(`body { color: #123; }`)],
      ["assets/hero.jpg", Buffer.from([0x89, 0x50, 0x40, 0x40, 0x45, 0x4e, 0x44, 0x40, 0x40])],
    ]);
    expect(validateProjectMarkers(snapshot)).toEqual([]);
  });
});

describe("unresolved scaffold placeholders (cycle 147, item 5)", () => {
  it("refuses the attempt 20 build 3 shape: a stylesheet that IS the @@SLOT@@ token", () => {
    const snapshot = files({
      "index.html": page('<link rel="stylesheet" href="styles.css">'),
      "styles.css": "@@SLOT@@",
    });
    const problems = validateProjectMarkers(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: "styles.css" });
    expect(problems[0]!.detail).toContain("entire content is the single placeholder token");
    expect(problems[0]!.detail).toContain('"@@SLOT@@"');
  });

  it("refuses @@SLOT@@ left standing in the entry page and in a script", () => {
    const snapshot = files({
      "index.html": `${page('<script src="main.js"></script>')}\n@@SLOT@@`,
      "main.js": 'console.log("ready");\n// @@SLOT@@',
      "script.js": "// test\n@@SLOT@@",
    });
    const problems = validateProjectMarkers(snapshot);
    expect(problems.map((problem) => problem.file).sort()).toEqual(["index.html", "main.js", "script.js"]);
    for (const problem of problems) expect(problem.detail).toContain('"@@SLOT@@"');
  });

  it("refuses the Munich shape: a deliverable file whose whole content is a FILL_ stub", () => {
    const snapshot = files({
      "index.html": "FILL_index.html",
      "styles.css": "FILL_styles.css\n",
    });
    const problems = validateProjectMarkers(snapshot);
    expect(problems.map((problem) => problem.file).sort()).toEqual(["index.html", "styles.css"]);
    for (const problem of problems) {
      expect(problem.detail).toContain("entire content is the single placeholder token");
      expect(problem.detail).toContain("FILL_");
    }
  });

  it("reports a repeated family marker once per file, alongside the literal list", () => {
    const snapshot = files({
      "index.html": page("<p>one @@SLOT@@ two @@SLOT@@ three @@END@@</p>"),
    });
    const problems = validateProjectMarkers(snapshot);
    expect(problems).toHaveLength(2);
    expect(problems.map((problem) => problem.detail).join("\n")).toContain('"@@SLOT@@"');
    expect(problems.map((problem) => problem.detail).join("\n")).toContain('"@@END@@"');
  });

  it("accepts legitimate content the family shape must not touch", () => {
    const snapshot = files({
      // Spec-notation well-known symbols: lowercase, and no
      // closing @@ pair — polyfill-style code must pass.
      "main.js":
        'const iter = obj[Symbol.iterator] ?? obj["@@iterator"];\nconst label = "reach us @@ the market stall";\nconst tpl = "{{title}} — ${"@@".length} at-signs";',
      // Prose with an email-style at-sign pair and a mustache
      // template in copy; a stylesheet of ordinary @-rules.
      "index.html": page("<p>Write to team @@ example dot com, or use {{name}} in the template.</p>"),
      "styles.css": '@media (max-width: 600px) { body { margin: 0; } }\n@font-face { font-family: "Site"; src: url(site.woff2); }',
      // A real one-line text file and an empty file are content
      // states other gates judge; neither is a placeholder stub.
      "robots.txt": "User-agent: *\nAllow: /",
      "notes.txt": "",
    });
    expect(validateProjectMarkers(snapshot)).toEqual([]);
  });

  it("placeholderFileToken names only the whole-file stub shapes", () => {
    expect(placeholderFileToken("@@SLOT@@")).toBe("@@SLOT@@");
    expect(placeholderFileToken("  @@END@@\n")).toBe("@@END@@");
    expect(placeholderFileToken("FILL_index.html")).toBe("FILL_index.html");
    expect(placeholderFileToken("FILL_styles.css\n")).toBe("FILL_styles.css");
    expect(placeholderFileToken("body { color: red; } /* @@END@@ */")).toBeNull();
    expect(placeholderFileToken("FILL_")).toBeNull();
    expect(placeholderFileToken("FILL_ the form below")).toBeNull();
    expect(placeholderFileToken("@@slot@@")).toBeNull();
    expect(placeholderFileToken("")).toBeNull();
    expect(placeholderFileToken("Coming soon")).toBeNull();
  });
});

describe("form submit behaviour (stability backlog)", () => {
  it("refuses the attempt 13 build 4 shape: a form with no action and no script at all", () => {
    const snapshot = files({
      "index.html": page(
        `<form id="booking"><label>Date <input type="date" name="date"></label><button type="submit">Request</button></form>`,
      ),
    });
    const problems = validateProjectForms(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ file: "index.html", reference: "#booking" });
    expect(problems[0]!.detail).toContain("no handler");
  });

  it("refuses a form whose only script is unrelated (menu toggle)", () => {
    const snapshot = files({
      "index.html": page(
        `<form id="booking"><button type="submit">Request</button></form><script src="main.js"></script>`,
      ),
      "main.js": `document.getElementById('menu').addEventListener('click', () => {});`,
    });
    expect(validateProjectForms(snapshot)).toHaveLength(1);
  });

  it("refuses action=\"#\" with no script binding", () => {
    const snapshot = files({
      "index.html": page(`<form action="#"><button type="submit">Send</button></form>`),
    });
    const problems = validateProjectForms(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.reference).toBe("form 1");
  });

  it("accepts a form with a real action (page, endpoint, mailto)", () => {
    for (const action of ["thanks.html", "/api/request", "mailto:book@example.com"]) {
      const snapshot = files({
        "index.html": page(`<form action="${action}"><button type="submit">Send</button></form>`),
      });
      expect(validateProjectForms(snapshot)).toEqual([]);
    }
  });

  it("accepts an inline onsubmit attribute", () => {
    const snapshot = files({
      "index.html": page(
        `<form onsubmit="return confirmRequest(event)"><button type="submit">Send</button></form>`,
      ),
    });
    expect(validateProjectForms(snapshot)).toEqual([]);
  });

  it("accepts a submit listener bound by id in an external script", () => {
    const snapshot = files({
      "index.html": page(
        `<form id="booking"><button type="submit">Request</button></form><script src="main.js"></script>`,
      ),
      "main.js": `document.getElementById('booking').addEventListener('submit', (event) => { event.preventDefault(); });`,
    });
    expect(validateProjectForms(snapshot)).toEqual([]);
  });

  it("accepts a generic submit binding and an inline script binding", () => {
    const generic = files({
      "index.html": page(
        `<form><button type="submit">Send</button></form><script src="main.js"></script>`,
      ),
      "main.js": `document.querySelector('form').addEventListener('submit', (event) => event.preventDefault());`,
    });
    expect(validateProjectForms(generic)).toEqual([]);
    const inline = files({
      "index.html": page(
        `<form id="news"><button type="submit">Join</button></form><script>document.getElementById("news").addEventListener("submit", () => {});</script>`,
      ),
    });
    expect(validateProjectForms(inline)).toEqual([]);
  });

  it("reports only the dead form when a page carries a wired and a dead form", () => {
    const snapshot = files({
      "index.html": page(
        `<form id="wired" action="/api/wired"><button type="submit">A</button></form>` +
          `<form id="dead"><button type="submit">B</button></form>`,
      ),
    });
    const problems = validateProjectForms(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.reference).toBe("#dead");
  });
});

describe("validateProjectResponsiveStyles — cycle 131 (Costa Azul re-proof)", () => {
  const viewportPage = (head: string, body = "") =>
    `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${head}</head><body>${body}</body></html>`;

  it("refuses a viewport-declaring site whose delivered stylesheet has no width-based @media rule (the re-proof's Part A shape)", () => {
    const snapshot = files({
      "index.html": viewportPage(`<link rel="stylesheet" href="styles.css">`),
      // 9,332-char incident stylesheet shape: complete, valid,
      // desktop-only CSS with zero @media blocks.
      "styles.css": `body { margin: 0; font-family: serif; } nav { display: flex; width: 1200px; } .grid { display: grid; grid-template-columns: repeat(3, 1fr); }`,
    });
    const problems = validateProjectResponsiveStyles(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.file).toBe("styles.css");
    expect(problems[0]!.detail).toContain("@media");
  });

  it("accepts the same site once the stylesheet carries a width-based @media rule (the Part B shape)", () => {
    const snapshot = files({
      "index.html": viewportPage(`<link rel="stylesheet" href="styles.css">`),
      "styles.css": `nav { display: flex; } @media (max-width: 700px) { nav { flex-direction: column; } .grid { grid-template-columns: 1fr; } }`,
    });
    expect(validateProjectResponsiveStyles(snapshot)).toEqual([]);
  });

  it("accepts a width-based @container rule and an inline <style> @media block", () => {
    const container = files({
      "index.html": viewportPage(`<link rel="stylesheet" href="styles.css">`),
      "styles.css": `.wrap { container-type: inline-size; } @container (max-width: 500px) { .card { width: 100%; } }`,
    });
    expect(validateProjectResponsiveStyles(container)).toEqual([]);
    const inline = files({
      "index.html": viewportPage(`<style>nav { display: flex; } @media (min-width: 900px) { nav { gap: 2rem; } }</style>`),
    });
    expect(validateProjectResponsiveStyles(inline)).toEqual([]);
  });

  it("does not judge a site that declares no viewport, and does not judge a viewport site with no CSS", () => {
    const noViewport = files({
      "index.html": page(`<link rel="stylesheet" href="styles.css">`),
      "styles.css": `nav { display: flex; width: 1200px; }`,
    });
    expect(validateProjectResponsiveStyles(noViewport)).toEqual([]);
    const noCss = files({ "index.html": viewportPage("") });
    expect(validateProjectResponsiveStyles(noCss)).toEqual([]);
  });

  it("a print-only @media block does not satisfy the gate", () => {
    const snapshot = files({
      "index.html": viewportPage(`<link rel="stylesheet" href="styles.css">`),
      "styles.css": `nav { display: flex; } @media print { nav { display: none; } }`,
    });
    expect(validateProjectResponsiveStyles(snapshot)).toHaveLength(1);
  });
});

describe("validateProjectStyles — cycle 151 (attempt 23 build 5: comment-only stylesheet)", () => {
  it("refuses a stylesheet whose entire content is one placeholder comment, and names the file", () => {
    const snapshot = files({
      "index.html": page(`<link rel="stylesheet" href="css/styles.css">`),
      // The build 5 shape: the scaffold's one-line marker comment,
      // the real rules never written.
      "css/styles.css": `/* Viña Altamira styles */`,
    });
    const problems = validateProjectStyles(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.file).toBe("css/styles.css");
    expect(problems[0]!.detail).toContain("no style rules");
  });

  it("refuses whitespace-only and empty stylesheets", () => {
    const snapshot = files({
      "css/styles.css": "  \n\t\n",
      "css/empty.css": "",
      "css/comments.css": "/* header */\n/* TODO: rules */\n",
    });
    const problems = validateProjectStyles(snapshot);
    expect(problems.map((problem) => problem.file)).toEqual([
      "css/styles.css",
      "css/empty.css",
      "css/comments.css",
    ]);
  });

  it("accepts a stylesheet carrying real rules alongside comments", () => {
    const snapshot = files({
      "index.html": page(`<link rel="stylesheet" href="styles.css">`),
      "styles.css": `/* Vineyard palette */\nbody { margin: 0; background: #f7f2ea; }\n@media (max-width: 700px) { body { font-size: 15px; } }`,
    });
    expect(validateProjectStyles(snapshot)).toEqual([]);
  });

  it("does not judge non-stylesheet files", () => {
    const snapshot = files({
      "js/main.js": `/* only a comment */`,
      "index.html": page(""),
    });
    expect(validateProjectStyles(snapshot)).toEqual([]);
  });
});

describe("srcset candidates — cycle 133 (Costa Azul re-proof #3)", () => {
  // The incident shape, reduced: every photograph sits behind a
  // <picture> element whose <source srcset> names .webp variants;
  // the <img src> JPEG fallback exists and is valid, but the
  // instructor's two webp candidates were never produced. A
  // browser commits to the candidate it selects from the srcset;
  // the missing file 404s and the fallback is never fetched, so
  // the published preview showed all three portraits broken while
  // every gate passed. Before cycle 133 the extractor never read
  // srcset, so this snapshot validated clean.
  const picturePage = `
    <picture class="coach-media">
      <source srcset="assets/img/instructor-ines-sm.webp 900w, assets/img/instructor-ines.webp 1024w" type="image/webp" sizes="(min-width:960px) 30vw, 100vw">
      <img src="assets/img/instructor-ines.jpg" alt="Portrait of the head coach" width="1024" height="1536" loading="lazy">
    </picture>`;

  it("refuses a snapshot whose srcset candidates are missing even though the img fallback resolves (incident reproduction)", () => {
    const snapshot = files({
      "index.html": page(picturePage),
      "assets/img/instructor-ines.jpg": "jpeg-bytes",
    });
    const problems = validateProjectReferences(snapshot);
    const refs = problems.map((p) => p.reference);
    expect(refs).toContain("assets/img/instructor-ines-sm.webp");
    expect(refs).toContain("assets/img/instructor-ines.webp");
    expect(refs).not.toContain("assets/img/instructor-ines.jpg");
    expect(problems).toHaveLength(2);
  });

  it("accepts the same page once every srcset candidate is in the snapshot", () => {
    const snapshot = files({
      "index.html": page(picturePage),
      "assets/img/instructor-ines.jpg": "jpeg-bytes",
      "assets/img/instructor-ines-sm.webp": "webp-bytes",
      "assets/img/instructor-ines.webp": "webp-bytes",
    });
    expect(validateProjectReferences(snapshot)).toEqual([]);
  });

  it("extracts srcset candidates from <img> as well as <source>, with descriptors stripped", () => {
    expect(
      extractHtmlReferences(
        `<img src="a.jpg" srcset="a-sm.webp 900w, a.webp 1536w"><source srcset='b.webp 1x, b@2x.webp 2x'>`,
      ),
    ).toEqual(["a.jpg", "a-sm.webp", "a.webp", "b.webp", "b@2x.webp"]);
  });

  it("parses candidates the way the standard does: data URLs stay whole, trailing commas separate descriptor-less candidates", () => {
    expect(parseSrcsetCandidates("data:image/png;base64,iVBORw0KGgo= 1x, b.png 2x"))
      .toEqual(["data:image/png;base64,iVBORw0KGgo=", "b.png"]);
    expect(parseSrcsetCandidates("a.png, b.png 2x")).toEqual(["a.png", "b.png"]);
    expect(parseSrcsetCandidates("")).toEqual([]);
    // A data: candidate is scheme-bearing, so the reference gate
    // exempts it exactly like a data: src.
    const snapshot = files({
      "index.html": page(`<img src="a.jpg" srcset="data:image/png;base64,iVBORw0KGgo= 1x">`),
      "a.jpg": "jpeg-bytes",
    });
    expect(validateProjectReferences(snapshot)).toEqual([]);
  });

  it("a file reachable only through a srcset candidate joins the deliverable closure", () => {
    const snapshot = files({
      "index.html": page(picturePage),
      "assets/img/instructor-ines.jpg": "jpeg-bytes",
      "assets/img/instructor-ines-sm.webp": "webp-bytes",
      "assets/img/instructor-ines.webp": "webp-bytes",
      "assets/img/unused.jpg": "jpeg-bytes",
    });
    const closure = computeDeliverableClosure(snapshot, "index.html");
    expect(closure.has("assets/img/instructor-ines-sm.webp")).toBe(true);
    expect(closure.has("assets/img/instructor-ines.webp")).toBe(true);
    expect(closure.has("assets/img/unused.jpg")).toBe(false);
  });
});

describe("fixed-overlay composition — backlog item 12 (Costa Azul re-proofs #3/#4/#5)", () => {
  // Fixtures derived from the three real builds' delivered
  // HTML/CSS/JS, trimmed to the composition: in every build the
  // mobile menu is a viewport-covering fixed overlay inside the
  // site header, and the header gains backdrop-filter in a
  // scroll state. The builds differ only in the open-state
  // treatment of that backdrop-filter.
  const menuPage = (head: string, script: string) =>
    `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${head}</head><body>` +
    `<header class="site-header" id="top"><div class="wrap header-inner">` +
    `<a class="brand" href="#top">Costa Azul</a>` +
    `<nav class="nav" id="nav" aria-label="Main"><ul><li><a href="#lessons">Lessons</a></li></ul></nav>` +
    `<button class="menu-toggle" aria-expanded="false" aria-controls="nav"><span></span><span></span></button>` +
    `</div></header><main id="main"><section id="lessons"><h2>Lessons</h2></section></main>` +
    `<script src="${script}"></script></body></html>`;
  const linkedPage = menuPage(`<link rel="stylesheet" href="styles.css">`, "main.js");

  it("refuses the re-proof #3 shape: the open-state rule repaints the header but never declares backdrop-filter, so the scroll-state blur stays in force", () => {
    const snapshot = files({
      "index.html": linkedPage,
      "styles.css": `
        .site-header{position:fixed;inset:0 0 auto;z-index:50;color:var(--salt)}
        .site-header.is-solid{background:rgba(251,247,240,.94);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);color:var(--ink)}
        .nav{display:flex;align-items:center;gap:36px}
        @media(max-width:959px){
          .nav{position:fixed;inset:0;background:var(--ink);opacity:0;visibility:hidden}
          body.menu-open .nav{opacity:1;visibility:visible}
          body.menu-open .site-header{color:var(--salt);background:transparent;box-shadow:none}
        }`,
      "main.js": `
        (function () {
          var body = document.body;
          var header = document.querySelector('.site-header');
          function setMenu(open) { body.classList.toggle('menu-open', open); }
          function onScroll() { header.classList.toggle('is-solid', window.scrollY > 40); }
        })();`,
    });
    const problems = validateProjectFixedOverlayComposition(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.file).toBe("styles.css");
    expect(problems[0]!.reference).toBe(".nav inside header#top.site-header (backdrop-filter)");
    expect(problems[0]!.detail).toContain(".site-header.is-solid");
    expect(problems[0]!.detail).toContain("containing block");
  });

  it("refuses the re-proof #5 shape: no rule neutralizes the header's backdrop-filter in the open state (the header's own menu-state rule sets only color)", () => {
    const snapshot = files({
      "site/index.html": menuPage(`<link rel="stylesheet" href="styles.css">`, "script.js"),
      "site/styles.css": `
        .site-header{position:fixed;inset:0 0 auto;z-index:50}
        .site-header.scrolled{background:rgba(251,247,240,.95);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
        .nav{display:flex}
        body.menu-open{overflow:hidden}
        @media (max-width:900px){
          .nav{position:fixed;inset:0;background:var(--ink);opacity:0;visibility:hidden}
          .nav.open{opacity:1;visibility:visible}
          .site-header.menu{color:#fff}
          .site-header.menu .brand{position:relative;z-index:60}
        }`,
      "site/script.js": `
        (function () {
          var header = document.querySelector('.site-header');
          var nav = document.getElementById('nav');
          function onScroll() { header.classList.toggle('scrolled', window.scrollY > 40); }
          function setMenu(open) {
            nav.classList.toggle('open', open);
            header.classList.toggle('menu', open);
            document.body.classList.toggle('menu-open', open);
          }
        })();`,
    });
    const problems = validateProjectFixedOverlayComposition(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.file).toBe("site/styles.css");
    expect(problems[0]!.reference).toBe(".nav inside header#top.site-header (backdrop-filter)");
    expect(problems[0]!.detail).toContain(".site-header.scrolled");
  });

  it("accepts the re-proof #4 shape: body.menu-open .site-header sets backdrop-filter: none (both spellings) and wins the cascade over the scroll-state rule", () => {
    const snapshot = files({
      "index.html": linkedPage,
      "styles.css": `
        .site-header{position:fixed;inset:0 0 auto;z-index:50;color:#fff}
        .site-header.scrolled{background:rgba(251,247,240,.94);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);color:var(--ink)}
        .nav{display:flex;align-items:center}
        @media (max-width:900px){
          .nav{position:fixed;inset:0;background:var(--ocean);opacity:0;visibility:hidden}
          .nav.open{opacity:1;visibility:visible}
          body.menu-open{overflow:hidden}
          body.menu-open .site-header{color:#fff;background:transparent;box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none}
        }`,
      "main.js": `
        (function () {
          var header = document.querySelector('.site-header');
          var nav = document.getElementById('nav');
          var body = document.body;
          function onScroll() { header.classList.toggle('scrolled', window.scrollY > 40 && !body.classList.contains('menu-open')); }
          function setMenu(open) {
            nav.classList.toggle('open', open);
            body.classList.toggle('menu-open', open);
          }
        })();`,
    });
    expect(validateProjectFixedOverlayComposition(snapshot)).toEqual([]);
  });

  it("accepts the re-proof #2 shape: an unanchored .menu-open reset at equal specificity wins on source order (the cascade, not the selector's shape, is judged)", () => {
    const snapshot = files({
      "index.html": linkedPage,
      "styles.css": `
        .site-header{position:fixed;inset:0 0 auto;z-index:50;height:76px}
        .site-header.is-solid{background:rgba(251,245,234,.94);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
        .nav{display:flex;align-items:center;gap:28px}
        @media (max-width:920px){
          .nav{position:fixed;inset:0;background:var(--ink);opacity:0;visibility:hidden}
          .menu-open .nav{opacity:1;visibility:visible}
          .menu-open .site-header{color:var(--paper);background:transparent;box-shadow:none;backdrop-filter:none}
        }`,
      "main.js": `
        (function () {
          var body = document.body;
          var header = document.querySelector('.site-header');
          var setMenu = function (open) { body.classList.toggle('menu-open', open); };
          var setHeader = function () { header.classList.toggle('is-solid', window.scrollY > 40); };
        })();`,
    });
    expect(validateProjectFixedOverlayComposition(snapshot)).toEqual([]);
  });

  it("refuses when the reset's state class is placed on the ancestor itself, where the reset selector needs it on a strict ancestor", () => {
    const snapshot = files({
      "index.html": linkedPage,
      "styles.css": `
        .site-header{position:fixed;inset:0 0 auto;z-index:50}
        .site-header.is-solid{backdrop-filter:blur(10px)}
        @media (max-width:920px){
          .nav{position:fixed;inset:0;opacity:0;visibility:hidden}
          .menu-open .nav{opacity:1;visibility:visible}
          .menu-open .site-header{backdrop-filter:none}
        }`,
      // The JS puts menu-open on the header itself: the show rule
      // (.menu-open .nav) still matches — the header is the nav's
      // ancestor — but .menu-open .site-header needs menu-open on
      // an ancestor OF the header, where it never lands.
      "main.js": `
        (function () {
          var header = document.querySelector('.site-header');
          function setMenu(open) { header.classList.toggle('menu-open', open); }
          function onScroll() { header.classList.toggle('is-solid', window.scrollY > 40); }
        })();`,
    });
    const problems = validateProjectFixedOverlayComposition(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.reference).toContain("(backdrop-filter)");
  });

  it("refuses when a neutralization exists but loses the cascade to a higher-specificity hazard rule", () => {
    const snapshot = files({
      "index.html": linkedPage,
      "styles.css": `
        .site-header{position:fixed;inset:0 0 auto;z-index:50}
        #top.site-header.is-solid{backdrop-filter:blur(10px)}
        @media (max-width:920px){
          .nav{position:fixed;inset:0;opacity:0;visibility:hidden}
          body.menu-open .nav{opacity:1;visibility:visible}
          body.menu-open .site-header{backdrop-filter:none}
        }`,
      "main.js": `
        (function () {
          var body = document.body;
          var header = document.querySelector('.site-header');
          function setMenu(open) { body.classList.toggle('menu-open', open); }
          function onScroll() { header.classList.toggle('is-solid', window.scrollY > 40); }
        })();`,
    });
    const problems = validateProjectFixedOverlayComposition(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.detail).toContain("#top.site-header.is-solid");
  });

  it("accepts a viewport-covering overlay that does not sit inside the filtered ancestor", () => {
    const snapshot = files({
      "index.html": `<!doctype html>\n<html><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="styles.css"></head><body>` +
        `<header class="site-header" id="top"><nav class="nav" id="nav"><ul><li><a href="#lessons">Lessons</a></li></ul></nav></header>` +
        `<div class="lightbox" id="lightbox"><img src="hero.jpg" alt="Hero"></div>` +
        `<main id="main"><section id="lessons"><h2>Lessons</h2></section></main><script src="main.js"></script></body></html>`,
      "styles.css": `
        .site-header{position:fixed;inset:0 0 auto;z-index:50}
        .site-header.scrolled{backdrop-filter:blur(10px)}
        .lightbox{position:fixed;inset:0;background:#000}`,
      "main.js": `
        (function () {
          var header = document.querySelector('.site-header');
          function onScroll() { header.classList.toggle('scrolled', window.scrollY > 40); }
        })();`,
      "hero.jpg": "jpeg-bytes",
    });
    expect(validateProjectFixedOverlayComposition(snapshot)).toEqual([]);
  });

  it("does not judge a fixed element that is not viewport-covering, even inside a transformed ancestor (out of scope by construction)", () => {
    const snapshot = files({
      "index.html": `<!doctype html>\n<html><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="styles.css"></head><body>` +
        `<div class="shell"><div class="toolbar">Toolbar</div></div>` +
        `<main id="main"><h1>Studio</h1></main></body></html>`,
      "styles.css": `
        .shell{transform:translateZ(0)}
        .toolbar{position:fixed;inset:0 0 auto;height:56px}`,
    });
    expect(validateProjectFixedOverlayComposition(snapshot)).toEqual([]);
  });

  it("refuses a viewport-covering overlay inside a transformed ancestor, and accepts it once the open state neutralizes the transform", () => {
    const page = `<!doctype html>\n<html><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="styles.css"></head><body>` +
      `<div class="shell"><header class="bar"><nav class="nav" id="nav"><ul><li><a href="#lessons">Lessons</a></li></ul></nav></header></div>` +
      `<main id="main"><section id="lessons"><h2>Lessons</h2></section></main><script src="main.js"></script></body></html>`;
    const script = `
      (function () {
        var nav = document.getElementById('nav');
        var body = document.body;
        function setMenu(open) {
          nav.classList.toggle('open', open);
          body.classList.toggle('menu-open', open);
        }
      })();`;
    const broken = files({
      "index.html": page,
      "styles.css": `
        .shell{transform:translateZ(0)}
        @media (max-width:900px){
          .nav{position:fixed;inset:0;opacity:0;visibility:hidden}
          .nav.open{opacity:1;visibility:visible}
        }`,
      "main.js": script,
    });
    const problems = validateProjectFixedOverlayComposition(broken);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.reference).toBe(".nav inside div.shell (transform)");
    const fixed = files({
      "index.html": page,
      "styles.css": `
        .shell{transform:translateZ(0)}
        @media (max-width:900px){
          .nav{position:fixed;inset:0;opacity:0;visibility:hidden}
          .nav.open{opacity:1;visibility:visible}
          body.menu-open .shell{transform:none}
        }`,
      "main.js": script,
    });
    expect(validateProjectFixedOverlayComposition(fixed)).toEqual([]);
  });

  it("refuses an overlay inside an ancestor with will-change naming a containing-block property", () => {
    const snapshot = files({
      "index.html": linkedPage,
      "styles.css": `
        .site-header{position:fixed;inset:0 0 auto;z-index:50;will-change:backdrop-filter}
        @media (max-width:900px){
          .nav{position:fixed;inset:0;opacity:0;visibility:hidden}
          body.menu-open .nav{opacity:1;visibility:visible}
        }`,
      "main.js": `
        (function () {
          var body = document.body;
          function setMenu(open) { body.classList.toggle('menu-open', open); }
        })();`,
    });
    const problems = validateProjectFixedOverlayComposition(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.reference).toContain("(will-change)");
  });

  it("judges nothing when the site has no viewport-covering fixed overlay", () => {
    const snapshot = files({
      "index.html": page(`<link rel="stylesheet" href="styles.css"><header class="site-header"><p>Hi</p></header>`),
      "styles.css": `.site-header{backdrop-filter:blur(10px)}`,
    });
    expect(validateProjectFixedOverlayComposition(snapshot)).toEqual([]);
  });
});

describe("fixed-overlay composition — cycle 136 (attempt 15 build 2: offset nav in a backdrop-filtered sticky header)", () => {
  // Fixtures derived from the delivered Zahnarztpraxis Isar build,
  // trimmed to the composition: at <=960px the nav is a fixed
  // element offset below the header (inset:68px 0 0 0), not
  // viewport-covering, inside a sticky header that carries
  // backdrop-filter in every state. The header is the nav's
  // containing block, the nav's height computes to zero against
  // the 68px header box, and the open menu is invisible. Cycle 135
  // never evaluated the shape because the overlay is offset.
  const dentalPage =
    `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="styles.css"></head><body>` +
    `<header class="header" id="top"><div class="wrap">` +
    `<a class="brand" href="#top">Zahnarztpraxis Isar</a>` +
    `<nav class="nav" id="nav" aria-label="Hauptnavigation"><ul><li><a href="#services">Leistungen</a></li></ul></nav>` +
    `<button class="menu-btn" type="button" aria-expanded="false" aria-controls="nav"><span></span><span></span></button>` +
    `</div></header><main id="main"><section id="services"><h2>Leistungen</h2></section></main>` +
    `<script src="main.js"></script></body></html>`;
  const dentalScript = `
    (function () {
      var doc = document.documentElement;
      var header = document.querySelector('.header');
      var menuBtn = document.querySelector('.menu-btn');
      var nav = document.getElementById('nav');
      function onScroll() { header.classList.toggle('scrolled', window.scrollY > 12); }
      function setMenu(open) {
        doc.classList.toggle('menu-open', open);
        document.body.classList.toggle('menu-open', open);
        menuBtn.setAttribute('aria-expanded', String(open));
      }
    })();`;
  const dentalCss = (extraMediaRules: string) => `
    .header{position:sticky;top:0;z-index:50;background:rgba(251,249,245,.86);backdrop-filter:saturate(1.4) blur(14px);-webkit-backdrop-filter:saturate(1.4) blur(14px)}
    .header .wrap{display:flex;align-items:center;justify-content:space-between;height:76px}
    .nav{display:flex;align-items:center;gap:28px}
    .menu-btn{display:none}
    body.menu-open{overflow:hidden}
    @media (max-width:960px){
      .header .wrap{height:68px}
      .menu-btn{display:block}
      .nav{position:fixed;inset:68px 0 0 0;flex-direction:column;align-items:stretch;background:var(--paper);visibility:hidden;opacity:0;transform:translateY(-8px)}
      .menu-open .nav{visibility:visible;opacity:1;transform:none}
      ${extraMediaRules}
    }`;

  it("refuses the build-2 shape: the offset nav's height is derived from opposing insets inside the always-filtered header, with no neutralization", () => {
    const snapshot = files({
      "index.html": dentalPage,
      "styles.css": dentalCss(""),
      "main.js": dentalScript,
    });
    const problems = validateProjectFixedOverlayComposition(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.file).toBe("styles.css");
    expect(problems[0]!.reference).toBe(".nav inside header#top.header (backdrop-filter)");
    expect(problems[0]!.detail).toContain("opposing insets (top: 68px, bottom: 0)");
    expect(problems[0]!.detail).toContain("containing block");
  });

  it("accepts the build-2 shape once the open state neutralizes the header's backdrop-filter with a selector that matches in that state", () => {
    const snapshot = files({
      "index.html": dentalPage,
      "styles.css": dentalCss(`body.menu-open .header{backdrop-filter:none;-webkit-backdrop-filter:none}`),
      "main.js": dentalScript,
    });
    expect(validateProjectFixedOverlayComposition(snapshot)).toEqual([]);
  });

  it("accepts the same offset nav when it does not sit inside the filtered ancestor", () => {
    const snapshot = files({
      "index.html":
        `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="styles.css"></head><body>` +
        `<header class="header" id="top"><div class="wrap"><a class="brand" href="#top">Zahnarztpraxis Isar</a></div></header>` +
        `<nav class="nav" id="nav" aria-label="Hauptnavigation"><ul><li><a href="#services">Leistungen</a></li></ul></nav>` +
        `<main id="main"><section id="services"><h2>Leistungen</h2></section></main>` +
        `<script src="main.js"></script></body></html>`,
      "styles.css": dentalCss(""),
      "main.js": dentalScript,
    });
    expect(validateProjectFixedOverlayComposition(snapshot)).toEqual([]);
  });

  it("refuses a full-height drawer sized by the vertical insets alone (horizontal opposition is not required) inside a transformed ancestor", () => {
    const snapshot = files({
      "index.html": `<!doctype html>\n<html><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="styles.css"></head><body>` +
        `<div class="shell"><aside class="drawer"><p>Menu</p></aside></div>` +
        `<main id="main"><h1>Studio</h1></main></body></html>`,
      "styles.css": `
        .shell{transform:translateZ(0)}
        .drawer{position:fixed;top:0;bottom:0;left:0;width:300px}`,
    });
    const problems = validateProjectFixedOverlayComposition(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.reference).toBe(".drawer inside div.shell (transform)");
    expect(problems[0]!.detail).toContain("opposing insets (top: 0, bottom: 0)");
  });

  it("accepts the build-2 geometry once the nav carries its own height (the box is over-constrained and the bottom edge is ignored)", () => {
    const snapshot = files({
      "index.html": dentalPage,
      "styles.css": dentalCss("").replace(
        ".nav{position:fixed;inset:68px 0 0 0;",
        ".nav{position:fixed;inset:68px 0 0 0;height:calc(100dvh - 68px);",
      ),
      "main.js": dentalScript,
    });
    expect(validateProjectFixedOverlayComposition(snapshot)).toEqual([]);
  });

  it("does not judge single-edge or horizontal-only fixed elements inside a containing-block ancestor (documented scope exclusion)", () => {
    const snapshot = files({
      "index.html": `<!doctype html>\n<html><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="styles.css"></head><body>` +
        `<div class="shell"><div class="bar">Bar</div><button class="fab" type="button">Top</button></div>` +
        `<main id="main"><h1>Studio</h1></main></body></html>`,
      "styles.css": `
        .shell{transform:translateZ(0)}
        .bar{position:fixed;left:0;right:0;bottom:0;height:56px}
        .fab{position:fixed;right:20px;bottom:20px;width:56px;height:56px}`,
    });
    expect(validateProjectFixedOverlayComposition(snapshot)).toEqual([]);
  });
});

describe("fixed-overlay composition — cycle 146 (attempt 19 build 5: comma-joined declarations)", () => {
  // Fixtures derived from the refused Viña Altamira build
  // (run run_747dc8f8), trimmed to the composition: at <=920px
  // the nav is a fixed element sized by opposing vertical
  // insets (top: var(--header-h), bottom: 0) inside the site
  // header; the header gains backdrop-filter in its scroll
  // state (.is-solid); the open state neutralizes the filter
  // under .menu-open (.site-header.menu-open and
  // .site-header.is-solid.menu-open, alongside a :has()
  // selector the gate does not model). One handler toggles
  // is-open on the nav and menu-open on the header. The build's
  // script declared its element bindings comma-joined —
  // var header=$('.site-header'),hero=$('.hero'); and
  // var nav=$('#site-nav'),toggle=$('.nav-toggle'); — which the
  // placement extractor's binding capture could not resolve, so
  // every toggled class was unresolved: the .is-solid hazard
  // matched leniently while the menu-open neutralization could
  // never be credited. The diagnosis control experiments
  // (BATTERY19-BUILD5-DIAGNOSIS.md): the final files as built
  // refuse; only splitting the declarations passes; removing
  // the neutralization refuses either way.
  const wineryPage =
    `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="styles.css"></head><body>` +
    `<header class="site-header" id="top"><div class="wrap header-inner">` +
    `<a class="brand" href="#top">Viña Altamira</a>` +
    `<nav class="nav" id="site-nav" aria-label="Main"><ul><li><a href="#wines">Wines</a></li></ul></nav>` +
    `<button class="nav-toggle" type="button" aria-expanded="false" aria-controls="site-nav"><span></span><span></span></button>` +
    `</div></header><main id="main"><section id="wines"><h2>Wines</h2></section></main>` +
    `<script src="script.js"></script></body></html>`;
  const neutralization =
    ".site-header.menu-open,.site-header.is-solid.menu-open,.site-header:has(.nav.is-open){background:rgba(43,32,24,.98);backdrop-filter:none;-webkit-backdrop-filter:none}";
  const wineryCss = (openStateRules: string) => `
    :root{--header-h:68px}
    .site-header{position:fixed;top:0;left:0;right:0;z-index:300;color:var(--paper)}
    .site-header.is-solid{background:rgba(43,32,24,.96);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
    .nav{display:flex;align-items:center;gap:28px}
    .hero{min-height:100vh}
    @media (max-width:920px){
      .nav{position:fixed;top:var(--header-h);left:0;right:0;bottom:0;flex-direction:column;background:var(--ink);opacity:0;visibility:hidden}
      .nav.is-open{opacity:1;transform:none;visibility:visible}
      ${openStateRules}
    }`;
  const commaJoinedScript = `
    (function () {
      var header=$('.site-header'),hero=$('.hero');
      var nav=$('#site-nav'),toggle=$('.nav-toggle');
      function onScroll() { header.classList.toggle('is-solid', window.scrollY > 500); }
      function setNav(open) {
        nav.classList.toggle('is-open', open);
        header.classList.toggle('menu-open', open);
        toggle.setAttribute('aria-expanded', String(open));
      }
    })();`;
  const splitScript = `
    (function () {
      var header = $('.site-header');
      var hero = $('.hero');
      var nav = $('#site-nav');
      var toggle = $('.nav-toggle');
      function onScroll() { header.classList.toggle('is-solid', window.scrollY > 500); }
      function setNav(open) {
        nav.classList.toggle('is-open', open);
        header.classList.toggle('menu-open', open);
        toggle.setAttribute('aria-expanded', String(open));
      }
    })();`;

  it("accepts the build-5 shape once comma-joined declarations resolve: the menu-open neutralization is credited", () => {
    const snapshot = files({
      "index.html": wineryPage,
      "styles.css": wineryCss(neutralization),
      "script.js": commaJoinedScript,
    });
    expect(validateProjectFixedOverlayComposition(snapshot)).toEqual([]);
  });

  it("accepts the same build with the declarations split (the diagnosis control: the neutralization, not the declaration form, is what passes)", () => {
    const snapshot = files({
      "index.html": wineryPage,
      "styles.css": wineryCss(neutralization),
      "script.js": splitScript,
    });
    expect(validateProjectFixedOverlayComposition(snapshot)).toEqual([]);
  });

  it("still refuses the build-5 shape with comma-joined declarations when no rule neutralizes the filter in the open state", () => {
    const snapshot = files({
      "index.html": wineryPage,
      "styles.css": wineryCss(""),
      "script.js": commaJoinedScript,
    });
    const problems = validateProjectFixedOverlayComposition(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.reference).toBe(".nav inside header#top.site-header (backdrop-filter)");
  });

  it("still refuses when the toggling variable is never declared: an unresolved binding never exonerates", () => {
    const snapshot = files({
      "index.html": wineryPage,
      "styles.css": wineryCss(neutralization),
      "script.js": `
        (function () {
          var nav = $('#site-nav');
          function onScroll() { headerEl.classList.toggle('is-solid', window.scrollY > 500); }
          function setNav(open) {
            nav.classList.toggle('is-open', open);
            headerEl.classList.toggle('menu-open', open);
          }
        })();`,
    });
    const problems = validateProjectFixedOverlayComposition(snapshot);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.reference).toBe(".nav inside header#top.site-header (backdrop-filter)");
  });

  it("resolves comma-joined const/let declarations without splitting on commas inside call arguments or strings", () => {
    const snapshot = files({
      "index.html": wineryPage,
      "styles.css": wineryCss(neutralization),
      "script.js": `
        (function () {
          const label = format('Menu, main navigation'), header = $('.site-header');
          let nav = $('#site-nav'), toggle = $('.nav-toggle');
          function onScroll() { header.classList.toggle('is-solid', window.scrollY > 500); }
          function setNav(open) {
            nav.classList.toggle('is-open', open);
            header.classList.toggle('menu-open', open);
            toggle.setAttribute('aria-expanded', String(open));
          }
        })();`,
    });
    expect(validateProjectFixedOverlayComposition(snapshot)).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import {
  computeDeliverableClosure,
  extractCssReferences,
  extractHtmlPageLinks,
  extractHtmlReferences,
  formatProjectProblems,
  parseSrcsetCandidates,
  selectDeliverableFiles,
  selectSiteEntry,
  validateProjectAnchors,
  validateProjectForms,
  validateProjectHtml,
  validateProjectMarkers,
  validateProjectReferences,
  validateProjectResponsiveStyles,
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

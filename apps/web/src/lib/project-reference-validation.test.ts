import { describe, expect, it } from "vitest";
import {
  computeDeliverableClosure,
  extractCssReferences,
  extractHtmlPageLinks,
  extractHtmlReferences,
  formatProjectProblems,
  selectDeliverableFiles,
  selectSiteEntry,
  validateProjectHtml,
  validateProjectReferences,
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
  expect(extractHtmlReferences(`<img src="a.png" srcset="b.png"><source src='c.mp4'><img data-src="skip.png">`))
    .toEqual(["a.png", "c.mp4"]);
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

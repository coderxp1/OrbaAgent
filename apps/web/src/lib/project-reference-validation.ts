/**
 * Server-side validation of a managed project's deliverable snapshot.
 *
 * The canonical asset contract (docs/managed-project-assets.md): every local
 * reference in HTML and CSS is written relative to the file that contains it,
 * so it resolves identically in the published preview (served under the
 * signed /api/project-preview/<project>/<version>/<token>/ prefix) and in
 * the visual-review renderer (workspace served at the server root). A
 * root-absolute reference can never resolve inside the preview prefix, and a
 * bare filename only resolves from a referencing file at the project root;
 * both are refused here, at publication time, by the server — the model
 * cannot bypass this check.
 *
 * The deliverable model (cycle 126): a published site is the entry
 * page's reference closure — the files reachable from the entry
 * through the site's own references (media/link/script references,
 * srcset candidates since cycle 133, <a href> page links, CSS
 * url() targets, inline <style> url() targets) — computed by
 * computeDeliverableClosure below. Files the
 * closure does not reach are working files: they are never judged,
 * stored, previewed or downloaded, whatever directory they sit in;
 * a file the closure does reach is deliverable even when it lives
 * in a conventionally-named working folder (parts/, scratch/).
 * Reachability is the only membership criterion — no directory
 * name is ever excluded.
 */

export interface ProjectProblem {
  file: string;
  reference?: string;
  detail: string;
}

const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function referencePath(raw: string): string | undefined {
  const value = raw.trim();
  if (!value || value.startsWith("#") || value.startsWith("//") || scheme.test(value)) return undefined;
  const path = value.split(/[?#]/, 1)[0]!;
  if (!path) return undefined;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Resolve a document-relative reference against the referencing file's directory. */
function resolveReference(fromFile: string, reference: string): string | undefined {
  const segments = fromFile.split("/").slice(0, -1);
  for (const segment of reference.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (!segments.length) return undefined;
      segments.pop();
    } else segments.push(segment);
  }
  return segments.join("/");
}

const tagPattern = /<(img|script|link|source|video|audio|track|embed)\b[^>]*>/gi;
const attributePattern = /(?<![-\w])(src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const srcsetAttributePattern = /(?<![-\w])srcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

/**
 * The candidate URLs of a srcset attribute value, in document
 * order. Candidates are parsed the way the HTML standard parses
 * them: a URL is a run of non-space characters (so a data: URL,
 * commas included, stays one candidate and is scheme-filtered
 * downstream like any other absolute reference), trailing commas
 * on the URL token are separators, and the descriptor run that
 * follows (width/density) is skipped up to the next comma.
 */
export function parseSrcsetCandidates(value: string): string[] {
  const candidates: string[] = [];
  let rest = value;
  for (;;) {
    rest = rest.replace(/^[\s,]+/, "");
    if (!rest) break;
    const urlMatch = /^\S+/.exec(rest)!;
    let url = urlMatch[0];
    rest = rest.slice(url.length);
    // A URL token ending in commas carried the separators with
    // it; those candidates have no descriptors.
    let hadTrailingComma = false;
    while (url.endsWith(",")) {
      url = url.slice(0, -1);
      hadTrailingComma = true;
    }
    if (url) candidates.push(url);
    if (hadTrailingComma) continue;
    const comma = rest.indexOf(",");
    if (comma === -1) break;
    rest = rest.slice(comma + 1);
  }
  return candidates;
}

/**
 * Local references carried by media/link tags. Every src/href/poster
 * attribute in a tag is collected: a <video> element can carry its
 * media on its own src attribute and a poster image at the same time,
 * and both must resolve. (Found live 2026-12-08: a published page
 * referenced a nonexistent assets/hero.mp4 from the <video> tag
 * itself and validation passed, because only img/script/link/source
 * tags were scanned.) Attribute values containing ">" are out of
 * scope for this scanner.
 *
 * Cycle 133 (Costa Azul re-proof #3, 2026-12-12): srcset candidates
 * are collected too, from the same tags (<img> and <source> carry
 * them). They were invisible before: the re-proof's page put every
 * photograph behind a <picture> element whose <source srcset>
 * named .webp variants, the agent never produced the three
 * instructor variants, and publication passed because only the
 * <img src> fallbacks — which existed — were ever extracted. A
 * browser commits to the srcset candidate it selects; when that
 * file is absent the image is broken and the valid fallback is
 * never fetched, so a missing candidate is an unresolved local
 * reference exactly like a missing src.
 */
export function extractHtmlReferences(html: string): string[] {
  const references: string[] = [];
  for (const tag of html.matchAll(tagPattern)) {
    for (const attribute of tag[0].matchAll(attributePattern)) {
      const value = attribute[2] ?? attribute[3] ?? attribute[4];
      if (typeof value === "string") references.push(value.replaceAll("&amp;", "&"));
    }
    for (const attribute of tag[0].matchAll(srcsetAttributePattern)) {
      const value = attribute[1] ?? attribute[2];
      if (typeof value === "string") {
        references.push(
          ...parseSrcsetCandidates(value.replaceAll("&amp;", "&")),
        );
      }
    }
  }
  return references;
}

const anchorTagPattern = /<a\b[^>]*>/gi;
const hrefAttributePattern = /(?<![-\w])href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

/**
 * Page-to-page links: the href of every <a> tag. These are part of
 * the site's dependency graph — a multi-page site's pages (and the
 * documents they offer, e.g. a PDF imprint) are reachable only
 * through them — so the deliverable closure follows them and the
 * reference gate judges them like any other local reference.
 * (Before cycle 126 <a> was not scanned at all, and a page could
 * link to a missing impressum.html or datenschutz.pdf and still
 * pass the gate: the A11-2 gap.)
 */
export function extractHtmlPageLinks(html: string): string[] {
  const references: string[] = [];
  for (const tag of html.matchAll(anchorTagPattern)) {
    for (const attribute of tag[0].matchAll(hrefAttributePattern)) {
      const value = attribute[1] ?? attribute[2] ?? attribute[3];
      if (typeof value === "string") references.push(value.replaceAll("&amp;", "&"));
    }
  }
  return references;
}

const styleBlockPattern = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;

/** Local references carried by url() tokens inside inline <style>
 * blocks, resolved relative to the document that contains them. */
export function extractInlineStyleReferences(html: string): string[] {
  const references: string[] = [];
  for (const block of html.matchAll(styleBlockPattern))
    references.push(...extractCssReferences(block[1] ?? ""));
  return references;
}

/** Every local reference an HTML document carries: media/link
 * references, page links and inline-style url() targets. */
function extractHtmlDocumentReferences(html: string): string[] {
  return [
    ...extractHtmlReferences(html),
    ...extractHtmlPageLinks(html),
    ...extractInlineStyleReferences(html),
  ];
}

/** Local references carried by CSS url() tokens, relative to the stylesheet itself. */
export function extractCssReferences(css: string): string[] {
  const references: string[] = [];
  for (const match of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (value) references.push(value);
  }
  return references;
}

/**
 * Deterministic entry-page selection for a workspace snapshot: a
 * root index.html wins; otherwise the index.html whose folder
 * subtree holds the most files (the substantial site, not a small
 * downloaded reference copy); ties break lexicographically. The
 * bridge technical review and the preview both use it, so what is
 * reviewed is exactly what is shown.
 */
export function selectSiteEntry(paths: readonly string[]): string | undefined {
  const candidates = paths.filter((p) => /(^|\/)index\.html$/i.test(p));
  if (!candidates.length) return undefined;
  const root = candidates.find((p) => !p.includes("/"));
  if (root) return root;
  const subtreeSize = (entry: string) => {
    const dir = entry.slice(0, entry.lastIndexOf("/") + 1);
    return paths.filter((p) => p.startsWith(dir)).length;
  };
  return [...candidates].sort((a, b) => subtreeSize(b) - subtreeSize(a) || (a < b ? -1 : 1))[0];
}

/**
 * The deliverable set of a snapshot: every file reachable from the
 * entry page through the site's own references, computed by
 * breadth-first traversal of the reference graph (HTML documents
 * contribute their media/link references, page links and
 * inline-style targets; stylesheets contribute their url()
 * targets; every other file is a leaf). A reference whose target
 * is absent from the snapshot adds no member — it is a missing
 * dependency, which the reference gate reports when it validates
 * the closure. Root-absolute and root-escaping references yield
 * no target here either; in a closure member they remain gate
 * problems, exactly as before.
 *
 * Deliberate limit: references constructed by JavaScript at
 * runtime cannot be followed statically. A script enters the set
 * through its <script src> and is parse/stub-gated as before, but
 * a file named only inside script strings is working material
 * unless some document or stylesheet also references it. The
 * model fails safe: such a file is excluded from the deliverable
 * rather than published unexamined.
 */
export function computeDeliverableClosure(
  files: ReadonlyMap<string, Uint8Array>,
  entry: string,
): Set<string> {
  const members = new Set<string>();
  if (!files.has(entry)) return members;
  const decoder = new TextDecoder();
  const queue = [entry];
  members.add(entry);
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head]!;
    const lower = current.toLowerCase();
    const isHtml = lower.endsWith(".html") || lower.endsWith(".htm");
    const isCss = lower.endsWith(".css");
    if (!isHtml && !isCss) continue;
    const text = decoder.decode(files.get(current)!);
    const references = isHtml
      ? extractHtmlDocumentReferences(text)
      : extractCssReferences(text);
    for (const raw of references) {
      const target = localReferenceTarget(current, raw);
      if (target === undefined || members.has(target) || !files.has(target)) continue;
      members.add(target);
      queue.push(target);
    }
  }
  return members;
}

/**
 * The deliverable subset of a snapshot as a file map: the entry
 * page's reference closure, with the snapshot's own bytes. Returns
 * undefined when the snapshot has no entry page at all — there is
 * no deliverable to publish, however many working files exist.
 */
export function selectDeliverableFiles(
  files: ReadonlyMap<string, Uint8Array>,
): Map<string, Uint8Array> | undefined {
  const entry = selectSiteEntry([...files.keys()]);
  if (!entry) return undefined;
  const closure = computeDeliverableClosure(files, entry);
  return new Map(
    [...closure].map((path) => [path, files.get(path)!] as const),
  );
}

/**
 * Every local reference in the snapshot's HTML and CSS must resolve to a file
 * in the snapshot. External (scheme or protocol-relative), fragment-only and
 * data references are exempt. `fromDir` limits which files generate
 * problems (references still resolve against the whole snapshot):
 * the bridge review gates only the deliverable site's folder, not
 * an agent's research downloads or scratch material elsewhere in
 * the workspace.
 */
export function validateProjectReferences(
  files: ReadonlyMap<string, Uint8Array>,
  options?: { fromDir?: string },
): ProjectProblem[] {
  const problems: ProjectProblem[] = [];
  const decoder = new TextDecoder();
  for (const [name, data] of files) {
    if (options?.fromDir && !name.startsWith(options.fromDir)) continue;
    const lower = name.toLowerCase();
    const isHtml = lower.endsWith(".html") || lower.endsWith(".htm");
    const isCss = lower.endsWith(".css");
    if (!isHtml && !isCss) continue;
    const references = isHtml ? extractHtmlDocumentReferences(decoder.decode(data)) : extractCssReferences(decoder.decode(data));
    for (const raw of references) {
      const target = referencePath(raw);
      if (target === undefined) continue;
      if (target.startsWith("/")) {
        problems.push({ file: name, reference: raw,
          detail: "Root-absolute references resolve outside the published preview; use a path relative to this file." });
        continue;
      }
      const resolved = resolveReference(name, target);
      if (resolved === undefined) {
        problems.push({ file: name, reference: raw, detail: "Reference escapes the project root." });
      } else if (!files.has(resolved)) {
        problems.push({ file: name, reference: raw,
          detail: `Does not resolve to a file in the project (resolved to "${resolved}").` });
      }
    }
  }
  return problems;
}

/**
 * Resolve a raw HTML/CSS reference to its snapshot path, or return
 * undefined when the reference is not a resolvable local file (external,
 * fragment-only, data, root-absolute, or escaping the project root).
 */
export function localReferenceTarget(fromFile: string, raw: string): string | undefined {
  const target = referencePath(raw);
  if (target === undefined || target.startsWith("/")) return undefined;
  return resolveReference(fromFile, target);
}

const anchorTargetPattern = /(?<![-\w])(?:id|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

/** The fragment targets a document offers: every element id and
 * every name attribute, matched exactly (fragment identifiers are
 * case-sensitive). */
function anchorTargetsOf(html: string): Set<string> {
  const targets = new Set<string>();
  for (const match of html.matchAll(anchorTargetPattern)) {
    const value = match[1] ?? match[2] ?? match[3];
    if (typeof value === "string" && value) targets.add(value.replaceAll("&amp;", "&"));
  }
  return targets;
}

/**
 * In-page anchor targets (cycle 129): every `<a href="#name">` with
 * a non-empty name must resolve to an element carrying that id (or
 * name) in the target document — the same document for a
 * fragment-only href, the linked page for `other.html#name` when
 * that page is part of the judged set. A nav that links to
 * sections the page never built passes every reference check
 * (the fragment is not a file reference, so referencePath skips
 * it) while every such link is dead in the delivered site —
 * battery attempt 14 build 1 shipped exactly that (nav anchors
 * #instructors / #gallery, no such sections), and A13-4 / A11-2
 * are the same family: the gate must exercise what the page
 * promises. Exemptions, deliberately few: href="#" and
 * whitespace-only fragments (placeholder links, no target
 * promised), and the fragment "top", which the HTML standard
 * defines as the top of the document whether or not an element
 * carries it. A missing target PAGE is not reported here — the
 * reference gate already names it; this check judges only
 * fragments on pages that exist in the set. There is no
 * data-attribute exemption: nothing in the codebase treats
 * data-* anchors as platform-controlled, so a JS-driven tab
 * promising a fragment must still ship the element it names.
 */
export function validateProjectAnchors(
  files: ReadonlyMap<string, Uint8Array>,
): ProjectProblem[] {
  const problems: ProjectProblem[] = [];
  const decoder = new TextDecoder();
  const targetsByFile = new Map<string, Set<string>>();
  const targetsOf = (name: string): Set<string> => {
    let targets = targetsByFile.get(name);
    if (!targets) {
      targets = anchorTargetsOf(decoder.decode(files.get(name)!));
      targetsByFile.set(name, targets);
    }
    return targets;
  };
  for (const [name, data] of files) {
    if (!/\.html?$/i.test(name)) continue;
    const reported = new Set<string>();
    for (const raw of extractHtmlPageLinks(decoder.decode(data))) {
      const href = raw.trim();
      const hashIndex = href.indexOf("#");
      if (hashIndex < 0) continue;
      const fragmentRaw = href.slice(hashIndex + 1);
      if (!fragmentRaw.trim()) continue;
      let fragment = fragmentRaw;
      try {
        fragment = decodeURIComponent(fragmentRaw);
      } catch { /* an undecodable fragment is judged as written */ }
      if (!fragment.trim() || fragment.toLowerCase() === "top") continue;
      const pathPart = href.slice(0, hashIndex).split("?", 1)[0]!;
      let targetFile = name;
      if (pathPart) {
        if (pathPart.startsWith("//") || scheme.test(pathPart)) continue;
        const resolved = localReferenceTarget(name, pathPart);
        if (resolved === undefined || !files.has(resolved)) continue;
        if (!/\.html?$/i.test(resolved)) continue;
        targetFile = resolved;
      }
      if (targetsOf(targetFile).has(fragment)) continue;
      const key = `${targetFile}#${fragment}`;
      if (reported.has(key)) continue;
      reported.add(key);
      problems.push({
        file: name,
        reference: raw,
        detail:
          targetFile === name
            ? `Anchor "#${fragment}" has no target in this page — no element carries that id or name, so the link leads nowhere. Add the section the link promises or remove the link.`
            : `Anchor "#${fragment}" has no target in "${targetFile}" — no element there carries that id or name, so the link leads nowhere. Add the section the link promises or remove the link.`,
      });
    }
  }
  return problems;
}

/**
 * Leftover agent build markers (cycle 129). The writing agent
 * assembles long files in chunks and marks chunk boundaries with
 * sentinel literals; a sentinel that survives into a delivered
 * file means the file was left unfinished exactly where the
 * marker stands — battery attempt 13 build 5 (main.js truncated
 * at the marker, recovered in-run), the cycle-121 incident (the
 * entry page WAS the bare marker), and battery attempt 14
 * build 1 (styles.css truncated mid-file at the marker, every
 * rule below it never written, review passed). The platform's
 * own writing paths define no chunk markers — the patch
 * applier takes base64 chunks with no in-band sentinel — so
 * the list below is the evidenced agent family, kept explicit
 * and conservative on purpose: exactly the sentinel the
 * incident record carries, in a list that is the extension
 * point if a sibling is ever evidenced. Generic patterns
 * (TODO-style) are deliberately NOT markers: legitimate site
 * copy may contain them.
 */
export const LEFTOVER_BUILD_MARKERS: readonly string[] = ["@@END@@"];

const textAssetPattern = /\.(?:html?|css|m?js|cjs|json|svg|xml|txt|webmanifest)$/i;

/** Delivered text assets must not carry a leftover build marker. */
export function validateProjectMarkers(
  files: ReadonlyMap<string, Uint8Array>,
): ProjectProblem[] {
  const problems: ProjectProblem[] = [];
  const decoder = new TextDecoder();
  for (const [name, data] of files) {
    if (!textAssetPattern.test(name)) continue;
    const text = decoder.decode(data);
    for (const marker of LEFTOVER_BUILD_MARKERS) {
      if (text.includes(marker))
        problems.push({
          file: name,
          detail: `Leftover build marker "${marker}" — the file was left unfinished where the marker stands. Complete the file and remove the marker.`,
        });
    }
  }
  return problems;
}

const formTagPattern = /<form\b[^>]*>/gi;
const scriptBlockPattern = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;

/** One attribute of a single tag, or null when absent. */
function tagAttribute(tag: string, name: string): string | null {
  const pattern = new RegExp(
    `(?<![-\\w])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`,
    "i",
  );
  const match = pattern.exec(tag);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? "";
}

/**
 * Submit bindings that wire a form generically, without naming
 * it: a submit listener on any element, an onsubmit assignment,
 * or a lookup of the form element itself. A script carrying one
 * of these is treated as wiring the deliverable's forms — the
 * static gate cannot prove WHICH form a generic listener
 * serves, and per-form precision beyond this point belongs to
 * the runtime review the backlog keeps as a separate item.
 */
const GENERIC_SUBMIT_BINDINGS: readonly RegExp[] = [
  /addEventListener\(\s*["']submit["']/,
  /\.onsubmit\s*=/,
  /querySelector(?:All)?\(\s*["']form\b/,
  /getElementsByTagName\(\s*["']form["']/,
  /\bdocument\.forms\b/,
];

/**
 * Form submit behaviour (stability backlog, battery attempt 13
 * build 4 watch item): a delivered form must DO something when
 * used. The incident site's booking form had no handler at all
 * — the agent's own closing admitted the validation and
 * confirmation script "was never written", pressing the button
 * did nothing — and the review gate passed both versions,
 * because the gate judged references, syntax, anchors and
 * markers, never behaviour. Attempt 5 build 5 is the same
 * family (forms declared handler-less in the delivered site).
 * A form counts as handled when ANY of these holds:
 *  - it carries an action that is not empty and not "#"
 *    (a real endpoint, a page, a mailto: — the back-end's
 *    absence is the accepted caveat family; the form still
 *    submits somewhere);
 *  - it carries an inline onsubmit attribute;
 *  - a script in the judged set binds submit generically
 *    (GENERIC_SUBMIT_BINDINGS);
 *  - the form has an id and a script in the judged set
 *    references that id (quoted or as a #selector).
 * Anything else is a form whose only effect is reloading the
 * page — the deliverable promising an interaction it does not
 * contain, the same standard the anchor gate applies to
 * links. Scripts are collected from the judged set only
 * (external members plus inline blocks), so a handler living
 * in an unreachable working file wires nothing, exactly as
 * the closure scoping intends. The companion defect from the
 * same incident — an existing script throwing at interaction
 * time — is NOT judged here: parse-level checks cannot see
 * it, and it stays with the runtime-review backlog item.
 */
export function validateProjectForms(
  files: ReadonlyMap<string, Uint8Array>,
): ProjectProblem[] {
  const problems: ProjectProblem[] = [];
  const decoder = new TextDecoder();
  const scriptTexts: string[] = [];
  for (const [name, data] of files) {
    if (/\.(?:m?js|cjs)$/i.test(name)) scriptTexts.push(decoder.decode(data));
  }
  const genericBinding = (scripts: string) =>
    GENERIC_SUBMIT_BINDINGS.some((pattern) => pattern.test(scripts));
  for (const [name, data] of files) {
    if (!/\.html?$/i.test(name)) continue;
    const html = decoder.decode(data);
    const inline = [...html.matchAll(scriptBlockPattern)]
      .map((match) => match[1] ?? "")
      .join("\n");
    const scripts = [...scriptTexts, inline].join("\n");
    const anyGeneric = genericBinding(scripts);
    let formIndex = 0;
    for (const match of html.matchAll(formTagPattern)) {
      formIndex += 1;
      const tag = match[0];
      const action = tagAttribute(tag, "action");
      if (action !== null && action.trim() !== "" && action.trim() !== "#") continue;
      if (tagAttribute(tag, "onsubmit") !== null) continue;
      if (anyGeneric) continue;
      const id = tagAttribute(tag, "id");
      if (
        id &&
        (scripts.includes(`"${id}"`) ||
          scripts.includes(`'${id}'`) ||
          scripts.includes(`#${id}`))
      ) {
        continue;
      }
      problems.push({
        file: name,
        reference: id ? `#${id}` : `form ${formIndex}`,
        detail:
          "Form has no handler: it carries no action and no script in the deliverable binds a submit handler for it, so using it would only reload the page. Give the form an action, or wire a submit handler that validates and confirms in the page.",
      });
    }
  }
  return problems;
}

/**
 * Responsive stylesheet gate (cycle 131, battery attempt 14
 * Costa Azul re-proof). The re-proof's Part A version published
 * and passed review with a 9,332-char stylesheet containing ZERO
 * @media blocks — the responsive rules the run believed it had
 * written never reached the delivered file — so the navigation
 * overflowed at phone widths while every existing gate stayed
 * silent: references, anchors, markers, forms, HTML and scripts
 * all judge presence and syntax, never whether the delivered CSS
 * can adapt layout at all.
 *
 * The trigger is the site's own claim: a page that declares
 * `<meta name="viewport" content="width=device-width…">` states
 * that the layout targets device widths. When such a page ships
 * and the deliverable's CSS (linked stylesheets in the closure
 * plus inline <style> blocks) contains no width-based @media or
 * @container rule anywhere, the layout cannot respond to a
 * narrow viewport — fixed desktop rules apply at every width.
 * A deliverable with no viewport declaration makes no such
 * claim and is not judged here; a deliverable with no CSS at
 * all has nothing to judge (its pages are unstyled for other
 * gates' reasons, not this one's).
 */
export function validateProjectResponsiveStyles(
  files: ReadonlyMap<string, Uint8Array>,
): ProjectProblem[] {
  const decoder = new TextDecoder();
  let declaresViewport = false;
  const cssTexts: string[] = [];
  const styleBlockPattern = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  for (const [name, data] of files) {
    if (/\.css$/i.test(name)) {
      cssTexts.push(decoder.decode(data));
      continue;
    }
    if (!/\.html?$/i.test(name)) continue;
    const html = decoder.decode(data);
    if (
      /<meta\b[^>]*\bname\s*=\s*["']viewport["'][^>]*>/i.test(html) &&
      /width\s*=\s*device-width/i.test(html)
    )
      declaresViewport = true;
    for (const match of html.matchAll(styleBlockPattern))
      if (match[1]) cssTexts.push(match[1]);
  }
  if (!declaresViewport || !cssTexts.length) return [];
  const css = cssTexts.join("\n");
  if (/@media[^{]*\(\s*(?:max|min)-width\s*:/i.test(css)) return [];
  if (/@container[^{]*\(\s*(?:max|min)-width\s*:/i.test(css)) return [];
  const firstCss = [...files.keys()].find((name) => /\.css$/i.test(name));
  return [
    {
      file: firstCss ?? "index.html",
      detail:
        "The pages declare a mobile viewport (width=device-width) but no delivered stylesheet contains a width-based @media or @container rule, so the layout cannot adapt to phone or tablet widths and desktop-width rules (navigation, grids, hero type) apply unchanged at 375px. Add responsive rules — for example @media (max-width: 700px) — that adapt the navigation, grids and typography to narrow widths, in the stylesheet the pages actually load.",
    },
  ];
}

/** Basic document sanity for the managed website path: every HTML page must be a complete document. */
export function validateProjectHtml(
  files: ReadonlyMap<string, Uint8Array>,
  options?: { fromDir?: string },
): ProjectProblem[] {
  const problems: ProjectProblem[] = [];
  const decoder = new TextDecoder();
  for (const [name, data] of files) {
    if (options?.fromDir && !name.startsWith(options.fromDir)) continue;
    if (!/\.html?$/i.test(name)) continue;
    const text = decoder.decode(data);
    if (!/<!doctype\s+html/i.test(text)) problems.push({ file: name, detail: "Missing <!doctype html> declaration." });
    if (!/<html(?:\s[^>]*)?>/i.test(text)) problems.push({ file: name, detail: "Missing <html> root element." });
    if (!/<\/html\s*>/i.test(text)) problems.push({ file: name, detail: "Missing closing </html> tag." });
  }
  return problems;
}

export function formatProjectProblems(problems: readonly ProjectProblem[]): string {
  const shown = problems.slice(0, 50).map((problem) => problem.reference !== undefined
    ? `- ${problem.file}: "${problem.reference}" - ${problem.detail}`
    : `- ${problem.file}: ${problem.detail}`);
  if (problems.length > shown.length) shown.push(`- ... and ${problems.length - shown.length} more`);
  return shown.join("\n");
}

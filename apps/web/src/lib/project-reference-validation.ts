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
 * Whether a snapshot path lives under a backup-copy folder: a
 * path segment that names the tree a copy of another tree (a
 * `backups/` folder, a `site-before-booking-091856/` pre-edit
 * copy, a `-copy` / `-old` shadow) or a scratch/temporary tree
 * (`scratch/`, `tmp/`, `temp/` — the same class the worker
 * snapshot excludes at the top level; added in the v2 scenario
 * coverage, ChatGPT reply #8, 2026-12-17, after a probe showed
 * a top-level scratch copy entering the snapshot and standing
 * as an entry candidate). The vocabulary is matched per
 * segment, case-insensitively, and is deliberately narrow —
 * it names copies and scratch, not content — because in
 * selection it only ever DEPRIORITIZES a candidate entry page
 * (see selectSiteEntry); it never excludes a file from a
 * snapshot or a closure. (Its one harder use is the
 * publication guard in project-worker-artifacts.ts, which
 * refuses only when the reviewed entry has vanished AND the
 * sole remaining candidate is such a copy.)
 */
export function isBackupCopyPath(path: string): boolean {
  return path.split("/").some((segment) => {
    const s = segment.toLowerCase();
    if (
      s === "backup" || s === "backups" || s === "bak" ||
      s === "old" || s === "orig" ||
      s === "scratch" || s === "tmp" || s === "temp"
    )
      return true;
    if (
      s.startsWith("backup-") || s.startsWith("backup_") ||
      s.startsWith("backups-") || s.startsWith("backups_") ||
      s.startsWith("old-") || s.startsWith("old_")
    )
      return true;
    if (
      s.includes("-before-") || s.includes("_before_") ||
      s.endsWith("-before") || s.endsWith("_before") ||
      s.endsWith("-old") || s.endsWith("_old")
    )
      return true;
    if (/(?:^|[-_])copy(?:[-_]|$)/.test(s)) return true;
    return false;
  });
}

/**
 * Deterministic entry-page selection for a workspace snapshot: a
 * root index.html wins; otherwise the index.html whose folder
 * subtree holds the most files (the substantial site, not a small
 * downloaded reference copy); ties break lexicographically. The
 * bridge technical review and the preview both use it, so what is
 * reviewed is exactly what is shown.
 *
 * Backup copies never shadow the working site (battery attempt
 * 16, Munich re-proof on cycle 142, 2026-12-17): a modification
 * run that first copies the site into
 * `backups/site-before-booking-<time>/` and then edits
 * `site/index.html` leaves TWO complete candidate subtrees of
 * equal size, and the lexicographic tie-break picked
 * `backups/…` — so the pre-change copy was published, reviewed
 * and promoted as the new version while the edited site never
 * reached the preview, and the run closed as a success. A
 * backup-named candidate is therefore considered only when no
 * non-backup candidate exists at all (a project that genuinely
 * lives under such a folder still publishes); the publication
 * gate in project-worker-artifacts.ts additionally refuses any
 * snapshot whose selected entry moved away from the reviewed
 * version's entry while that entry still exists, so a shadow
 * copy under an unrecognized name fails loudly instead of
 * silently replacing the site.
 */
export function selectSiteEntry(paths: readonly string[]): string | undefined {
  const candidates = paths.filter((p) => /(^|\/)index\.html$/i.test(p));
  if (!candidates.length) return undefined;
  const working = candidates.filter((p) => !isBackupCopyPath(p));
  const pool = working.length ? working : candidates;
  const root = pool.find((p) => !p.includes("/"));
  if (root) return root;
  const subtreeSize = (entry: string) => {
    const dir = entry.slice(0, entry.lastIndexOf("/") + 1);
    return paths.filter((p) => p.startsWith(dir)).length;
  };
  return [...pool].sort((a, b) => subtreeSize(b) - subtreeSize(a) || (a < b ? -1 : 1))[0];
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

/**
 * The sentinel family (cycle 147, item 5): an uppercase token
 * wrapped in a pair of double at-signs. @@END@@ was the only
 * evidenced member at cycle 129; battery attempt 20 build 3
 * evidenced the sibling — the agent scaffolded around
 * @@SLOT@@, and the delivered stylesheet WAS the bare token
 * while the entry page ended with it, invisible to every
 * validator because the literal list held only @@END@@.
 * The shape stays deliberately narrow so legitimate content
 * cannot collide with it: the token must be uppercase-led
 * (spec-notation names like @@iterator carry no closing pair
 * and are lowercase besides), must be closed by a second @@
 * immediately after the token (an email-style "name @@ host"
 * or a bare "@@" in prose has no such pair), and template
 * delimiters ({{ }} and friends) are a different alphabet
 * entirely. A token that matches is a scaffold sentinel the
 * agent left standing, in whatever file it stands in.
 */
export const LEFTOVER_BUILD_MARKER_PATTERN = /@@([A-Z][A-Z0-9_]{1,30})@@/g;

/**
 * A file whose ENTIRE content is one placeholder token (cycle
 * 147, item 5): the whole-file form of the same unfinished
 * state — the cycle-121 entry page that was the bare marker,
 * attempt 20 build 3's 9-byte @@SLOT@@ stylesheet, and the
 * Munich qualification shape, six deliverable files created
 * as literal FILL_<basename> stubs and never filled. Two
 * evidenced spellings: a sentinel token from the family
 * above, and FILL_ followed by the name the scaffold was
 * standing in for. The match is against the trimmed content,
 * so a trailing newline does not rescue a stub; anything
 * longer, or carrying any second token, is judged by the
 * standing-marker scan and the other gates instead — a real
 * file that merely MENTIONS a placeholder is not a stub.
 */
const PLACEHOLDER_FILE_PATTERN = /^(@@[A-Z][A-Z0-9_]{1,30}@@|FILL_[A-Za-z0-9][A-Za-z0-9._-]{0,120})$/;

/** The placeholder token a file consists of, or null when the
 *  file carries any real content alongside it. */
export function placeholderFileToken(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return PLACEHOLDER_FILE_PATTERN.test(trimmed) ? trimmed : null;
}

const textAssetPattern = /\.(?:html?|css|m?js|cjs|json|svg|xml|txt|webmanifest)$/i;

/** Delivered text assets must not carry a leftover build
 *  marker, and no delivered text asset may consist of a
 *  single placeholder token. */
export function validateProjectMarkers(
  files: ReadonlyMap<string, Uint8Array>,
): ProjectProblem[] {
  const problems: ProjectProblem[] = [];
  const decoder = new TextDecoder();
  for (const [name, data] of files) {
    if (!textAssetPattern.test(name)) continue;
    const text = decoder.decode(data);
    const placeholder = placeholderFileToken(text);
    if (placeholder) {
      problems.push({
        file: name,
        detail: `Unresolved placeholder: the file's entire content is the single placeholder token "${placeholder}" — the file was scaffolded but never written. Write the complete file.`,
      });
      continue;
    }
    const reported = new Set<string>();
    for (const marker of LEFTOVER_BUILD_MARKERS) {
      if (text.includes(marker)) {
        reported.add(marker);
        problems.push({
          file: name,
          detail: `Leftover build marker "${marker}" — the file was left unfinished where the marker stands. Complete the file and remove the marker.`,
        });
      }
    }
    for (const match of text.matchAll(LEFTOVER_BUILD_MARKER_PATTERN)) {
      const marker = match[0];
      if (reported.has(marker)) continue;
      reported.add(marker);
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

/**
 * Zero-rules stylesheet gate (cycle 151, battery attempt 23
 * build 5): the CSS analogue of the scripts gate's
 * zero-statements check (validateProjectScripts — a comment-only
 * main.js "contains no executable code"). Build 5 delivered a
 * styles.css holding a single placeholder comment line: every
 * existing gate judged it by effect or not at all — the markers
 * scan sees no sentinel in a plain comment, and the responsive
 * gate fires only when a page declares a viewport — so no check
 * named the file itself as unwritten. A delivered stylesheet
 * whose entire content is comments or whitespace (an empty file
 * included) carries no style rules and is not a deliverable;
 * anything carrying at least one real rule, at-rule or other
 * content is judged by the other gates instead.
 */
export function validateProjectStyles(
  files: ReadonlyMap<string, Uint8Array>,
): ProjectProblem[] {
  const problems: ProjectProblem[] = [];
  const decoder = new TextDecoder();
  for (const [name, data] of files) {
    if (!/\.css$/i.test(name)) continue;
    const text = decoder.decode(data);
    if (text.replace(/\/\*[\s\S]*?\*\//g, "").trim()) continue;
    problems.push({
      file: name,
      detail:
        "The stylesheet contains no style rules — its entire content is comments or whitespace, so the file was scaffolded but never written. Write the complete stylesheet.",
    });
  }
  return problems;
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

/* ------------------------------------------------------------------ */
/* Fixed-overlay composition — backlog item 12 (cycle 135).           */
/*                                                                    */
/* The defect class: a viewport-covering fixed overlay (the mobile   */
/* menu: position:fixed with inset:0) sits inside an ancestor that   */
/* acquires filter, backdrop-filter, transform or perspective in     */
/* some state (classically a header that gains backdrop-filter when  */
/* the page scrolls). Per the CSS specifications, any of those       */
/* properties makes the ancestor the containing block for ALL its    */
/* descendants, fixed-position ones included — so the moment the     */
/* state applies, the overlay's inset:0 resolves against the         */
/* ancestor's box instead of the viewport and the open menu          */
/* collapses into the header strip: white links overflowing onto     */
/* light page content, first items clipped above the viewport.       */
/* Costa Azul re-proof #3 (the open-state rule repainted the header  */
/* but never declared backdrop-filter, so the blur stayed in force)  */
/* and re-proof #5 (no neutralizing rule at all) shipped it;         */
/* re-proof #4 carried an effective open-state reset               */
/* (body.menu-open .site-header { backdrop-filter: none }) and       */
/* rendered correctly. Every other gate judges text — references,    */
/* anchors, markers, forms, responsive-rule presence — and none     */
/* computes this composition, so this gate computes it statically:   */
/*                                                                    */
/*  - the deliverable's HTML is parsed into an element tree, so an   */
/*    overlay's ancestor chain is the document's own;                */
/*  - the deliverable's CSS is parsed into rules (selectors,         */
/*    declarations, @media width intervals, source order), and an    */
/*    element is a viewport-covering fixed overlay when the          */
/*    cascaded geometry of the rules matching it is position:fixed   */
/*    with all four inset edges at zero (or the equivalent           */
/*    top/left + 100% width/height form);                            */
/*  - the deliverable's JS is the evidence for where state classes   */
/*    land: classList add/toggle/remove calls whose receiver         */
/*    resolves statically (document.body, document.documentElement,  */
/*    or a variable bound to querySelector / querySelectorAll /      */
/*    getElementById with a single-compound selector) place their    */
/*    class on the resolved elements. An element's judged class set  */
/*    is its static classes plus every class the JS places on it,    */
/*    minus classes the menu-opening handler itself removes (a       */
/*    removal credited only from the handler group that places a     */
/*    class the overlay's show rule needs — a scroll handler's       */
/*    conditional toggle is an addition, never a removal, because    */
/*    it does not run when the menu opens);                          */
/*  - for each ancestor and each containing-block property, the      */
/*    cascaded value under that judged assignment decides: a         */
/*    winning value that creates a containing block, with no         */
/*    neutralization that actually wins the cascade in the open      */
/*    state, is a problem naming the composition. A neutralization   */
/*    is credited only when its selector can match in the open       */
/*    state under the JS placement evidence (a reset whose state     */
/*    class the JS puts on the ancestor itself, where the selector   */
/*    needs it on a strict ancestor, can never match) and it wins    */
/*    the cascade (specificity, !important, source order) over the   */
/*    hazard declaration.                                            */
/*                                                                    */
/* Deliberate limits, in the open:                                   */
/*  - states are modelled as the union of JS-evidenced placements    */
/*    per element; two state classes that can never coexist in the   */
/*    running site are still judged together, so a neutralization    */
/*    keyed on a state mutually exclusive with the open state        */
/*    would be credited wrongly. The evidenced builds key their      */
/*    resets on the open state itself, which the union models        */
/*    exactly.                                                       */
/*  - a hazard class whose placement the JS does not resolve         */
/*    (event targets, loop variables, closest() results) is treated  */
/*    as able to land on the ancestor — the gate refuses rather      */
/*    than clears a composition it cannot prove safe — while a       */
/*    neutralization is never credited on unresolved placement.      */
/*  - inline style attributes, classes set through className or      */
/*    setAttribute('class', …), runtime-constructed selectors, and   */
/*    layout the CSS expresses only through calc()/var() geometry    */
/*    are not traced; a var()-valued declaration of a containing-    */
/*    block property is treated as creating the block, because its   */
/*    resolved value cannot be proven neutral statically.            */
/*  - rules whose final compound carries a pseudo-element style      */
/*    the pseudo box, not the element, and are ignored for the       */
/*    element's own properties on both sides. A rule whose           */
/*    selector carries a dynamic pseudo-class (:hover, :focus, …)   */
/*    can declare a hazard (the state can occur while the menu is    */
/*    open) but is never credited as a neutralization, because the   */
/*    open state does not guarantee it.                              */
/*                                                                    */
/* Cycle 136 (slice 8) generalizes the judged geometry. Attempt 15,  */
/* build 2 (Zahnarztpraxis Isar) shipped a menu this gate never      */
/* evaluated: at phone widths the nav is position:fixed with         */
/* inset:68px 0 0 0 — offset below the header, not viewport-         */
/* covering — inside a sticky header that carries backdrop-filter    */
/* in every state, with no open-state neutralization. The header     */
/* is therefore the nav's containing block: the nav's top edge       */
/* lands 68px below the header's top and its bottom edge at the      */
/* header's bottom edge (the header box is 68px tall at that         */
/* width), so its height computes to zero and the open menu is       */
/* invisible. The rule the incident exposes: an element whose        */
/* height is derived from opposing insets (top and bottom both       */
/* anchored to non-auto values, and no cascaded height of its own)   */
/* is sized by inset resolution exactly as a covering overlay is,    */
/* so the gate judges it by the same ancestor test. A cascaded       */
/* non-auto height exempts the element: with top, bottom and         */
/* height all set the box is over-constrained, the bottom edge is    */
/* ignored, and the height cannot collapse.                          */
/*                                                                    */
/* Scope left out, deliberately: a fixed element anchored on a       */
/* single vertical edge, or opposed only horizontally, whose         */
/* height comes from a rule or from its content (the fixed toolbar   */
/* of cycle 135, a bottom bar, a floating action button) is also     */
/* positioned against a containing-block ancestor in a real          */
/* browser, but its size cannot collapse, and the evidenced builds   */
/* place such bars against full-width ancestors, where the           */
/* composition renders as intended; cycle 135 scoped the toolbar     */
/* out by construction and this cycle does not relitigate that.      */
/* Horizontal opposition inside a narrow ancestor can still          */
/* mis-size a width the same way; no evidenced build ships it,       */
/* and it is recorded here as a known uncovered shape rather than    */
/* claimed covered.                                                  */
/* ------------------------------------------------------------------ */

/** Properties that make an element the containing block for its
 * fixed-position descendants when their value is not neutral.
 * Vendor-prefixed spellings are aliases of the same property in
 * every current engine and are normalized onto these names. */
const CONTAINING_BLOCK_PROPERTIES: readonly string[] = [
  "filter",
  "backdrop-filter",
  "transform",
  "translate",
  "rotate",
  "scale",
  "perspective",
  "will-change",
];

interface OverlayDeclaration {
  property: string;
  value: string;
  important: boolean;
}

interface OverlayCompound {
  tag?: string;
  id?: string;
  classes: string[];
  attributes: { name: string; value?: string }[];
  nots: OverlayCompound[];
  /** Structural pseudo-classes that can be evaluated against the tree. */
  structural: { kind: string; a: number; b: number }[];
  /** A dynamic or unmodelled pseudo-class is present: the rule may
   * declare a hazard but can never be credited as a neutralization. */
  blocksCredit: boolean;
  /** The compound carries a pseudo-element (::before, …): a rule
   * whose final compound does styles the pseudo box, not the
   * element itself. */
  pseudoElement: boolean;
  specificity: [number, number, number];
}

interface OverlaySelector {
  text: string;
  compounds: OverlayCompound[];
  /** combinators[i] joins compounds[i] (left) to compounds[i + 1]. */
  combinators: string[];
  pseudoElement: boolean;
  blocksCredit: boolean;
  specificity: [number, number, number];
}

interface OverlayCssRule {
  selectors: OverlaySelector[];
  declarations: OverlayDeclaration[];
  order: number;
  minWidth: number;
  maxWidth: number;
  file: string;
}

interface OverlayElement {
  tag: string;
  id?: string;
  attributes: Map<string, string>;
  staticClasses: Set<string>;
  parent?: OverlayElement;
  children: OverlayElement[];
}

const OVERLAY_VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);
const OVERLAY_RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title"]);

/** Parse one HTML document into an element tree, collecting its
 * inline styles, stylesheet links and scripts in document order. */
function parseOverlayDocument(html: string): {
  root: OverlayElement;
  parts: { kind: "link" | "style" | "script"; href?: string; text?: string; position: number }[];
} {
  const root: OverlayElement = {
    tag: "#document",
    attributes: new Map(),
    staticClasses: new Set(),
    children: [],
  };
  const parts: { kind: "link" | "style" | "script"; href?: string; text?: string; position: number }[] = [];
  const stack: OverlayElement[] = [root];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const end = html.indexOf(">", lt + 2);
      i = end === -1 ? html.length : end + 1;
      continue;
    }
    const tagMatch = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(lt, lt + 80));
    if (!tagMatch) {
      i = lt + 1;
      continue;
    }
    const closing = tagMatch[1] === "/";
    const tag = tagMatch[2]!.toLowerCase();
    // Find the tag's closing ">", respecting quoted attribute values.
    let j = lt + tagMatch[0].length;
    let quote = "";
    while (j < html.length) {
      const ch = html[j]!;
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
      j += 1;
    }
    const inner = html.slice(lt + tagMatch[0].length, j);
    i = j + 1;
    if (closing) {
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k]!.tag === tag) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    const attributes = new Map<string, string>();
    for (const attr of inner.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
      attributes.set(attr[1]!.toLowerCase(), (attr[2] ?? attr[3] ?? attr[4] ?? "").replaceAll("&amp;", "&"));
    }
    const element: OverlayElement = {
      tag,
      id: attributes.get("id") || undefined,
      attributes,
      staticClasses: new Set((attributes.get("class") ?? "").split(/\s+/).filter(Boolean)),
      parent: stack[stack.length - 1],
      children: [],
    };
    stack[stack.length - 1]!.children.push(element);
    if (tag === "link" && /stylesheet/i.test(attributes.get("rel") ?? "") && attributes.get("href"))
      parts.push({ kind: "link", href: attributes.get("href")!, position: lt });
    if (OVERLAY_RAW_TEXT_TAGS.has(tag)) {
      const closeStart = html.toLowerCase().indexOf(`</${tag}`, i);
      const content = closeStart === -1 ? html.slice(i) : html.slice(i, closeStart);
      if (tag === "style") parts.push({ kind: "style", text: content, position: lt });
      if (tag === "script") {
        const src = attributes.get("src");
        parts.push({ kind: "script", href: src || undefined, text: src ? undefined : content, position: lt });
      }
      if (closeStart === -1) break;
      const closeEnd = html.indexOf(">", closeStart);
      i = closeEnd === -1 ? html.length : closeEnd + 1;
      continue;
    }
    if (!OVERLAY_VOID_TAGS.has(tag) && !/\/\s*$/.test(inner)) stack.push(element);
  }
  return { root, parts };
}

function overlayElementsIn(root: OverlayElement): OverlayElement[] {
  const elements: OverlayElement[] = [];
  const walk = (element: OverlayElement) => {
    for (const child of element.children) {
      elements.push(child);
      walk(child);
    }
  };
  walk(root);
  return elements;
}

/* ---------------- CSS parsing ---------------- */

function normalizeOverlayProperty(property: string): string {
  return property.trim().toLowerCase().replace(/^-(?:webkit|moz|ms|o)-/, "");
}

/** The width interval a @media prelude allows, from its min/max
 * width features (em/rem at the 16px reference size). Features the
 * parser does not model leave the interval unbounded on their side:
 * the rule is treated as able to apply at some width. */
function overlayMediaInterval(prelude: string, base: { min: number; max: number }): { min: number; max: number } {
  let { min, max } = base;
  for (const match of prelude.matchAll(/\(\s*(min|max)-width\s*:\s*([0-9.]+)\s*(px|em|rem)\s*\)/gi)) {
    const value = Number.parseFloat(match[2]!) * (match[3]!.toLowerCase() === "px" ? 1 : 16);
    if (match[1]!.toLowerCase() === "min") min = Math.max(min, value);
    else max = Math.min(max, value);
  }
  return { min, max };
}

function parseOverlayDeclarations(block: string): OverlayDeclaration[] {
  const declarations: OverlayDeclaration[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  const flush = (end: number) => {
    const part = block.slice(start, end);
    const colon = part.indexOf(":");
    if (colon === -1) return;
    const property = normalizeOverlayProperty(part.slice(0, colon));
    if (!property) return;
    let value = part.slice(colon + 1).trim();
    let important = false;
    if (/!important\s*$/i.test(value)) {
      important = true;
      value = value.replace(/!important\s*$/i, "").trim();
    }
    value = value.replace(/\s+/g, " ").toLowerCase();
    if (property === "inset" && !value.includes("(")) {
      // Expand the shorthand so geometry is judged on longhands:
      // 1 value → all edges; 2 → vertical/horizontal; 3 → top,
      // horizontal, bottom; 4 → top/right/bottom/left.
      const edges = value.split(" ");
      if (edges.length >= 1 && edges.length <= 4) {
        const [top, right, bottom, left] =
          edges.length === 1 ? [edges[0], edges[0], edges[0], edges[0]] :
          edges.length === 2 ? [edges[0], edges[1], edges[0], edges[1]] :
          edges.length === 3 ? [edges[0], edges[1], edges[2], edges[1]] :
          edges;
        declarations.push(
          { property: "top", value: top!, important },
          { property: "right", value: right!, important },
          { property: "bottom", value: bottom!, important },
          { property: "left", value: left!, important },
        );
        return;
      }
    }
    declarations.push({ property, value, important });
  };
  for (let k = 0; k < block.length; k++) {
    const ch = block[k]!;
    if (quote) {
      if (ch === quote && block[k - 1] !== "\\") quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === ";" && depth === 0) {
      flush(k);
      start = k + 1;
    }
  }
  flush(block.length);
  return declarations;
}

/** Parse an An+B micro-syntax (odd / even / integer / n forms). */
function parseNth(raw: string): { a: number; b: number } | undefined {
  const value = raw.replace(/\s+/g, "").toLowerCase();
  if (value === "odd") return { a: 2, b: 1 };
  if (value === "even") return { a: 2, b: 0 };
  if (/^[+-]?\d+$/.test(value)) return { a: 0, b: Number.parseInt(value, 10) };
  const match = /^([+-]?\d*)n(?:([+-]\d+))?$/.exec(value);
  if (!match) return undefined;
  const a = match[1] === "" || match[1] === "+" ? 1 : match[1] === "-" ? -1 : Number.parseInt(match[1]!, 10);
  return { a, b: match[2] ? Number.parseInt(match[2], 10) : 0 };
}

function parseOverlayCompound(text: string): OverlayCompound {
  const compound: OverlayCompound = {
    classes: [],
    attributes: [],
    nots: [],
    structural: [],
    blocksCredit: false,
    pseudoElement: false,
    specificity: [0, 0, 0],
  };
  let i = 0;
  const tagMatch = /^(\*|[a-zA-Z][\w-]*)/.exec(text);
  if (tagMatch) {
    if (tagMatch[1] !== "*") {
      compound.tag = tagMatch[1]!.toLowerCase();
      compound.specificity[2] += 1;
    }
    i = tagMatch[0].length;
  }
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "." || ch === "#") {
      const name = /^[\w-]+/.exec(text.slice(i + 1))?.[0];
      if (!name) break;
      if (ch === ".") {
        compound.classes.push(name);
        compound.specificity[1] += 1;
      } else {
        compound.id = name;
        compound.specificity[0] += 1;
      }
      i += 1 + name.length;
      continue;
    }
    if (ch === "[") {
      const close = text.indexOf("]", i);
      if (close === -1) break;
      const inside = text.slice(i + 1, close).trim();
      const attrMatch = /^([^\s~|^$*=\]]+)\s*(?:(~=|\|=|\^=|\$=|\*=|=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?/.exec(inside);
      if (attrMatch) {
        compound.attributes.push({
          name: attrMatch[1]!.toLowerCase(),
          value: attrMatch[2] === "=" ? (attrMatch[3] ?? attrMatch[4] ?? attrMatch[5]) : undefined,
        });
        compound.specificity[1] += 1;
      }
      i = close + 1;
      continue;
    }
    if (ch === ":") {
      const pseudoElement = text[i + 1] === ":";
      const nameMatch = /^[a-zA-Z-]+/.exec(text.slice(i + (pseudoElement ? 2 : 1)));
      if (!nameMatch) break;
      const name = nameMatch[0].toLowerCase();
      i += (pseudoElement ? 2 : 1) + nameMatch[0].length;
      let args: string | undefined;
      if (text[i] === "(") {
        let depth = 0;
        let k = i;
        for (; k < text.length; k++) {
          if (text[k] === "(") depth += 1;
          else if (text[k] === ")") {
            depth -= 1;
            if (depth === 0) break;
          }
        }
        args = text.slice(i + 1, k);
        i = k + 1;
      }
      if (pseudoElement) {
        compound.specificity[2] += 1;
        compound.pseudoElement = true;
        continue;
      }
      compound.specificity[1] += 1;
      if (name === "not" && args !== undefined) {
        const inner = parseOverlayCompound(args.trim());
        compound.nots.push(inner);
        compound.specificity[0] += inner.specificity[0];
        compound.specificity[1] += inner.specificity[1];
        compound.specificity[2] += inner.specificity[2];
        if (inner.blocksCredit) compound.blocksCredit = true;
      } else if (name === "root") {
        compound.structural.push({ kind: "root", a: 0, b: 0 });
      } else if (name === "first-child" || name === "last-child" || name === "only-child") {
        compound.structural.push({ kind: name, a: 0, b: 0 });
      } else if ((name === "nth-child" || name === "nth-last-child") && args !== undefined) {
        const nth = parseNth(args);
        if (nth) compound.structural.push({ kind: name, a: nth.a, b: nth.b });
        else compound.blocksCredit = true;
      } else {
        // Dynamic or unmodelled pseudo-class (:hover, :focus,
        // :checked, …): the state can occur while an overlay is
        // open, so it never suppresses a hazard — and it is never
        // credited as a neutralization.
        compound.blocksCredit = true;
      }
      continue;
    }
    i += 1;
  }
  return compound;
}

function parseOverlaySelector(text: string): OverlaySelector {
  const compounds: OverlayCompound[] = [];
  const combinators: string[] = [];
  let depth = 0;
  let quote = "";
  let current = "";
  let pendingCombinator = "";
  const flushCompound = () => {
    const trimmed = current.trim();
    current = "";
    if (!trimmed) return;
    if (compounds.length) combinators.push(pendingCombinator || " ");
    compounds.push(parseOverlayCompound(trimmed));
    pendingCombinator = "";
  };
  for (let k = 0; k < text.length; k++) {
    const ch = text[k]!;
    if (quote) {
      current += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "[" || ch === "(") depth += 1;
    if (ch === "]" || ch === ")") depth -= 1;
    if (depth === 0 && (ch === ">" || ch === "+" || ch === "~")) {
      flushCompound();
      pendingCombinator = ch;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      flushCompound();
      if (compounds.length && !pendingCombinator) pendingCombinator = " ";
      continue;
    }
    current += ch;
  }
  flushCompound();
  const specificity: [number, number, number] = [0, 0, 0];
  let pseudoElement = false;
  let blocksCredit = false;
  compounds.forEach((compound, index) => {
    specificity[0] += compound.specificity[0];
    specificity[1] += compound.specificity[1];
    specificity[2] += compound.specificity[2];
    if (compound.blocksCredit) blocksCredit = true;
    if (index === compounds.length - 1 && compound.pseudoElement)
      pseudoElement = true;
  });
  return { text: text.trim().replace(/\s+/g, " "), compounds, combinators, pseudoElement, blocksCredit, specificity };
}

/** Split a selector list on top-level commas. */
function splitOverlaySelectorList(prelude: string): string[] {
  const selectors: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let k = 0; k < prelude.length; k++) {
    const ch = prelude[k]!;
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "(") depth += 1;
    else if (ch === "]" || ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      selectors.push(prelude.slice(start, k));
      start = k + 1;
    }
  }
  selectors.push(prelude.slice(start));
  return selectors.map((s) => s.trim()).filter(Boolean);
}

interface OverlayParseState {
  rules: OverlayCssRule[];
  order: number;
}

function parseOverlayCssInto(css: string, file: string, minWidth: number, maxWidth: number, state: OverlayParseState): void {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0;
  while (i < text.length) {
    // Read the prelude up to the next "{" or ";" at depth zero.
    let depth = 0;
    let quote = "";
    let j = i;
    for (; j < text.length; j++) {
      const ch = text[j]!;
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "(" || ch === "[") depth += 1;
      else if (ch === ")" || ch === "]") depth -= 1;
      else if (depth === 0 && (ch === "{" || ch === ";")) break;
    }
    if (j >= text.length) break;
    const prelude = text.slice(i, j).trim();
    if (text[j] === ";") {
      i = j + 1;
      continue;
    }
    // Find the block's matching close brace.
    let braces = 0;
    let k = j;
    quote = "";
    for (; k < text.length; k++) {
      const ch = text[k]!;
      if (quote) {
        if (ch === quote && text[k - 1] !== "\\") quote = "";
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "{") braces += 1;
      else if (ch === "}") {
        braces -= 1;
        if (braces === 0) break;
      }
    }
    const block = text.slice(j + 1, k);
    i = k + 1;
    if (!prelude) continue;
    if (/^@media\b/i.test(prelude)) {
      const interval = overlayMediaInterval(prelude, { min: minWidth, max: maxWidth });
      parseOverlayCssInto(block, file, interval.min, interval.max, state);
    } else if (/^@(?:-[a-z]+-)?keyframes\b/i.test(prelude)) {
      continue; // keyframe steps are not element rules
    } else if (/^@(supports|layer|container)\b/i.test(prelude)) {
      parseOverlayCssInto(block, file, minWidth, maxWidth, state);
    } else if (prelude.startsWith("@")) {
      continue; // @font-face, @page, … declare no element properties
    } else {
      const selectors = splitOverlaySelectorList(prelude).map(parseOverlaySelector);
      if (!selectors.length) continue;
      state.rules.push({
        selectors,
        declarations: parseOverlayDeclarations(block),
        order: state.order++,
        minWidth,
        maxWidth,
        file,
      });
    }
  }
}

/* ---------------- Selector matching and cascade ---------------- */

type OverlayAssignment = Map<OverlayElement, ReadonlySet<string>>;

function overlayClassesOf(element: OverlayElement, assignment: OverlayAssignment): ReadonlySet<string> {
  return assignment.get(element) ?? element.staticClasses;
}

function nthMatches(position: number, a: number, b: number): boolean {
  if (a === 0) return position === b;
  const d = position - b;
  return d % a === 0 && d / a >= 0;
}

function matchesOverlayCompound(
  element: OverlayElement,
  compound: OverlayCompound,
  assignment: OverlayAssignment,
  lenientUnknown: ReadonlySet<string> | undefined,
): boolean {
  if (element.tag === "#document") return false;
  if (compound.tag && element.tag !== compound.tag) return false;
  if (compound.id !== undefined && element.id !== compound.id) return false;
  const classes = overlayClassesOf(element, assignment);
  for (const name of compound.classes)
    if (!classes.has(name) && !(lenientUnknown?.has(name))) return false;
  for (const attribute of compound.attributes) {
    const value = element.attributes.get(attribute.name);
    if (value === undefined) return false;
    if (attribute.value !== undefined && value !== attribute.value) return false;
  }
  for (const inner of compound.nots)
    if (matchesOverlayCompound(element, inner, assignment, lenientUnknown)) return false;
  for (const pseudo of compound.structural) {
    const siblings = element.parent?.children ?? [element];
    const index = siblings.indexOf(element);
    if (pseudo.kind === "root") {
      if (!(element.tag === "html" && element.parent?.tag === "#document")) return false;
    } else if (pseudo.kind === "first-child") {
      if (index !== 0) return false;
    } else if (pseudo.kind === "last-child") {
      if (index !== siblings.length - 1) return false;
    } else if (pseudo.kind === "only-child") {
      if (siblings.length !== 1) return false;
    } else if (pseudo.kind === "nth-child") {
      if (!nthMatches(index + 1, pseudo.a, pseudo.b)) return false;
    } else if (pseudo.kind === "nth-last-child") {
      if (!nthMatches(siblings.length - index, pseudo.a, pseudo.b)) return false;
    }
  }
  return true;
}

function previousOverlaySibling(element: OverlayElement): OverlayElement | undefined {
  const siblings = element.parent?.children;
  if (!siblings) return undefined;
  const index = siblings.indexOf(element);
  return index > 0 ? siblings[index - 1] : undefined;
}

function matchesOverlaySelectorFrom(
  element: OverlayElement,
  selector: OverlaySelector,
  compoundIndex: number,
  assignment: OverlayAssignment,
  lenientUnknown: ReadonlySet<string> | undefined,
): boolean {
  if (!matchesOverlayCompound(element, selector.compounds[compoundIndex]!, assignment, lenientUnknown)) return false;
  if (compoundIndex === 0) return true;
  const combinator = selector.combinators[compoundIndex - 1] ?? " ";
  if (combinator === ">") {
    const parent = element.parent;
    return parent !== undefined && parent.tag !== "#document"
      ? matchesOverlaySelectorFrom(parent, selector, compoundIndex - 1, assignment, lenientUnknown)
      : false;
  }
  if (combinator === "+") {
    const previous = previousOverlaySibling(element);
    return previous ? matchesOverlaySelectorFrom(previous, selector, compoundIndex - 1, assignment, lenientUnknown) : false;
  }
  if (combinator === "~") {
    let sibling = previousOverlaySibling(element);
    while (sibling) {
      if (matchesOverlaySelectorFrom(sibling, selector, compoundIndex - 1, assignment, lenientUnknown)) return true;
      sibling = previousOverlaySibling(sibling);
    }
    return false;
  }
  let ancestor = element.parent;
  while (ancestor && ancestor.tag !== "#document") {
    if (matchesOverlaySelectorFrom(ancestor, selector, compoundIndex - 1, assignment, lenientUnknown)) return true;
    ancestor = ancestor.parent;
  }
  return false;
}

function matchesOverlaySelector(
  element: OverlayElement,
  selector: OverlaySelector,
  assignment: OverlayAssignment,
  lenientUnknown?: ReadonlySet<string>,
): boolean {
  if (!selector.compounds.length) return false;
  return matchesOverlaySelectorFrom(element, selector, selector.compounds.length - 1, assignment, lenientUnknown);
}

interface OverlayCandidate {
  value: string;
  important: boolean;
  specificity: [number, number, number];
  order: number;
  rule: OverlayCssRule;
  selector: OverlaySelector;
}

/** True when candidate `a` beats candidate `b` in the cascade. */
function overlayOutranks(a: OverlayCandidate, b: OverlayCandidate): boolean {
  if (a.important !== b.important) return a.important;
  for (let k = 0; k < 3; k++) {
    if (a.specificity[k] !== b.specificity[k]) return a.specificity[k]! > b.specificity[k]!;
  }
  return a.order > b.order;
}

function overlayCascadeWinner(candidates: OverlayCandidate[]): OverlayCandidate | undefined {
  let winner: OverlayCandidate | undefined;
  for (const candidate of candidates)
    if (!winner || overlayOutranks(candidate, winner)) winner = candidate;
  return winner;
}

/** Declarations of one property that apply to an element under an
 * assignment, restricted to rules whose width interval overlaps
 * [minWidth, maxWidth] and whose selector carries no pseudo-element
 * (those style the pseudo box, not the element). With `lenient`,
 * compounds may also match on classes whose JS placement could not
 * be resolved; with `strictOnly`, rules that match only leniently
 * are returned separately. */
function overlayDeclarationsFor(
  element: OverlayElement,
  property: string,
  rules: readonly OverlayCssRule[],
  assignment: OverlayAssignment,
  minWidth: number,
  maxWidth: number,
  lenientUnknown: ReadonlySet<string>,
): { strict: OverlayCandidate[]; lenientOnly: OverlayCandidate[] } {
  const strict: OverlayCandidate[] = [];
  const lenientOnly: OverlayCandidate[] = [];
  for (const rule of rules) {
    if (rule.maxWidth < minWidth || rule.minWidth > maxWidth) continue;
    for (const selector of rule.selectors) {
      if (selector.pseudoElement) continue;
      const strictMatch = matchesOverlaySelector(element, selector, assignment);
      const lenientMatch = strictMatch || matchesOverlaySelector(element, selector, assignment, lenientUnknown);
      if (!lenientMatch) continue;
      for (const declaration of rule.declarations) {
        if (declaration.property !== property) continue;
        const candidate: OverlayCandidate = {
          value: declaration.value,
          important: declaration.important,
          specificity: selector.specificity,
          order: rule.order,
          rule,
          selector,
        };
        (strictMatch ? strict : lenientOnly).push(candidate);
      }
    }
  }
  return { strict, lenientOnly };
}

/** Whether a cascaded value creates a containing block for fixed
 * descendants. A value the gate cannot resolve statically (var(),
 * inherit, …) is treated as creating the block: it cannot be
 * proven neutral. */
function containingBlockValueCreates(property: string, rawValue: string): boolean {
  const value = rawValue.trim().toLowerCase();
  if (property === "will-change") {
    if (value === "auto") return false;
    return value.split(",").some((ident) => {
      const name = ident.trim();
      return ["transform", "translate", "rotate", "scale", "filter", "backdrop-filter", "perspective"].includes(name);
    });
  }
  return !(value === "none" || value === "initial" || value === "unset");
}

/* ---------------- JS state-class evidence ---------------- */

interface OverlayPlacement {
  className: string;
  kind: "add" | "remove";
  /** Resolved target elements, or undefined when the receiver
   * could not be resolved statically. */
  targets?: OverlayElement[];
  /** The enclosing function scope, unique per script: a removal is
   * credited only from the scope that opens the overlay. */
  group: string;
}

/** Brace-match from the "{" at openIndex, skipping strings and
 * comments; returns the index of the matching "}". */
function overlayBraceEnd(text: string, openIndex: number): number {
  let depth = 0;
  let quote = "";
  let lineComment = false;
  let blockComment = false;
  for (let k = openIndex; k < text.length; k++) {
    const ch = text[k]!;
    const next = text[k + 1] ?? "";
    if (lineComment) {
      if (ch === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") {
        blockComment = false;
        k += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === quote && text[k - 1] !== "\\") quote = "";
      continue;
    }
    if (ch === "/" && next === "/") {
      lineComment = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockComment = true;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return k;
    }
  }
  return text.length - 1;
}

/** The function scopes of a script: [start, end] ranges opened by
 * a function declaration/expression or an arrow body. */
function overlayFunctionScopes(script: string): { start: number; end: number }[] {
  const scopes: { start: number; end: number }[] = [];
  const pattern = /(?:\bfunction\s*[A-Za-z_$]*\s*\([^)]*\)|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)\s*\{/g;
  for (const match of script.matchAll(pattern)) {
    const open = match.index + match[0].length - 1;
    scopes.push({ start: open, end: overlayBraceEnd(script, open) });
  }
  return scopes;
}

function overlayScopeAt(scopes: { start: number; end: number }[], position: number, scriptIndex: number): string {
  let best: { start: number; end: number } | undefined;
  for (const scope of scopes)
    if (position > scope.start && position < scope.end && (!best || scope.start > best.start)) best = scope;
  return `${scriptIndex}:${best ? best.start : -1}`;
}

type OverlayReceiver =
  | { kind: "body" }
  | { kind: "root" }
  | { kind: "compound"; compound: OverlayCompound }
  | { kind: "alias"; name: string }
  | { kind: "unknown" };

function classifyOverlayReceiver(rhs: string): OverlayReceiver {
  const value = rhs.trim();
  if (value === "document.body") return { kind: "body" };
  if (value === "document.documentElement") return { kind: "root" };
  const byId = /^document\.getElementById\(\s*(['"])((?:(?!\1).)*)\1\s*\)$/.exec(value);
  if (byId) {
    const compound = parseOverlayCompound("");
    compound.id = byId[2]!;
    return { kind: "compound", compound };
  }
  const byQuery = /^(?:document\.)?querySelector(?:All)?\(\s*(['"])((?:(?!\1).)*)\1\s*\)$/.exec(value)
    ?? /^\$\$?\(\s*(['"])((?:(?!\1).)*)\1\s*\)$/.exec(value);
  if (byQuery) {
    const selector = parseOverlaySelector(byQuery[2]!);
    if (selector.compounds.length === 1 && !selector.pseudoElement)
      return { kind: "compound", compound: selector.compounds[0]! };
    return { kind: "unknown" };
  }
  if (/^[A-Za-z_$][\w$]*$/.test(value)) return { kind: "alias", name: value };
  return { kind: "unknown" };
}

function resolveOverlayReceiver(
  receiver: OverlayReceiver,
  bindings: Map<string, OverlayReceiver>,
  elements: readonly OverlayElement[],
  depth = 0,
): OverlayElement[] | undefined {
  if (receiver.kind === "body") return elements.filter((el) => el.tag === "body");
  if (receiver.kind === "root") return elements.filter((el) => el.tag === "html");
  if (receiver.kind === "compound") {
    const assignment: OverlayAssignment = new Map();
    return elements.filter((el) => matchesOverlayCompound(el, receiver.compound, assignment, undefined));
  }
  if (receiver.kind === "alias" && depth < 5) {
    const target = bindings.get(receiver.name);
    return target ? resolveOverlayReceiver(target, bindings, elements, depth + 1) : undefined;
  }
  return undefined;
}

/** The identifier bindings a script's const/let/var declarations
 * establish, as [name, initializer] pairs. A declaration's
 * declarator list is comma-separated, and capturing everything
 * up to the next ";" as one declarator's initializer (the old
 * reading) misreads a comma-joined list —
 * `var header = $('.site-header'), hero = $('.hero');` became a
 * single initializer for `header` alone, whose text fails the
 * anchored receiver classification, while `hero` was never bound
 * at all: every class those variables placed stayed unresolved.
 * Here each declarator is captured separately. The scan tracks
 * bracket depth and string literals (including template
 * literals and their ${} expressions) so commas inside call
 * arguments, arrays, objects or strings never split a
 * declarator, and the list ends at a top-level ";" or at the
 * bracket closing the enclosing construct (a for-header's ")").
 * Only declarators that actually appear are returned: a name
 * the script never declares stays unbound, and an initializer
 * the receiver classification cannot prove keeps its
 * unresolved semantics — resolution is extended to declarations
 * that exist, never granted to ones that do not. */
function overlayDeclarationBindings(script: string): { name: string; initializer: string }[] {
  const found: { name: string; initializer: string }[] = [];
  for (const keyword of script.matchAll(/\b(?:const|let|var)\s+/g)) {
    const segments: string[] = [];
    let depth = 0;
    let quote = "";
    // For each open ${} template expression, the bracket depth
    // its closing brace returns to (where literal scanning
    // resumes).
    const templateDepths: number[] = [];
    let segmentStart = keyword.index + keyword[0].length;
    let i = segmentStart;
    let closed = false;
    const flush = (end: number) => segments.push(script.slice(segmentStart, end));
    while (i < script.length && !closed) {
      const ch = script[i]!;
      if (quote === "'" || quote === '"') {
        if (ch === "\\") i += 1;
        else if (ch === quote || ch === "\n") quote = "";
        i += 1;
        continue;
      }
      if (quote === "`") {
        if (ch === "\\") i += 1;
        else if (ch === "`") quote = "";
        else if (ch === "$" && script[i + 1] === "{") {
          templateDepths.push(depth);
          depth += 1;
          quote = "";
          i += 1;
        }
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") {
        depth += 1;
        i += 1;
        continue;
      }
      if (ch === ")" || ch === "]" || ch === "}") {
        if (ch === "}" && templateDepths.length && depth - 1 === templateDepths[templateDepths.length - 1]) {
          templateDepths.pop();
          depth -= 1;
          quote = "`";
          i += 1;
          continue;
        }
        depth -= 1;
        if (depth < 0) {
          flush(i);
          closed = true;
        }
        i += 1;
        continue;
      }
      if (depth === 0 && !templateDepths.length) {
        if (ch === ",") {
          flush(i);
          segmentStart = i + 1;
        } else if (ch === ";") {
          flush(i);
          closed = true;
        }
      }
      i += 1;
    }
    if (!closed) flush(script.length);
    for (const segment of segments) {
      const declarator = /^\s*([A-Za-z_$][\w$]*)\s*=\s*([\s\S]*?)\s*$/.exec(segment);
      if (declarator) found.push({ name: declarator[1]!, initializer: declarator[2]! });
    }
  }
  return found;
}

function overlayStringLiterals(args: string): string[] {
  const literals: string[] = [];
  for (const match of args.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g))
    literals.push((match[1] ?? match[2]!).replace(/\\(.)/g, "$1"));
  return literals;
}

/** Extract classList placements from one script. `covered` tracks
 * the call sites the specific patterns resolved, so the broad
 * fallback pass can attribute the remaining calls' classes to
 * unresolved placement. */
function extractOverlayPlacements(
  script: string,
  scriptIndex: number,
  elements: readonly OverlayElement[],
): { placements: OverlayPlacement[]; unresolvedClasses: Set<string> } {
  const placements: OverlayPlacement[] = [];
  const unresolvedClasses = new Set<string>();
  const scopes = overlayFunctionScopes(script);
  const bindings = new Map<string, OverlayReceiver>();
  for (const binding of overlayDeclarationBindings(script))
    bindings.set(binding.name, classifyOverlayReceiver(binding.initializer));
  const covered: { start: number; end: number }[] = [];
  const record = (
    receiver: OverlayReceiver | undefined,
    method: string,
    args: string,
    position: number,
  ) => {
    const literals = overlayStringLiterals(args);
    if (!literals.length) return;
    const targets = receiver ? resolveOverlayReceiver(receiver, bindings, elements) : undefined;
    const group = overlayScopeAt(scopes, position, scriptIndex);
    const emit = (className: string, kind: "add" | "remove") => {
      if (targets) placements.push({ className, kind, targets, group });
      else {
        placements.push({ className, kind, group });
        if (kind === "add") unresolvedClasses.add(className);
      }
    };
    if (method === "add") {
      for (const className of literals) emit(className, "add");
    } else if (method === "remove") {
      for (const className of literals) emit(className, "remove");
    } else {
      // toggle: a literal false second argument is a removal,
      // anything else can add the class.
      const rest = args.slice(args.indexOf(literals[0]!) + literals[0]!.length + 2);
      emit(literals[0]!, /^\s*,\s*false\b/.test(rest) ? "remove" : "add");
    }
  };
  for (const match of script.matchAll(/(document\.body|document\.documentElement)\.classList\.(add|toggle|remove)\s*\(([^()]*(?:\([^()]*\))?[^()]*)\)/g)) {
    covered.push({ start: match.index, end: match.index + match[0].length });
    record(match[1] === "document.body" ? { kind: "body" } : { kind: "root" }, match[2]!, match[3]!, match.index);
  }
  for (const match of script.matchAll(/\b([A-Za-z_$][\w$]*)\.classList\.(add|toggle|remove)\s*\(([^()]*(?:\([^()]*\))?[^()]*)\)/g)) {
    if (covered.some((span) => match.index >= span.start && match.index < span.end)) continue;
    covered.push({ start: match.index, end: match.index + match[0].length });
    const binding = bindings.get(match[1]!);
    record(binding ?? { kind: "unknown" }, match[2]!, match[3]!, match.index);
  }
  // Broad fallback: any classList call the specific patterns did
  // not resolve (event targets, loop variables, closest() results,
  // chained calls) — its classes are placed somewhere the gate
  // cannot see.
  for (const match of script.matchAll(/\.classList\.(add|toggle|remove)\s*\(([^()]*(?:\([^()]*\))?[^()]*)\)/g)) {
    if (covered.some((span) => match.index >= span.start - 24 && match.index < span.end)) continue;
    if (match[1] !== "remove") {
      const literals = overlayStringLiterals(match[2]!);
      if (literals.length) unresolvedClasses.add(literals[0]!);
    }
  }
  return { placements, unresolvedClasses };
}

/* ---------------- The gate ---------------- */

function describeOverlayElement(element: OverlayElement): string {
  const classes = [...element.staticClasses].map((name) => `.${name}`).join("");
  return `${element.tag}${element.id ? `#${element.id}` : ""}${classes}`;
}

function overlayZeroLength(value: string | undefined): boolean {
  return value !== undefined && /^0(?:\.0+)?(?:[a-z%]+)?$/i.test(value.trim());
}

/**
 * Fixed-overlay composition (backlog item 12, cycle 135; geometry
 * generalized in cycle 136): a viewport-covering fixed overlay —
 * or a fixed element whose height is derived from opposing
 * vertical insets — must not sit inside an ancestor that holds a
 * containing-block property (filter, backdrop-filter, transform,
 * perspective, will-change of those) in the overlay's open state,
 * unless a rule that can actually match in that state neutralizes
 * the property on the ancestor and wins the cascade. Judged on
 * the deliverable closure like every other gate here; see the
 * design comment above for the model and its limits.
 */
export function validateProjectFixedOverlayComposition(
  files: ReadonlyMap<string, Uint8Array>,
): ProjectProblem[] {
  const decoder = new TextDecoder();
  const pageNames = [...files.keys()].filter((name) => /\.html?$/i.test(name));
  if (!pageNames.length) return [];
  const entry = selectSiteEntry(pageNames);
  const orderedPages = entry
    ? [entry, ...pageNames.filter((name) => name !== entry)]
    : pageNames;
  const pages: { name: string; root: OverlayElement; parts: ReturnType<typeof parseOverlayDocument>["parts"] }[] = [];
  const allElements: OverlayElement[] = [];
  for (const name of orderedPages) {
    const parsed = parseOverlayDocument(decoder.decode(files.get(name)!));
    pages.push({ name, root: parsed.root, parts: parsed.parts });
    allElements.push(...overlayElementsIn(parsed.root));
  }
  if (!allElements.length) return [];

  // Stylesheets in cascade order: each page's <link> and <style>
  // parts in document order (first reference wins the position),
  // then any remaining delivered stylesheet.
  const parseState: OverlayParseState = { rules: [], order: 0 };
  const includedCss = new Set<string>();
  const scriptTexts: string[] = [];
  const includeCss = (name: string, text: string) => {
    if (includedCss.has(name)) return;
    includedCss.add(name);
    parseOverlayCssInto(text, name, 0, Number.POSITIVE_INFINITY, parseState);
  };
  for (const page of pages) {
    for (const part of page.parts) {
      if (part.kind === "link" && part.href) {
        const target = localReferenceTarget(page.name, part.href);
        if (target && files.has(target) && /\.css$/i.test(target))
          includeCss(target, decoder.decode(files.get(target)!));
      } else if (part.kind === "style" && part.text !== undefined) {
        parseOverlayCssInto(part.text, page.name, 0, Number.POSITIVE_INFINITY, parseState);
      } else if (part.kind === "script") {
        if (part.href) {
          const target = localReferenceTarget(page.name, part.href);
          if (target && files.has(target)) scriptTexts.push(decoder.decode(files.get(target)!));
        } else if (part.text !== undefined) scriptTexts.push(part.text);
      }
    }
  }
  for (const [name, data] of files)
    if (/\.css$/i.test(name)) includeCss(name, decoder.decode(data));
  for (const [name, data] of files)
    if (/\.(?:m?js|cjs)$/i.test(name)) scriptTexts.push(decoder.decode(data));
  const rules = parseState.rules;
  if (!rules.length) return [];

  const placements: OverlayPlacement[] = [];
  const unresolvedClasses = new Set<string>();
  scriptTexts.forEach((script, index) => {
    const extracted = extractOverlayPlacements(script, index, allElements);
    placements.push(...extracted.placements);
    for (const name of extracted.unresolvedClasses) unresolvedClasses.add(name);
  });
  const placedClassNames = new Set(placements.filter((p) => p.kind === "add").map((p) => p.className));

  // The union assignment: static classes plus every class the JS
  // places on the element. Open-state removal credit is applied
  // per overlay below, once its opening handler scope is known.
  const buildAssignment = (removedGroups: ReadonlySet<string>): OverlayAssignment => {
    const assignment = new Map<OverlayElement, Set<string>>();
    for (const element of allElements) assignment.set(element, new Set(element.staticClasses));
    for (const placement of placements) {
      if (!placement.targets) continue;
      for (const target of placement.targets) {
        if (placement.kind === "add") assignment.get(target)?.add(placement.className);
        else if (removedGroups.has(placement.group)) assignment.get(target)?.delete(placement.className);
      }
    }
    return assignment;
  };
  const unionAssignment = buildAssignment(new Set());

  const problems: ProjectProblem[] = [];
  const reported = new Set<string>();

  for (const page of pages) {
    for (const element of overlayElementsIn(page.root)) {
      // Show rules: rules that match the element only once JS
      // state classes are in play (not under the static classes)
      // and set it visible. Their JS-placed classes identify the
      // opening handler's scope.
      const openClasses = new Set<string>();
      const staticAssignment: OverlayAssignment = new Map();
      for (const rule of rules) {
        for (const selector of rule.selectors) {
          if (selector.pseudoElement) continue;
          if (matchesOverlaySelector(element, selector, staticAssignment)) continue;
          if (!matchesOverlaySelector(element, selector, unionAssignment)) continue;
          const shows = rule.declarations.some((declaration) =>
            (declaration.property === "visibility" && declaration.value === "visible") ||
            (declaration.property === "display" && declaration.value !== "none") ||
            (declaration.property === "opacity" && Number.parseFloat(declaration.value) > 0));
          if (!shows) continue;
          for (const compound of selector.compounds)
            for (const name of compound.classes)
              if (placedClassNames.has(name)) openClasses.add(name);
        }
      }
      const openGroups = new Set(
        placements
          .filter((p) => p.kind === "add" && openClasses.has(p.className))
          .map((p) => p.group),
      );
      const assignment = openGroups.size ? buildAssignment(openGroups) : unionAssignment;

      // Geometry: the cascaded position and inset edges under
      // the judged assignment. The contributing rules must share
      // a width — the composition is judged where the overlay
      // actually covers the viewport.
      const geometryFor = (property: string) =>
        overlayDeclarationsFor(element, property, rules, assignment, 0, Number.POSITIVE_INFINITY, unresolvedClasses).strict;
      const positionWinner = overlayCascadeWinner(geometryFor("position"));
      if (!positionWinner || positionWinner.value !== "fixed") continue;
      const edgeWinner = (property: string) => overlayCascadeWinner(geometryFor(property));
      const top = edgeWinner("top");
      const right = edgeWinner("right");
      const bottom = edgeWinner("bottom");
      const left = edgeWinner("left");
      const width = edgeWinner("width");
      const height = edgeWinner("height");
      const coveringByInset =
        overlayZeroLength(top?.value) && overlayZeroLength(right?.value) &&
        overlayZeroLength(bottom?.value) && overlayZeroLength(left?.value);
      const coveringBySize =
        overlayZeroLength(top?.value) && overlayZeroLength(left?.value) &&
        ["100%", "100vw", "100svw", "100dvw"].includes(width?.value ?? "") &&
        ["100%", "100vh", "100svh", "100dvh"].includes(height?.value ?? "");
      // Cycle 136 (slice 8): top and bottom both anchored, with
      // no cascaded height of its own — the element's height is
      // derived from inset resolution, so a containing-block
      // ancestor re-sizes it exactly as it re-sizes a covering
      // overlay (attempt-15 build 2: the offset mobile nav inside
      // the backdrop-filtered header computed to height zero).
      // A non-auto height exempts the element: the box is then
      // over-constrained and the bottom edge is ignored, so the
      // height cannot collapse. Single-edge anchoring and
      // horizontal opposition alone stay out of scope — see the
      // design comment.
      const insetSizedHeight =
        top !== undefined && top.value !== "auto" &&
        bottom !== undefined && bottom.value !== "auto" &&
        (height === undefined || height.value === "auto");
      if (!coveringByInset && !coveringBySize && !insetSizedHeight) continue;
      const geometryDescription = coveringByInset
        ? "a viewport-covering fixed overlay, with all four inset edges at zero"
        : coveringBySize
          ? "a viewport-covering fixed overlay, anchored at the top and left at 100% width and height"
          : `a fixed element whose height is derived from opposing insets (top: ${top!.value}, bottom: ${bottom!.value})`;
      let minWidth = positionWinner.rule.minWidth;
      let maxWidth = positionWinner.rule.maxWidth;
      for (const winner of [top, right, bottom, left, width, height]) {
        if (!winner) continue;
        minWidth = Math.max(minWidth, winner.rule.minWidth);
        maxWidth = Math.min(maxWidth, winner.rule.maxWidth);
      }
      if (minWidth > maxWidth) continue;

      const overlayDescription = describeOverlayElement(element);
      let ancestor = element.parent;
      while (ancestor && ancestor.tag !== "#document") {
        const ancestorDescription = describeOverlayElement(ancestor);
        for (const property of CONTAINING_BLOCK_PROPERTIES) {
          const { strict, lenientOnly } = overlayDeclarationsFor(
            ancestor, property, rules, assignment, minWidth, maxWidth, unresolvedClasses,
          );
          const creditable = strict.filter((candidate) => !candidate.selector.blocksCredit);
          const winner = overlayCascadeWinner(creditable);
          let hazard: OverlayCandidate | undefined;
          if (winner && containingBlockValueCreates(property, winner.value)) {
            hazard = winner;
          } else {
            const uncredited = [
              ...strict.filter(
                (candidate) => candidate.selector.blocksCredit && containingBlockValueCreates(property, candidate.value),
              ),
              ...lenientOnly.filter((candidate) => containingBlockValueCreates(property, candidate.value)),
            ];
            hazard = uncredited.find(
              (candidate) => !winner || overlayOutranks(candidate, winner),
            );
          }
          if (!hazard) continue;
          const key = `${overlayDescription}|${ancestorDescription}|${property}`;
          if (reported.has(key)) continue;
          reported.add(key);
          problems.push({
            file: hazard.rule.file,
            reference: `${positionWinner.selector.text} inside ${ancestorDescription} (${property})`,
            detail:
              `The rule "${positionWinner.selector.text}" makes ${overlayDescription} ${geometryDescription}, but it sits inside ${ancestorDescription}, and the rule "${hazard.selector.text}" gives that ancestor ${property}: ${hazard.value}. A non-none ${property} makes the ancestor the containing block for its fixed-position descendants, so the element's inset edges resolve against the ancestor's box instead of the viewport and the open overlay collapses into it. No rule that can actually match while the overlay is open neutralizes ${property} on the ancestor. Move the overlay outside the ancestor, remove the ${property} from the ancestor, or set ${property}: none on the ancestor under the overlay's open state with a selector that matches in that state.`,
          });
        }
        ancestor = ancestor.parent;
      }
    }
  }
  return problems;
}

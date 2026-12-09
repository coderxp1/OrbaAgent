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

/**
 * Local references carried by media/link tags. Every src/href/poster
 * attribute in a tag is collected: a <video> element can carry its
 * media on its own src attribute and a poster image at the same time,
 * and both must resolve. (Found live 2026-12-08: a published page
 * referenced a nonexistent assets/hero.mp4 from the <video> tag
 * itself and validation passed, because only img/script/link/source
 * tags were scanned.) Attribute values containing ">" are out of
 * scope for this scanner.
 */
export function extractHtmlReferences(html: string): string[] {
  const references: string[] = [];
  for (const tag of html.matchAll(tagPattern)) {
    for (const attribute of tag[0].matchAll(attributePattern)) {
      const value = attribute[2] ?? attribute[3] ?? attribute[4];
      if (typeof value === "string") references.push(value.replaceAll("&amp;", "&"));
    }
  }
  return references;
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
    const references = isHtml ? extractHtmlReferences(decoder.decode(data)) : extractCssReferences(decoder.decode(data));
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

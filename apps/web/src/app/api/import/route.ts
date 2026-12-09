import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { UploadBoundaryError, boundedFormData, safeSegment, writeArtifactExclusive } from "@/lib/artifact-write";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { ImportParseError, parseImportFile } from "@/lib/document-import";
import { IMPORT_MAX_FILES, importMaxFileBytes } from "@/lib/import-formats";

/**
 * POST /api/import — the real backend for Settings > Import.
 *
 * Each uploaded file is parsed on the server (see lib/document-import.ts).
 * Successfully parsed files are stored under the caller's tenant only —
 * the original bytes plus the extracted text — in the same artifact store
 * as /api/uploads, so read-back goes through the tenant-checked
 * /api/artifacts route. A file that cannot be parsed is reported as
 * rejected with the parser's reason; it is never reported as imported.
 */

interface ImportResult {
  name: string;
  status: "imported" | "rejected";
  format?: string;
  stats?: Record<string, number>;
  url?: string;
  textUrl?: string;
  error?: string;
}

function artifactUrl(workspace: string, bundle: string, relPath: string): string {
  return `/api/artifacts/${encodeURIComponent(workspace)}/${encodeURIComponent(bundle)}/${relPath
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

function safeFileName(name: string): string | null {
  const base = name.split("/").pop() ?? "";
  if (!base || base === "." || base === ".." || /[%\\:\0]/.test(base)) return null;
  return base;
}

export async function POST(request: Request) {
  try {
    const { identity, mode } = await resolveRequestIdentity(request);
    const unauthenticated = authorize(identity, mode, request);
    if (unauthenticated) return unauthenticated;

    const perFileLimit = importMaxFileBytes();
    const form = await boundedFormData(request, IMPORT_MAX_FILES * perFileLimit + 65536);
    const files = form.getAll("files");
    if (files.length === 0) return Response.json({ error: "No files provided" }, { status: 400 });
    if (files.length > IMPORT_MAX_FILES)
      return Response.json({ error: `Too many files (max ${IMPORT_MAX_FILES})` }, { status: 413 });

    const baseDir =
      process.env.ORBA_UPLOAD_DIR || join(/* turbopackIgnore: true */ process.cwd(), ".uploads");
    // Tenant comes from the server-resolved caller identity only, never
    // from client input — same rule as /api/uploads.
    const workspace = identity.tenantId;
    if (!safeSegment(workspace)) return Response.json({ error: "Invalid workspace" }, { status: 400 });
    const bundle = `import-${randomUUID()}`;

    const results: ImportResult[] = [];
    let fileIndex = 0;
    for (const item of files) {
      fileIndex++;
      if (!(item instanceof File)) {
        results.push({ name: "unknown", status: "rejected", error: "Invalid attachment" });
        continue;
      }
      const name = safeFileName(item.name);
      if (!name) {
        results.push({ name: item.name, status: "rejected", error: "Invalid file name" });
        continue;
      }
      const bytes = new Uint8Array(await item.arrayBuffer());
      let parsed;
      try {
        parsed = parseImportFile(name, bytes);
      } catch (err) {
        if (err instanceof ImportParseError) {
          results.push({ name, status: "rejected", error: err.message });
          continue;
        }
        throw err;
      }
      // Store the original upload, then one extracted-text artifact per
      // parsed file (a ZIP expands to several). The per-upload index
      // prefix keeps same-named files from colliding in the bundle.
      const originalRelPath = `${fileIndex}/${name}`;
      await writeArtifactExclusive(baseDir, workspace, bundle, originalRelPath, bytes);
      for (const parsedFile of parsed.files) {
        const entryBase = safeFileName(parsedFile.name) ?? parsedFile.name;
        const textRelPath = `${fileIndex}/${entryBase}.extracted.txt`;
        await writeArtifactExclusive(baseDir, workspace, bundle, textRelPath, Buffer.from(parsedFile.text, "utf8"));
        results.push({
          name: parsedFile.name,
          status: "imported",
          format: parsedFile.format,
          stats: parsedFile.stats,
          url: artifactUrl(workspace, bundle, originalRelPath),
          textUrl: artifactUrl(workspace, bundle, textRelPath),
        });
      }
    }

    const imported = results.filter((r) => r.status === "imported").length;
    return Response.json(
      { bundle, workspace, imported, rejected: results.length - imported, results },
      { status: imported > 0 ? 200 : 422 },
    );
  } catch (err: unknown) {
    if (err instanceof UploadBoundaryError)
      return Response.json({ error: err.message }, { status: err.status });
    return Response.json({ error: "Import rejected" }, { status: 400 });
  }
}

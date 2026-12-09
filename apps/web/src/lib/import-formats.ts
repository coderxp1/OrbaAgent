/**
 * Single source of truth for what Settings > Import actually supports.
 *
 * The import endpoint parses every format listed here on the server and
 * rejects everything else with an explicit error. The Settings Import view
 * advertises exactly this list and this size limit — never more. Formats
 * with no real parser in this codebase (PDF, .tar.gz, legacy .doc/.xls/.ppt)
 * are deliberately absent: they must not be advertised until a parser lands.
 */

export const IMPORT_FORMATS = [
  { ext: "csv", label: "CSV" },
  { ext: "txt", label: "Text" },
  { ext: "md", label: "Markdown" },
  { ext: "html", label: "HTML" },
  { ext: "json", label: "JSON" },
  { ext: "ipynb", label: "Jupyter notebook" },
  { ext: "docx", label: "Word (.docx)" },
  { ext: "xlsx", label: "Excel (.xlsx)" },
  { ext: "pptx", label: "PowerPoint (.pptx)" },
  { ext: "zip", label: "ZIP archive" },
] as const;

export type ImportFormat = (typeof IMPORT_FORMATS)[number]["ext"];

export const IMPORT_ACCEPT = IMPORT_FORMATS.map((f) => `.${f.ext}`).join(",");

/** Per-file ceiling for the import endpoint (bytes). Parsing happens in
 * memory, so this is intentionally far below the raw artifact ceiling. */
export const IMPORT_MAX_FILE_BYTES = 32 * 1024 * 1024;

/** Max files accepted in one import request. */
export const IMPORT_MAX_FILES = 16;

export function importFormatForName(name: string): ImportFormat | null {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return (IMPORT_FORMATS.find((f) => f.ext === ext)?.ext ?? null) as ImportFormat | null;
}

export function importMaxFileBytes(): number {
  const raw = (process.env.ORBA_IMPORT_MAX_BYTES || "").trim();
  if (!raw) return IMPORT_MAX_FILE_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return IMPORT_MAX_FILE_BYTES;
  return Math.min(Math.floor(parsed), IMPORT_MAX_FILE_BYTES);
}

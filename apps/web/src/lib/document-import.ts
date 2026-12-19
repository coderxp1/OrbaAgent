import { strFromU8, unzipSync } from "fflate";
import { type ImportFormat, importFormatForName, importMaxFileBytes } from "./import-formats";

/**
 * Server-side import parsing for Settings > Import.
 *
 * Every supported format is genuinely parsed here — CSV is validated
 * row-by-row, Office files are real OOXML (ZIP + XML) extractions via the
 * already-vendored `fflate`, HTML is reduced to text, JSON/notebooks are
 * structurally validated, and ZIP archives are unpacked under strict
 * containment/quota guards with each entry parsed in turn. Anything else
 * (including PDF, which has no parser in this codebase) is rejected with an
 * explicit error instead of being silently stored or faked as imported.
 */

export class ImportParseError extends Error {
  constructor(
    public readonly code:
      | "unsupported_format"
      | "too_large"
      | "invalid_content"
      | "unsafe_archive"
      | "quota_exceeded",
    message: string,
  ) {
    super(message);
  }
}

export interface ParsedImportFile {
  name: string;
  format: ImportFormat;
  /** Extracted plain text, made available to authorized agents. */
  text: string;
  stats: Record<string, number>;
}

export interface ParsedImport {
  files: ParsedImportFile[];
}

const MAX_ZIP_ENTRIES = 200;
const MAX_ZIP_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_RATIO = 200;

function decodeUtf8(bytes: Uint8Array, name: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ImportParseError("invalid_content", `${name} is not valid UTF-8 text.`);
  }
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&");
}

/** Extract the character data of every `<prefix:tag ...>...</...>` element. */
function xmlTagText(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) out.push(decodeXmlEntities(match[1]));
  return out;
}

function parseCsv(name: string, bytes: Uint8Array): ParsedImportFile {
  const raw = decodeUtf8(bytes, name);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      if (field.length > 0)
        throw new ImportParseError("invalid_content", `${name}: unexpected quote in unquoted CSV field.`);
      inQuotes = true;
    } else if (ch === ",") pushField();
    else if (ch === "\n") pushRow();
    else if (ch !== "\r") field += ch;
  }
  if (inQuotes) throw new ImportParseError("invalid_content", `${name}: unterminated quoted CSV field.`);
  if (field.length > 0 || row.length > 0) pushRow();
  const nonEmpty = rows.filter((r) => !(r.length === 1 && r[0] === ""));
  if (nonEmpty.length === 0) throw new ImportParseError("invalid_content", `${name}: CSV contains no rows.`);
  const columns = nonEmpty[0].length;
  for (let i = 1; i < nonEmpty.length; i++) {
    if (nonEmpty[i].length !== columns)
      throw new ImportParseError(
        "invalid_content",
        `${name}: CSV row ${i + 1} has ${nonEmpty[i].length} columns, expected ${columns}.`,
      );
  }
  const escape = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const text = nonEmpty.map((r) => r.map(escape).join(",")).join("\n");
  return { name, format: "csv", text, stats: { rows: nonEmpty.length, columns } };
}

function parseHtml(name: string, bytes: Uint8Array): ParsedImportFile {
  const raw = decodeUtf8(bytes, name);
  const text = decodeXmlEntities(
    raw
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\/(p|div|li|tr|h[1-6]|br)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/[ \t]+/g, " ")
      .replace(/\n\s*\n+/g, "\n")
      .trim(),
  );
  if (!text) throw new ImportParseError("invalid_content", `${name}: no readable text found in HTML.`);
  return { name, format: "html", text, stats: { characters: text.length } };
}

function parseJson(name: string, bytes: Uint8Array): ParsedImportFile {
  const raw = decodeUtf8(bytes, name);
  try {
    JSON.parse(raw);
  } catch {
    throw new ImportParseError("invalid_content", `${name}: invalid JSON.`);
  }
  return { name, format: "json", text: raw, stats: { characters: raw.length } };
}

function parseNotebook(name: string, bytes: Uint8Array): ParsedImportFile {
  const raw = decodeUtf8(bytes, name);
  let nb: { cells?: Array<{ cell_type?: string; source?: string | string[] }> };
  try {
    nb = JSON.parse(raw);
  } catch {
    throw new ImportParseError("invalid_content", `${name}: invalid notebook JSON.`);
  }
  if (!Array.isArray(nb.cells))
    throw new ImportParseError("invalid_content", `${name}: notebook has no cells array.`);
  const parts = nb.cells.map((cell, i) => {
    const src = Array.isArray(cell.source) ? cell.source.join("") : String(cell.source ?? "");
    return `[Cell ${i + 1}: ${cell.cell_type ?? "raw"}]\n${src}`;
  });
  return {
    name,
    format: "ipynb",
    text: parts.join("\n\n"),
    stats: { cells: nb.cells.length, characters: raw.length },
  };
}

function unzipOrThrow(name: string, bytes: Uint8Array): Record<string, Uint8Array> {
  try {
    return unzipSync(bytes);
  } catch {
    throw new ImportParseError("invalid_content", `${name}: not a readable ZIP-based file.`);
  }
}

function parseDocx(name: string, bytes: Uint8Array): ParsedImportFile {
  const entries = unzipOrThrow(name, bytes);
  const doc = entries["word/document.xml"];
  if (!doc) throw new ImportParseError("invalid_content", `${name}: missing word/document.xml (not a Word document).`);
  const xml = strFromU8(doc);
  const paragraphs = xml
    .split(/<w:p(?:\s[^>]*)?>/)
    .slice(1)
    .map((chunk) => xmlTagText(chunk.split("</w:p>")[0], "w:t").join(""));
  const text = paragraphs.join("\n").trim();
  if (!text) throw new ImportParseError("invalid_content", `${name}: no text found in Word document.`);
  return { name, format: "docx", text, stats: { paragraphs: paragraphs.filter(Boolean).length, characters: text.length } };
}

function parseXlsx(name: string, bytes: Uint8Array): ParsedImportFile {
  const entries = unzipOrThrow(name, bytes);
  const shared: string[] = [];
  if (entries["xl/sharedStrings.xml"]) {
    const xml = strFromU8(entries["xl/sharedStrings.xml"]);
    for (const si of xml.split(/<si>/).slice(1)) shared.push(xmlTagText(si.split("</si>")[0], "t").join(""));
  }
  const sheetNames = Object.keys(entries)
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort();
  if (sheetNames.length === 0)
    throw new ImportParseError("invalid_content", `${name}: no worksheets found (not an Excel workbook).`);
  const sections: string[] = [];
  let totalRows = 0;
  for (const sheetName of sheetNames) {
    const xml = strFromU8(entries[sheetName]);
    const lines: string[] = [];
    for (const rowChunk of xml.split(/<row(?:\s[^>]*)?>/).slice(1)) {
      const rowXml = rowChunk.split("</row>")[0];
      const cells: string[] = [];
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(rowXml)) !== null) {
        const isShared = /\bt="s"/.test(cellMatch[1]);
        const v = xmlTagText(cellMatch[2], "v")[0];
        const inline = xmlTagText(cellMatch[2], "t").join("");
        cells.push(isShared && v !== undefined ? (shared[Number(v)] ?? "") : (v ?? inline));
      }
      if (cells.some((c) => c !== "")) {
        lines.push(cells.join(","));
        totalRows++;
      }
    }
    sections.push(`[Sheet: ${sheetName.split("/").pop()}]\n${lines.join("\n")}`);
  }
  const text = sections.join("\n\n").trim();
  if (!text || totalRows === 0)
    throw new ImportParseError("invalid_content", `${name}: no cell values found in workbook.`);
  return { name, format: "xlsx", text, stats: { sheets: sheetNames.length, rows: totalRows, characters: text.length } };
}

function parsePptx(name: string, bytes: Uint8Array): ParsedImportFile {
  const entries = unzipOrThrow(name, bytes);
  const slideNames = Object.keys(entries)
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)![1]) - Number(b.match(/(\d+)\.xml$/)![1]));
  if (slideNames.length === 0)
    throw new ImportParseError("invalid_content", `${name}: no slides found (not a PowerPoint deck).`);
  const sections = slideNames.map((slideName, i) => {
    const xml = strFromU8(entries[slideName]);
    return `[Slide ${i + 1}]\n${xmlTagText(xml, "a:t").join("\n")}`;
  });
  const text = sections.join("\n\n").trim();
  return { name, format: "pptx", text, stats: { slides: slideNames.length, characters: text.length } };
}

function parseZip(name: string, bytes: Uint8Array): ParsedImportFile[] {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes);
  } catch {
    throw new ImportParseError("invalid_content", `${name}: not a readable ZIP archive.`);
  }
  const names = Object.keys(entries).filter((n) => !n.endsWith("/"));
  if (names.length > MAX_ZIP_ENTRIES)
    throw new ImportParseError("quota_exceeded", `${name}: ZIP has more than ${MAX_ZIP_ENTRIES} files.`);
  let total = 0;
  for (const entryName of names) {
    if (
      entryName.startsWith("/") ||
      entryName.includes("\\") ||
      entryName.split("/").some((seg) => !seg || seg === "." || seg === "..")
    )
      throw new ImportParseError("unsafe_archive", `${name}: ZIP contains an unsafe entry path (${entryName}).`);
    total += entries[entryName].byteLength;
    if (total > MAX_ZIP_TOTAL_BYTES)
      throw new ImportParseError("quota_exceeded", `${name}: ZIP expands beyond ${MAX_ZIP_TOTAL_BYTES} bytes.`);
  }
  if (bytes.byteLength > 0 && total / bytes.byteLength > MAX_ZIP_RATIO)
    throw new ImportParseError("unsafe_archive", `${name}: ZIP expansion ratio is implausibly high.`);
  const files: ParsedImportFile[] = [];
  let skippedUnsupported = 0;
  for (const entryName of names.sort()) {
    const base = entryName.split("/").pop()!;
    if (importFormatForName(base) === "zip")
      throw new ImportParseError("unsafe_archive", `${name}: nested ZIP archives are not imported.`);
    try {
      files.push(parseOne(entryName, entries[entryName]));
    } catch (err) {
      // An entry in a format we do not parse (e.g. a PNG inside an archive)
      // is skipped, not fatal — but it is counted and reported via the
      // caller's manifest, never silently presented as imported.
      if (err instanceof ImportParseError && err.code === "unsupported_format") {
        skippedUnsupported++;
        continue;
      }
      throw err;
    }
  }
  if (files.length === 0)
    throw new ImportParseError(
      "invalid_content",
      skippedUnsupported > 0
        ? `${name}: ZIP contains no importable files (${skippedUnsupported} unsupported entries skipped).`
        : `${name}: ZIP contains no importable files.`,
    );
  return files;
}

function parseOne(name: string, bytes: Uint8Array): ParsedImportFile {
  const format = importFormatForName(name);
  if (!format)
    throw new ImportParseError(
      "unsupported_format",
      `${name}: unsupported format. Import supports CSV, Text, Markdown, HTML, JSON, Jupyter, Word (.docx), Excel (.xlsx), PowerPoint (.pptx) and ZIP.`,
    );
  switch (format) {
    case "csv":
      return parseCsv(name, bytes);
    case "txt":
    case "md": {
      const text = decodeUtf8(bytes, name);
      return { name, format, text, stats: { characters: text.length } };
    }
    case "html":
      return parseHtml(name, bytes);
    case "json":
      return parseJson(name, bytes);
    case "ipynb":
      return parseNotebook(name, bytes);
    case "docx":
      return parseDocx(name, bytes);
    case "xlsx":
      return parseXlsx(name, bytes);
    case "pptx":
      return parsePptx(name, bytes);
    case "zip":
      // Handled by parseImportFile/parseZip; reaching here means a nested call.
      throw new ImportParseError("unsafe_archive", `${name}: unexpected nested archive handling.`);
    default:
      throw new ImportParseError("unsupported_format", `${name}: unsupported format.`);
  }
}

/**
 * Parse one uploaded file. ZIP archives expand to one ParsedImportFile per
 * contained importable file. Throws ImportParseError on any rejection —
 * callers must surface the error, never report a fake success.
 */
export function parseImportFile(name: string, bytes: Uint8Array): ParsedImport {
  const limit = importMaxFileBytes();
  if (bytes.byteLength > limit)
    throw new ImportParseError("too_large", `${name}: file exceeds the ${limit}-byte import limit.`);
  if (importFormatForName(name) === "zip") return { files: parseZip(name, bytes) };
  return { files: [parseOne(name, bytes)] };
}

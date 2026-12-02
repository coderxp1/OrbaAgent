import { createHash, randomUUID } from "node:crypto";
import { writeArtifactExclusive } from "@/lib/artifact-write";
import { uploadBaseDir } from "@/lib/media";
import { openImageJournal, persistGeneratedArtifact } from "@/lib/projects/image-journal";
import type { ITool } from "@orbaagent/agent-runtime";

const mediaTypes = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
  csv: "text/csv",
};
const definition = {
  name: "create_office_file",
  description:
    "Deliver a downloadable PowerPoint, Excel, Word, PDF, or CSV file. For PowerPoint use one slide per row and put its heading in the first cell. For Word and PDF use one paragraph per row.",
  parameters: {
    type: "object",
    properties: {
      format: { type: "string", enum: Object.keys(mediaTypes) },
      title: { type: "string" },
      rows: {
        type: "array",
        items: { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } },
      },
    },
    required: ["format", "title", "rows"],
  },
};
export const officeFileTool: ITool = {
  definition,
  metadata: {
    ...definition,
    category: "system",
    provider: "native",
    riskTier: "TIER_0_READ",
    keywords: ["slides", "spreadsheet", "presentation", "workbook"],
    isCore: true,
  },
  async execute(args, context) {
    const base = { name: definition.name, toolCallId: String(args._toolCallId || definition.name) };
    const { format, title, rows } = args;
    if (
      typeof format !== "string" ||
      !Object.hasOwn(mediaTypes, format) ||
      typeof title !== "string" ||
      !title.trim() ||
      title.length > 120 ||
      !Array.isArray(rows) ||
      !rows.length ||
      rows.length > (format === "pptx" ? 30 : 500) ||
      !rows.every(
        (row) =>
          Array.isArray(row) &&
          row.length > 0 &&
          row.length <= (format === "pptx" ? 9 : 32) &&
          row.every((cell) =>
            typeof cell === "string"
              ? cell.length <= (format === "pptx" ? 220 : 2000)
              : Number.isFinite(cell),
          ),
      ) ||
      JSON.stringify(rows).length > 120000
    )
      return {
        ...base,
        success: false,
        output: "Supply a title and a bounded table of text or numeric cells.",
      };
    let bytes: Buffer;
    if (format === "xlsx") {
      const { default: ExcelJS } = await import("exceljs");
      const book = new ExcelJS.Workbook();
      const sheet = book.addWorksheet("Worksheet", { views: [{ state: "frozen", ySplit: 1 }] });
      sheet.addRows(rows);
      sheet.getRow(1).font = { bold: true };
      sheet.columns.forEach((column) => {
        column.width = 24;
      });
      bytes = Buffer.from(await book.xlsx.writeBuffer());
    } else if (format === "docx") {
      const { Document, HeadingLevel, Packer, Paragraph } = await import("docx");
      bytes = await Packer.toBuffer(
        new Document({
          sections: [
            {
              children: [
                new Paragraph({ text: title, heading: HeadingLevel.TITLE }),
                ...rows.map((row) => new Paragraph(String(row.join(" ")))),
              ],
            },
          ],
        }),
      );
    } else if (format === "csv") {
      bytes = Buffer.from(
        rows
          .map((row) =>
            row
              .map((cell: string | number) => {
                const value =
                  typeof cell === "string" && /^[\s]*[=+@-]/.test(cell) ? "'" + cell : String(cell);
                return '"' + value.replaceAll('"', '""') + '"';
              })
              .join(","),
          )
          .join("\r\n"),
      );
    } else if (format === "pdf") {
      const { PDFDocument, StandardFonts } = await import("pdf-lib");
      const pdf = await PDFDocument.create();
      const font = await pdf.embedFont(StandardFonts.Helvetica);
      let page = pdf.addPage();
      let y = page.getHeight() - 54;
      const supported = new Set(font.getCharacterSet());
      for (const paragraph of [title, ...rows.map((row) => row.join(" "))]) {
        const clean = paragraph.replace(/\s/g, " ");
        if ([...clean].some((char) => !supported.has(char.codePointAt(0)!))) {
          return {
            ...base,
            success: false,
            output:
              "This PDF font does not support one or more characters. Use Word for this text.",
          };
        }
        let line = "";
        for (const char of clean) {
          if (font.widthOfTextAtSize(line + char, 12) > page.getWidth() - 96) {
            page.drawText(line, { x: 48, y, font, size: 12 });
            y -= 18;
            line = "";
            if (y < 48) {
              page = pdf.addPage();
              y = page.getHeight() - 54;
            }
          }
          line += char;
        }
        if (line) page.drawText(line, { x: 48, y, font, size: 12 });
        y -= 22;
        if (y < 48) {
          page = pdf.addPage();
          y = page.getHeight() - 54;
        }
      }
      bytes = Buffer.from(await pdf.save());
    } else {
      const { default: Pptx } = await import("pptxgenjs");
      const deck = new Pptx();
      deck.layout = "LAYOUT_WIDE";
      deck.title = title;
      for (const [heading, ...points] of rows) {
        const slide = deck.addSlide();
        slide.addText(String(heading), {
          x: 0.65,
          y: 0.5,
          w: 12,
          h: 1,
          fontSize: 32,
          bold: true,
          color: "192A44",
          fit: "shrink",
        });
        if (points.length)
          slide.addText(
            points.map((point: string | number) => ({
              text: String(point),
              options: { bullet: true, breakLine: true },
            })),
            { x: 0.8, y: 1.75, w: 11.7, h: 4.9, fontSize: 21, fit: "shrink", valign: "top" },
          );
      }
      bytes = Buffer.from(
        (await deck.write({ outputType: "nodebuffer", compression: true })) as Uint8Array,
      );
    }
    const filename =
      (title.replace(/[^\p{L}\p{N} _-]/gu, "").trim() || "Orba document") + "." + format;
    const scope = { tenantId: context.tenantId, userId: context.userId };
    const bundle = randomUUID();
    const url =
      "/api/artifacts/" + [scope.tenantId, bundle, filename].map(encodeURIComponent).join("/");
    const journal = openImageJournal(scope);
    try {
      await writeArtifactExclusive(uploadBaseDir(), scope.tenantId, bundle, filename, bytes);
      if (journal)
        await persistGeneratedArtifact(journal, scope, {
          artifactUrl: url,
          title,
          toolCallId: base.toolCallId,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          mediaType: mediaTypes[format as keyof typeof mediaTypes],
        });
    } finally {
      journal?.close();
    }
    return {
      ...base,
      success: true,
      output: "Created " + filename,
      metadata: { officeFile: { filename, url } },
    };
  },
};

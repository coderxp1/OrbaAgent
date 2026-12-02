import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolRegistry, ToolRouter } from "@orbaagent/agent-runtime";
import { officeFileTool } from "./office-file";
import ExcelJS from "exceljs";
const scope = { tenantId: "test", userId: "user" };
let folder: string;
let db: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "orba-office-"));
  vi.stubEnv("ORBA_UPLOAD_DIR", folder);
  db = join(folder, "projects.sqlite");
  SqliteProjectStore.createIsolated(db, { scope, authorize: () => true }).close();
  vi.stubEnv("ORBA_PROJECT_DB_FILE", db);
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});
describe("downloadable office files", () => {
  it.each(["xlsx", "pptx", "docx", "pdf", "csv"])(
    "routes and creates a %s download",
    async (format) => {
      const registry = new ToolRegistry({ allowedToolNames: ["create_office_file"] });
      registry.registerTool(officeFileTool);
      const { result } = await new ToolRouter({ registry }).routeAndExecute(
        "a",
        "create_office_file",
        {
          format,
          title: "Plan",
          rows: [
            ["Quarter", "Revenue"],
            ["Q1", 20],
          ],
        },
        { tenantId: "test", userId: "user", agentRunId: "run", workspaceDir: process.cwd() },
      );
      expect(result.success, result.error || result.output).toBe(true);
      const file = result.metadata?.officeFile as { filename: string; url: string };
      expect(file.filename).toBe("Plan." + format);
      const [tenant, bundle, filename] = file.url
        .slice("/api/artifacts/".length)
        .split("/")
        .map(decodeURIComponent);
      const store = SqliteProjectStore.openExisting(db, { scope, authorize: () => true });
      try {
        const { artifactStorageKey } = await import("./projects/image-journal");
        const key = artifactStorageKey(tenant, bundle, [filename]);
        expect((await store.findVerifiedArtifact(scope, key))?.kind).toBe("artifact");
        await expect(
          store.findVerifiedArtifact({ ...scope, userId: "other" }, key),
        ).rejects.toThrow();
      } finally {
        store.close();
      }
      const bytes = await readFile(
        join(
          folder,
          ...file.url.slice("/api/artifacts/".length).split("/").map(decodeURIComponent),
        ),
      );

      if (format === "xlsx") {
        const book = new ExcelJS.Workbook();
        await book.xlsx.load(bytes as never);
        expect(book.worksheets[0].getCell("B2").value).toBe(20);
      } else if (format === "pptx")
        expect(bytes.includes(Buffer.from("ppt/slides/slide2.xml"))).toBe(true);
      else if (format === "docx")
        expect(bytes.includes(Buffer.from("word/document.xml"))).toBe(true);
      else if (format === "pdf") {
        const { PDFDocument } = await import("pdf-lib");
        expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
      } else expect(bytes.toString()).toBe('"Quarter","Revenue"\r\n"Q1","20"');
    },
  );
});

import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactStorageKey, openImageJournal } from "@/lib/projects/image-journal";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { retainLangdockImageOutcome } from "./langdock-image-ingest";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const scope = { tenantId: "a", userId: "alice" };
const image = { url: "https://cdn.example.test/apple.png", name: "apple.png", mimeType: "image/png" };

let root: string;
let dbFile: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ws19-image-ingest-"));
  dbFile = join(root, "projects.sqlite");
  SqliteProjectStore.createIsolated(dbFile, { scope, authorize: () => true }).close();
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
  vi.stubEnv("ORBA_PROJECT_DB_FILE", dbFile);
  vi.stubEnv("ORBA_UPLOAD_DIR", root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("retainLangdockImageOutcome", () => {
  it("retains a PNG as a verified project artifact and dedups a repeat", async () => {
    const journal = openImageJournal(scope)!;
    const first = await retainLangdockImageOutcome(journal, scope, image, {
      download: async () => png,
    });
    expect(first.projectId).toBeTruthy();
    expect(first.artifactRecordId).toBeTruthy();
    const second = await retainLangdockImageOutcome(journal, scope, image, {
      download: async () => png,
    });
    expect(second.artifactRecordId).toBe(first.artifactRecordId);
    expect(second.projectId).toBe(first.projectId);
    journal.close();

    const reopened = SqliteProjectStore.openExisting(dbFile, { scope, authorize: () => true });
    const artifact = await reopened.findVerifiedArtifact(
      scope,
      artifactStorageKey("a", "langdock-image", [`${hash(png).slice(0, 16)}-apple.png`]),
    );
    expect(artifact).toMatchObject({ kind: "artifact", sha256: hash(png), status: "verified" });
    reopened.close();
  });

  it("refuses formats the durable capture does not retain", async () => {
    const journal = openImageJournal(scope)!;
    await expect(
      retainLangdockImageOutcome(journal, scope, { ...image, name: "photo.jpg" }, {
        download: async () => jpeg,
      }),
    ).rejects.toThrow("retains PNG images only");
    journal.close();
  });

  it("refuses an empty download", async () => {
    const journal = openImageJournal(scope)!;
    await expect(
      retainLangdockImageOutcome(journal, scope, image, { download: async () => Buffer.alloc(0) }),
    ).rejects.toThrow("download was empty");
    journal.close();
  });
});

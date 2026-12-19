import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ChangeReviewManager } from "./changes.js";

describe("M0 change ownership", () => {
  it("filters by both tenant and authenticated user and rejects rebinds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "m0-review-"));
    const m = new ChangeReviewManager();
    try {
      expect(m.registerRun("run", "a", "u1", dir)).toBe(true);
      expect(m.registerRun("run", "b", "u1", dir)).toBe(false);
      expect(m.registerRun("run", "a", "u2", dir)).toBe(false);
      await writeFile(join(dir, "file.txt"), "before");
      await m.captureBaseline("run", dir, ["file.txt"]);
      await writeFile(join(dir, "file.txt"), "after");
      await m.detectChanges("run", dir, "a");
      expect(m.getChangesForCaller({ tenantId: "a", userId: "u1" })).toHaveLength(1);
      expect(m.getChangesForCaller({ tenantId: "b", userId: "u1" })).toEqual([]);
      expect(m.getChangesForCaller({ tenantId: "a", userId: "u2" })).toEqual([]);
      const changes = m.getChangesForCaller({ tenantId: "a", userId: "u1" });
      changes[0].reviewStatus = "accepted";
      expect(m.getChangesForCaller({ tenantId: "a", userId: "u1" })[0].reviewStatus).toBe(
        "pending",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("does not overwrite a later human edit during rollback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "m0-review-"));
    const m = new ChangeReviewManager();
    try {
      m.registerRun("run", "a", "u", dir);
      await writeFile(join(dir, "file.txt"), "before");
      await m.captureBaseline("run", dir, ["file.txt"]);
      await writeFile(join(dir, "file.txt"), "agent");
      const [change] = await m.detectChanges("run", dir, "a");
      await writeFile(join(dir, "file.txt"), "human");
      expect(await m.revertChange("run", change.changeId)).toBe(false);
      expect(await readFile(join(dir, "file.txt"), "utf8")).toBe("human");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("never adopts legacy unowned records", async () => {
    const m = new ChangeReviewManager();
    await m.captureBaseline("legacy", "/tmp/fixture", []);
    expect(m.registerRun("legacy", "a", "u", "/tmp/fixture")).toBe(false);
  });
});

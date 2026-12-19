import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationStore } from "./conversations";

const owner = { tenantId: "t1", userId: "u1" };
const other = { tenantId: "t1", userId: "u2" };
let file: string;

function store() {
  file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "orba-conv-")), "c.sqlite");
  return new ConversationStore(file);
}

afterEach(() => {
  if (file) fs.rmSync(path.dirname(file), { recursive: true, force: true });
});

describe("ConversationStore", () => {
  it("upserts and lists newest first, scoped to the owner", () => {
    const s = store();
    s.upsert(owner, { id: "a", title: "A", messages: [{ role: "user", content: "hi" }], createdAt: 1, updatedAt: 10 });
    s.upsert(owner, { id: "b", title: "B", messages: [], createdAt: 2, updatedAt: 20 });
    s.upsert(other, { id: "a", title: "theirs", messages: [], createdAt: 3, updatedAt: 30 });
    const mine = s.list(owner);
    expect(mine.map((c) => c.id)).toEqual(["b", "a"]);
    expect(mine[1].messages).toEqual([{ role: "user", content: "hi" }]);
    expect(s.list(other).map((c) => c.title)).toEqual(["theirs"]);
  });

  it("never lets a stale copy overwrite a newer one", () => {
    const s = store();
    s.upsert(owner, { id: "a", title: "new", messages: [{ role: "user", content: "new" }], createdAt: 1, updatedAt: 50 });
    const result = s.upsert(owner, { id: "a", title: "old", messages: [], createdAt: 1, updatedAt: 40 });
    expect(result.title).toBe("new");
    expect(s.list(owner)[0].title).toBe("new");
    const fresher = s.upsert(owner, { id: "a", title: "fresher", messages: [], createdAt: 1, updatedAt: 60 });
    expect(fresher.title).toBe("fresher");
    expect(s.list(owner)[0].createdAt).toBe(1);
  });

  it("removes only the owner's copy", () => {
    const s = store();
    s.upsert(owner, { id: "a", title: "A", messages: [], createdAt: 1, updatedAt: 10 });
    s.upsert(other, { id: "a", title: "A2", messages: [], createdAt: 1, updatedAt: 10 });
    expect(s.remove(owner, "a")).toBe(true);
    expect(s.list(owner)).toEqual([]);
    expect(s.list(other)).toHaveLength(1);
    expect(s.remove(owner, "a")).toBe(false);
  });

  it("persists toolbar metadata through updateMeta and message syncs never overwrite it", () => {
    const s = store();
    s.upsert(owner, { id: "a", title: "Derived title", messages: [], createdAt: 1, updatedAt: 10 });
    const fresh = s.list(owner)[0];
    expect(fresh.pinned).toBe(false);
    expect(fresh.archived).toBe(false);
    expect(fresh.titleOverride).toBeNull();

    const renamed = s.updateMeta(owner, "a", { titleOverride: "  My project  ", pinned: true });
    expect(renamed?.titleOverride).toBe("My project");
    expect(renamed?.pinned).toBe(true);

    // A newer message sync (which carries no metadata) must not
    // clear the pin or the rename.
    s.upsert(owner, { id: "a", title: "Derived title v2", messages: [{ role: "user", content: "more" }], createdAt: 1, updatedAt: 20 });
    const after = s.list(owner)[0];
    expect(after.title).toBe("Derived title v2");
    expect(after.pinned).toBe(true);
    expect(after.titleOverride).toBe("My project");

    // Clearing the override with an empty value restores the
    // derived title; archiving is owner-scoped.
    expect(s.updateMeta(owner, "a", { titleOverride: "" })?.titleOverride).toBeNull();
    expect(s.updateMeta(other, "a", { archived: true })).toBeUndefined();
    expect(s.updateMeta(owner, "a", { archived: true })?.archived).toBe(true);
    expect(s.updateMeta(owner, "missing", { pinned: true })).toBeUndefined();
  });

  it("rejects oversized conversations", () => {
    const s = store();
    const big = "x".repeat(5 * 1024 * 1024);
    expect(() =>
      s.upsert(owner, { id: "a", title: "A", messages: [{ role: "user", content: big }], createdAt: 1, updatedAt: 10 }),
    ).toThrow(/size limit/);
  });
});

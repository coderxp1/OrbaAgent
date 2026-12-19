import { describe, expect, it } from "vitest";
import { planProjectImport } from "./project-import-plan";

describe("project import planning", () => {
  it.each([100, 500, 1000, 5000])("keeps all %i source paths", async (count) => {
    const files = Array.from({ length: count }, (_, n) => ({ path: `src/components/File${n}.tsx`, size: 12 }));
    expect(await planProjectImport(files)).toEqual({ included: files, excluded: [], totalBytes: count * 12 });
  });

  it("reports excluded dependencies and credentials and respects nested ignore rules", async () => {
    const result = await planProjectImport([
      { path: ".gitignore", size: 20, readIgnoreRules: async () => "*.log\nfixtures/\n" },
      { path: "src/.gitignore", size: 20, readIgnoreRules: async () => "!keep.log\n" },
      ...["src/index.ts", "src/keep.log", "src/drop.log", "fixtures/example.ts",
        "src/.env.local", "src/.env.local/data.txt", "key.pem", "node_modules/pkg/index.js"].map((path) => ({ path, size: 1 })),
    ]);
    expect(result.included.map(({ path }) => path)).toEqual([".gitignore", "src/.gitignore", "src/index.ts", "src/keep.log"]);
    expect(result.excluded.map(({ reason }) => reason)).toEqual(["gitignore", "gitignore", "sensitive", "sensitive", "sensitive", "generated"]);
  });

  it("rejects traversal and ambiguous paths", async () => {
    await expect(planProjectImport([{ path: "../outside", size: 1 }])).rejects.toThrow();
    await expect(planProjectImport([{ path: "A.ts", size: 1 }, { path: "a.ts", size: 1 }])).rejects.toThrow();
  });
});

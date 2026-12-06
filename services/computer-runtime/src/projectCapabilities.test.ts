import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { discoverProjectWorkerCapabilities } from "./projectCapabilities.js";

it("reports only executable files from the PATH directories, with probed versions", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-capabilities-"));
  const bin = join(root, "bin");
  const extra = join(root, "extra");
  await mkdir(bin);
  await mkdir(extra);
  try {
    for (const [dir, name, mode] of [
      [bin, "node", 0o755],
      [bin, "validate", 0o755],
      [bin, "README", 0o644],
      [extra, "node", 0o755],
      [extra, "python3", 0o700],
    ] as const) {
      const path = join(dir, name);
      await writeFile(path, "#!/bin/sh\n");
      await chmod(path, mode);
    }
    const probed: string[] = [];
    const capabilities = await discoverProjectWorkerCapabilities({
      pathDirs: [bin, extra],
      probeVersion: async (path) => {
        probed.push(path);
        return path.endsWith("node") ? "v22.11.0" : undefined;
      },
    });
    // Non-executables are excluded, duplicates across PATH dirs collapse,
    // and the inventory is sorted for stable messages.
    expect(capabilities.executables).toEqual(["node", "python3", "validate"]);
    expect(capabilities.versions).toEqual({ node: "v22.11.0" });
    // Versions are probed only for the shortlist (node, python3), never for
    // arbitrary binaries such as "validate".
    expect(probed.map((path) => path.split("/").at(-1)).sort()).toEqual(["node", "python3"]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

it("fails visibly instead of inventing an inventory when nothing is executable", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-capabilities-empty-"));
  try {
    await expect(discoverProjectWorkerCapabilities({ pathDirs: [root] })).rejects.toThrow(
      "executable inventory is empty",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

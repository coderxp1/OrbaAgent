import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveWorkspacePath } from "./workspacePath.js";

it("allows existing files and new nested targets, but rejects external paths and junctions", async () => {
  const parent = await mkdtemp(join(tmpdir(), "orba-containment-"));
  const root = join(parent, "workspace");
  const sibling = join(parent, "workspace-other");
  try {
    await mkdir(root);
    await mkdir(sibling);
    await writeFile(join(root, "hello.txt"), "hello");
    await symlink(sibling, join(root, "redirect"), "junction");
    expect(await resolveWorkspacePath(root, "hello.txt")).toBe(join(root, "hello.txt"));
    expect(await resolveWorkspacePath(root, "nested/new.txt")).toBe(join(root, "nested", "new.txt"));
    for (const candidate of ["../workspace-other/x", "..\\workspace-other\\x",
      "/etc/passwd", "C:\\outside", "C:outside", sibling, "redirect/new.txt", "hello.txt/child"]) {
      await expect(resolveWorkspacePath(root, candidate)).rejects.toThrow();
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ToolExecutionContext } from "./base.js";
import { ReadFileTool, WriteFileTool } from "./filesystem.js";

it("writes and reads an isolated file and leaves linked external files untouched", async () => {
  const parent = await mkdtemp(join(tmpdir(), "orba-file-tools-"));
  const workspaceDir = join(parent, "workspace");
  const sibling = join(parent, "workspace-other");
  const context = { workspaceDir } as ToolExecutionContext;
  try {
    await mkdir(workspaceDir);
    await mkdir(sibling);
    const external = join(sibling, "hello.txt");
    await writeFile(external, "unchanged");
    await symlink(sibling, join(workspaceDir, "redirect"), "junction");
    await link(external, join(workspaceDir, "hardlink.txt"));
    const writer = new WriteFileTool();
    const reader = new ReadFileTool();
    const content = "Orba can execute tools";
    expect(await writer.execute({ filePath: "hello.txt", content }, context))
      .toMatchObject({ success: true });
    expect(await reader.execute({ filePath: "hello.txt" }, context))
      .toMatchObject({ success: true, output: content });
    expect(await readFile(join(workspaceDir, "hello.txt"), "utf8")).toBe(content);
    for (const filePath of ["../workspace-other/hello.txt", "redirect/hello.txt", "hardlink.txt"]) {
      expect(await writer.execute({ filePath, content }, context)).toMatchObject({ success: false });
      expect(await reader.execute({ filePath }, context)).toMatchObject({ success: false });
    }
    expect(await readFile(external, "utf8")).toBe("unchanged");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

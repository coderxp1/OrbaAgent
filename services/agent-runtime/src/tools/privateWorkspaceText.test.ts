import { chmod, link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createWorkspaceText, readWorkspaceText } from "./privateWorkspaceText.js";

it.skipIf(process.platform !== "linux")("pins a private directory and denies aliases, overwrites and traversal", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-private-"));
  const other = await mkdtemp(join(tmpdir(), "orba-other-"));
  try {
    await createWorkspaceText(root, "hello.txt", "Orba can execute tools");
    expect(await readWorkspaceText(root, "hello.txt")).toBe("Orba can execute tools");
    expect(await readFile(join(root, "hello.txt"), "utf8")).toBe("Orba can execute tools");
    await expect(createWorkspaceText(root, "hello.txt", "overwritten")).rejects.toThrow();
    await expect(createWorkspaceText(root, "../escape.txt", "escape")).rejects.toThrow();
    const outside = join(other, "sensitive.txt");
    await writeFile(outside, "private", { mode: 0o600 });
    await symlink(outside, join(root, "link.txt"));
    await link(outside, join(root, "hardlink.txt"));
    await expect(readWorkspaceText(root, "link.txt")).rejects.toThrow();
    await expect(readWorkspaceText(root, "hardlink.txt")).rejects.toThrow();
    await expect(readWorkspaceText(root, other)).rejects.toThrow();
    await chmod(root, 0o755);
    await expect(readWorkspaceText(root, "hello.txt")).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

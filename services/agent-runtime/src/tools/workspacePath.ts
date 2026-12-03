import { lstat, realpath } from "node:fs/promises";
import * as path from "node:path";

/** Callers must also isolate the workspace from concurrent untrusted filesystem writers. */
export async function resolveWorkspacePath(
  workspaceDir: string,
  relativePath: string,
  allowRoot = false,
): Promise<string> {
  const segments = relativePath.split(/[\\/]/);
  if (!relativePath || path.posix.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath) ||
      /[:\0]/.test(relativePath) || segments.some((segment) => segment === ".." ||
        (segment !== "." && /[ .]$/.test(segment)))) {
    throw new Error("Path must be relative to the workspace.");
  }
  const root = await realpath(workspaceDir);
  if (!(await lstat(root)).isDirectory()) throw new Error("Workspace is not a directory.");
  const parts = segments.filter((segment) => segment !== "." && segment !== "");
  if (!allowRoot && parts.length === 0) throw new Error("Workspace root is not a file target.");
  let target = root;
  for (const [index, part] of parts.entries()) {
    target = path.join(target, part);
    try {
      const entry = await lstat(target);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && (!entry.isFile() || entry.nlink > 1)) ||
          (index < parts.length - 1 && !entry.isDirectory())) {
        throw new Error("Unsafe workspace path.");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return target;
}

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

const maxBytes = 64 * 1024;

async function inWorkspace<T>(
  root: string,
  name: string,
  run: (target: string) => Promise<T>,
): Promise<T> {
  if (process.platform !== "linux" || !root.startsWith("/")) {
    throw new Error("Linux private workspace required");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name)) {
    throw new Error("Expected a single filename");
  }
  const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = await directory.stat();
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
      throw new Error("Workspace must be private and owned by the worker");
    }
    return await run(`/proc/self/fd/${directory.fd}/${name}`);
  } finally {
    await directory.close();
  }
}

async function useFile<T>(
  target: string,
  flags: number,
  run: (handle: FileHandle) => Promise<T>,
): Promise<T> {
  const handle = await open(target, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 || stat.size > maxBytes) {
      throw new Error("Unsafe workspace file");
    }
    return await run(handle);
  } finally {
    await handle.close();
  }
}

// The server must supply a trusted, owner-bound root with trusted ancestors.
export async function createWorkspaceText(root: string, name: string, content: string): Promise<void> {
  if (Buffer.byteLength(content) > maxBytes) throw new Error("Workspace file too large");
  await inWorkspace(root, name, (target) =>
    useFile(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      (handle) => handle.writeFile(content, "utf8")),
  );
}

export async function readWorkspaceText(root: string, name: string): Promise<string> {
  return inWorkspace(root, name, (target) =>
    useFile(target, constants.O_RDONLY, async (handle) => {
      const buffer = Buffer.alloc(maxBytes + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > maxBytes) throw new Error("Workspace file too large");
      return buffer.toString("utf8", 0, offset);
    }),
  );
}

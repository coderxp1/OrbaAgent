import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

export async function readProjectSnapshot(workspace: string, signal: AbortSignal) {
  if (await realpath(workspace) !== workspace) throw new Error("Invalid workspace");
  const files: Array<{ path: string; base64: string; sha256: string }> = [];
  // 64 MB total: a media-rich site (a dozen generated photos plus
  // a hero video) legitimately exceeds the old 16 MB budget — the
  // 2026-12-09 benchmark workspace was 17 MB and every snapshot
  // was refused, so nothing could be reviewed or previewed.
  let remaining = 64 * 1024 * 1024;
  let entries = 0;
  async function walk(prefix: string, depth: number) {
    if (depth > 24) throw new Error("Project tree too deep");
    for await (const entry of await opendir(join(workspace, prefix))) {
      signal.throwIfAborted();
      if (++entries > 1024 || /[\\:\x00-\x1f]/.test(entry.name) || entry.name === "." || entry.name === "..")
        throw new Error("Invalid project tree");
      const path = prefix ? prefix + "/" + entry.name : entry.name;
      const full = join(workspace, path);
      if (entry.isDirectory()) {
        if (await realpath(full) !== full) throw new Error("Invalid project directory");
        await walk(path, depth + 1);
      } else {
        if (!entry.isFile() || files.length >= 256) throw new Error("Unsupported project entry");
        const stat = await lstat(full);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > remaining)
          throw new Error("Invalid project file");
        const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const verified = await file.stat();
          if (!verified.isFile() || verified.ino !== stat.ino || verified.dev !== stat.dev ||
              verified.nlink !== 1 || verified.size !== stat.size) throw new Error("Project changed during snapshot");
          const data = Buffer.alloc(stat.size);
          let offset = 0;
          while (offset < data.length) {
            const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
            if (!bytesRead) throw new Error("Incomplete project snapshot");
            offset += bytesRead;
          }
          remaining -= data.length;
          files.push({ path, base64: data.toString("base64"), sha256: createHash("sha256").update(data).digest("hex") });
        } finally {
          await file.close();
        }
      }
    }
  }
  await walk("", 0);
  return files;
}

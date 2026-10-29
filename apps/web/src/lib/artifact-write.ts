import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { resolveWithinBase } from "@orbaagent/shared";
export class UploadBoundaryError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export function safeSegment(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
}
export async function boundedFormData(request: Request, limit: number): Promise<FormData> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit))
    throw new UploadBoundaryError(413, "Request too large");
  if (!request.body) throw new UploadBoundaryError(400, "Body required");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new UploadBoundaryError(413, "Request too large");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return await new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: new Uint8Array(Buffer.concat(chunks)),
    }).formData();
  } catch {
    throw new UploadBoundaryError(400, "Expected multipart/form-data");
  }
}
async function ensureDirectories(root: string, target: string): Promise<void> {
  let cursor = root;
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`))
    throw new UploadBoundaryError(403, "Forbidden path");
  for (const part of rel.split(sep).filter(Boolean)) {
    cursor = join(cursor, part);
    try {
      await mkdir(cursor);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const info = await lstat(cursor);
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new UploadBoundaryError(403, "Unsafe storage directory");
  }
}
export async function artifactTarget(
  base: string,
  tenant: string,
  bundle: string,
  relPath: string,
): Promise<{ root: string; path: string }> {
  if (!safeSegment(tenant) || !safeSegment(bundle) || !relPath || relPath.includes("\\"))
    throw new UploadBoundaryError(400, "Invalid artifact path");
  await mkdir(base, { recursive: true });
  const root = await realpath(base);
  let path: string;
  try {
    path = resolveWithinBase(join(root, tenant, bundle), relPath.split("/"));
  } catch {
    throw new UploadBoundaryError(400, "Invalid artifact path");
  }
  if (path === join(root, tenant, bundle)) throw new UploadBoundaryError(400, "File path required");
  await ensureDirectories(root, dirname(path));
  return { root, path };
}
export async function writeArtifactExclusive(
  base: string,
  tenant: string,
  bundle: string,
  relPath: string,
  bytes: Uint8Array,
): Promise<void> {
  const { path } = await artifactTarget(base, tenant, bundle, relPath);
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ELOOP")
      throw new UploadBoundaryError(409, "Artifact already exists");
    throw e;
  }
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

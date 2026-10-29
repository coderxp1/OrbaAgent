import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { resolveWithinBase } from "@orbaagent/shared";
export class UnsafeArtifactPath extends Error {}
/** Reject symlinks, including a tenant root pointing at another tenant. This is
 * containment for server-owned storage, not a hostile-writer filesystem sandbox.
 * A future storage adapter must provide immutable objects / descriptor-relative I/O.
 */
export async function containedArtifactPath(
  base: string,
  tenant: string,
  parts: readonly string[],
): Promise<string> {
  if (!tenant || tenant === "." || tenant === ".." || /[\\/\0]/.test(tenant))
    throw new UnsafeArtifactPath();
  const root = await realpath(base);
  const tenantRoot = join(root, tenant);
  const target = resolveWithinBase(tenantRoot, parts);
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new UnsafeArtifactPath();
  let cursor = root;
  for (const segment of rel.split(sep)) {
    cursor = join(cursor, segment);
    if ((await lstat(cursor)).isSymbolicLink()) throw new UnsafeArtifactPath();
  }
  return target;
}

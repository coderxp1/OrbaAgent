// Project snapshot limits apply before this projection. Keep the full
// snapshot digest for replay protection, publish only the compiled tree.
export function museBuildFiles(files: Map<string, Uint8Array>, internal: boolean) {
  const pkg = files.get("package.json");
  if (!internal || !pkg) return files;
  let vite = false;
  try {
    const meta = JSON.parse(new TextDecoder().decode(pkg));
    vite = Boolean(meta?.devDependencies?.vite || meta?.dependencies?.vite);
  } catch { return files; }
  if (!vite) return files;
  if (!files.has("dist/index.html")) throw new Error("Missing Vite build");
  const output = new Map<string, Uint8Array>();
  for (const [path, data] of files) {
    if (!path.startsWith("dist/")) continue;
    const relative = path.slice(5);
    if (relative.split("/").some(part => !part || part === "." || part === ".." || part.includes("\\")))
      throw new Error("Unsafe build path");
    output.set(relative, data);
  }
  return output;
}

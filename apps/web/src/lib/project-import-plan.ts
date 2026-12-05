import ignore from "ignore";

export interface ProjectImportEntry {
  path: string;
  size: number;
  readIgnoreRules?: () => Promise<string>;
}

const generated = new Set([".git", "node_modules", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache", "__pycache__", ".venv", "dist", "build", "coverage"]);
const sensitive = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|credentials(?:\.[^.]+)?|secrets(?:\.[^.]+)?|.*\.(?:pem|key|p12|pfx))$/i;

function segments(path: string) {
  const parts = path.split("/");
  if (path.length > 1024 || parts.some((part) =>
    !part || part === "." || part === ".." ||
    /[\\:\u0000-\u001f]/.test(part) || /[. ]$/.test(part))) {
    throw new Error("Invalid relative project path");
  }
  return parts;
}

/** Classify project paths before file bytes are transferred. */
export async function planProjectImport(entries: Iterable<ProjectImportEntry>, signal?: AbortSignal) {
  const indexed = new Map<string, { entry: ProjectImportEntry; parts: string[] }>();
  for (const entry of entries) {
    signal?.throwIfAborted();
    const parts = segments(entry.path);
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error("Invalid project file size");
    const canonical = entry.path.normalize("NFC").toLowerCase();
    if (indexed.has(canonical)) throw new Error("Conflicting project paths");
    indexed.set(canonical, { entry, parts });
  }

  const rules = new Map<string, ReturnType<typeof ignore>>();
  for (const { entry, parts } of indexed.values()) {
    signal?.throwIfAborted();
    if (parts.at(-1) !== ".gitignore" || !entry.readIgnoreRules ||
        parts.some((part) => generated.has(part.toLowerCase()) || sensitive.test(part))) continue;
    if (entry.size > 256 * 1024) throw new Error("Project ignore rules exceed size limit");
    rules.set(parts.slice(0, -1).join("/"), ignore().add(await entry.readIgnoreRules()));
  }

  const included: ProjectImportEntry[] = [];
  const excluded: Array<{ path: string; reason: "sensitive" | "generated" | "gitignore" }> = [];
  let totalBytes = 0;
  for (const { entry, parts } of indexed.values()) {
    signal?.throwIfAborted();
    const directories = parts.slice(0, -1);
    let reason: (typeof excluded)[number]["reason"] | undefined;
    if (parts.some((part) => sensitive.test(part))) reason = "sensitive";
    else if (directories.some((part) => generated.has(part.toLowerCase()))) reason = "generated";
    else {
      for (let depth = 1; depth <= parts.length && !reason; depth++) {
        let ignored = false;
        for (let base = 0; base < depth; base++) {
          const rule = rules.get(parts.slice(0, base).join("/"));
          if (!rule) continue;
          const relative = parts.slice(base, depth).join("/") + (depth < parts.length ? "/" : "");
          const match = rule.test(relative);
          if (match.ignored || match.unignored) ignored = match.ignored;
        }
        if (ignored) reason = "gitignore";
      }
    }
    if (reason) excluded.push({ path: entry.path, reason });
    else {
      included.push(entry);
      totalBytes += entry.size;
      if (!Number.isSafeInteger(totalBytes)) throw new Error("Invalid total project size");
    }
  }
  return { included, excluded, totalBytes };
}

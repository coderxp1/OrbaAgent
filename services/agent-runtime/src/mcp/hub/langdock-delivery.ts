import { HubError } from "./http.js";

/**
 * The structured project-delivery contract for Langdock specialist execution.
 *
 * A specialist does not write files itself. It returns exactly one delivery
 * object, and Orba validates the whole object before anything is applied:
 * any violation rejects the delivery as a whole, never partially. Files are
 * then written through Orba's managed-project tools, so every existing gate
 * (capability checks, server-side reference validation, snapshot-bound
 * publish, browser review) applies unchanged. Photography is never a file:
 * it arrives as asset entries whose source URLs Orba downloads, verifies
 * and installs under the canonical assets/ contract.
 */
export interface LangdockDeliveryFile {
  path: string;
  content: string;
}

export interface LangdockDeliveryAsset {
  name: string;
  sourceUrl: string;
}

export interface LangdockDelivery {
  summary: string;
  files: LangdockDeliveryFile[];
  assets: LangdockDeliveryAsset[];
  notes: string;
}

export const LANGDOCK_DELIVERY_LIMITS = {
  maxFiles: 24,
  // Matches the managed project_write_file per-file limit, so a delivery
  // that passes this contract can always be applied through the real tools.
  maxFileBytes: 16 * 1024,
  maxTotalBytes: 256 * 1024,
  maxAssets: 8,
  maxSummaryChars: 4000,
  maxNotesChars: 8000,
  maxPathChars: 200,
  maxAssetNameChars: 120,
  maxSourceUrlChars: 2048,
} as const;

// The same relative-path rule the managed project tools enforce: word
// characters and a small punctuation set, slash-separated, no leading slash.
const allowedPath = /^(?:[\w@.+() -]+\/)*[\w@.+() -]+$/;
const allowedAssetName = /^[\w@.+() -]+\.(?:jpe?g|png|webp|avif)$/i;

export const LANGDOCK_DELIVERY_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "files", "assets", "notes"],
  properties: {
    summary: {
      type: "string",
      description: "What was built, in one short paragraph.",
      maxLength: LANGDOCK_DELIVERY_LIMITS.maxSummaryChars,
    },
    files: {
      type: "array",
      description:
        "Complete project files to write verbatim. Paths are project-relative (for example index.html or pages/about.html), never absolute, never under assets/. Reference each photography asset exactly as assets/<asset name>; Orba rewrites the reference to the verified installed path before writing.",
      maxItems: LANGDOCK_DELIVERY_LIMITS.maxFiles,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "content"],
        properties: {
          path: { type: "string", maxLength: LANGDOCK_DELIVERY_LIMITS.maxPathChars },
          content: { type: "string", maxLength: LANGDOCK_DELIVERY_LIMITS.maxFileBytes },
        },
      },
    },
    assets: {
      type: "array",
      description:
        "Original photography the project needs, as downloadable https URLs. Orba downloads, verifies and installs each asset; placeholder image services are rejected.",
      maxItems: LANGDOCK_DELIVERY_LIMITS.maxAssets,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "sourceUrl"],
        properties: {
          name: {
            type: "string",
            description: "File name the project files reference, ending in .jpg, .jpeg, .png, .webp or .avif.",
            maxLength: LANGDOCK_DELIVERY_LIMITS.maxAssetNameChars,
          },
          sourceUrl: { type: "string", maxLength: LANGDOCK_DELIVERY_LIMITS.maxSourceUrlChars },
        },
      },
    },
    notes: {
      type: "string",
      description: "Anything Orba or the user must know about the delivery, including anything not delivered.",
      maxLength: LANGDOCK_DELIVERY_LIMITS.maxNotesChars,
    },
  },
} as const;

/** The instruction block appended to a task brief for a delivery call. */
export function langdockDeliveryInstructions(assetsOnly: boolean): string {
  return [
    "Return exactly one JSON object matching the provided schema. Do not add commentary outside the JSON object.",
    assetsOnly
      ? "This request is photography only: return an empty files array and one assets entry per photograph."
      : "Put every project file you want written in files, complete and verbatim. Orba writes them into an isolated project workspace and runs its own validation, browser inspection and publication gates; you cannot publish or inspect anything yourself.",
    "Reference each photograph in file contents exactly as assets/<asset name>, using the name from its assets entry. Orba downloads, verifies and installs the real file, then rewrites the reference to the installed path.",
    "Never reference placeholder image services or stock placeholder URLs. If you cannot supply an asset, omit it and say so in notes; Orba reports undelivered photography instead of substituting anything.",
  ].join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(record).every((key) => keys.includes(key));
}

function validProjectPath(path: string): boolean {
  return (
    path.length <= LANGDOCK_DELIVERY_LIMITS.maxPathChars &&
    !path.includes("\\") &&
    allowedPath.test(path) &&
    !path.split("/").some((part) => part === "." || part === ".." || part.startsWith(".git")) &&
    // Photography and other binary assets are installed only through the
    // verified asset path; a delivery may not write under assets/ directly.
    path !== "assets" &&
    !path.startsWith("assets/")
  );
}

/**
 * Validate an untrusted specialist result against the delivery contract.
 * Throws a HubError on the first violation; nothing is returned partially.
 */
export function parseLangdockDelivery(
  value: unknown,
  options: { assetsOnly?: boolean } = {},
): LangdockDelivery {
  if (!isRecord(value) || !onlyKeys(value, ["summary", "files", "assets", "notes"]))
    throw new HubError("LANGDOCK_DELIVERY_INVALID");
  const { summary, files, assets, notes } = value;
  if (
    typeof summary !== "string" || !summary.trim() ||
    summary.length > LANGDOCK_DELIVERY_LIMITS.maxSummaryChars ||
    typeof notes !== "string" || notes.length > LANGDOCK_DELIVERY_LIMITS.maxNotesChars ||
    !Array.isArray(files) || !Array.isArray(assets)
  )
    throw new HubError("LANGDOCK_DELIVERY_INVALID");
  if (options.assetsOnly && files.length > 0) throw new HubError("LANGDOCK_DELIVERY_INVALID");
  if (files.length > LANGDOCK_DELIVERY_LIMITS.maxFiles || assets.length > LANGDOCK_DELIVERY_LIMITS.maxAssets)
    throw new HubError("LANGDOCK_DELIVERY_TOO_LARGE");

  const seenPaths = new Set<string>();
  let totalBytes = 0;
  const parsedFiles: LangdockDeliveryFile[] = files.map((file) => {
    if (!isRecord(file) || !onlyKeys(file, ["path", "content"]) ||
        typeof file.path !== "string" || typeof file.content !== "string")
      throw new HubError("LANGDOCK_DELIVERY_INVALID");
    if (!validProjectPath(file.path)) throw new HubError("LANGDOCK_DELIVERY_INVALID_PATH");
    const bytes = Buffer.byteLength(file.content);
    if (bytes > LANGDOCK_DELIVERY_LIMITS.maxFileBytes) throw new HubError("LANGDOCK_DELIVERY_TOO_LARGE");
    totalBytes += bytes;
    if (totalBytes > LANGDOCK_DELIVERY_LIMITS.maxTotalBytes) throw new HubError("LANGDOCK_DELIVERY_TOO_LARGE");
    if (seenPaths.has(file.path)) throw new HubError("LANGDOCK_DELIVERY_INVALID");
    seenPaths.add(file.path);
    return { path: file.path, content: file.content };
  });

  const seenNames = new Set<string>();
  const parsedAssets: LangdockDeliveryAsset[] = assets.map((asset) => {
    if (!isRecord(asset) || !onlyKeys(asset, ["name", "sourceUrl"]) ||
        typeof asset.name !== "string" || typeof asset.sourceUrl !== "string")
      throw new HubError("LANGDOCK_DELIVERY_INVALID_ASSET");
    if (asset.name.length > LANGDOCK_DELIVERY_LIMITS.maxAssetNameChars || !allowedAssetName.test(asset.name))
      throw new HubError("LANGDOCK_DELIVERY_INVALID_ASSET");
    const nameKey = asset.name.toLowerCase();
    if (seenNames.has(nameKey)) throw new HubError("LANGDOCK_DELIVERY_INVALID_ASSET");
    seenNames.add(nameKey);
    if (asset.sourceUrl.length > LANGDOCK_DELIVERY_LIMITS.maxSourceUrlChars)
      throw new HubError("LANGDOCK_DELIVERY_INVALID_ASSET");
    let url: URL;
    try {
      url = new URL(asset.sourceUrl);
    } catch {
      throw new HubError("LANGDOCK_DELIVERY_INVALID_ASSET");
    }
    if (url.protocol !== "https:" || url.username || url.password)
      throw new HubError("LANGDOCK_DELIVERY_INVALID_ASSET");
    return { name: asset.name, sourceUrl: asset.sourceUrl };
  });

  return { summary, files: parsedFiles, assets: parsedAssets, notes };
}

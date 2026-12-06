import { installProjectImageBytes } from "../project-image";
import type { ImportOwner } from "../project-worker-import";

/**
 * Asset delivery for Langdock specialist execution. A specialist supplies
 * only a source URL; Orba downloads the bytes itself, verifies and installs
 * them through the same signed asset path as Orba-generated photography
 * (installProjectImageBytes), and the project references the installed
 * assets/orba-image-<sha256>.webp path. Placeholder image services are
 * rejected before any download: a placeholder is not original photography,
 * even when it decodes.
 */
export const PLACEHOLDER_ASSET_HOSTS: readonly string[] = [
  "via.placeholder.com",
  "placehold.co",
  "placehold.it",
  "dummyimage.com",
  "placeholder.com",
  "www.placeholder.com",
];

const MAX_ASSET_DOWNLOAD_BYTES = 16 * 1024 * 1024;

/** Returns a rejection reason for a specialist asset URL, or undefined when the URL may be downloaded. */
export function specialistAssetRejection(sourceUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(sourceUrl);
  } catch {
    return "The asset URL is not a valid URL.";
  }
  if (url.protocol !== "https:" || url.username || url.password)
    return "The asset URL must be https without embedded credentials.";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || host === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":"))
    return "The asset URL must name a public host.";
  if (PLACEHOLDER_ASSET_HOSTS.some((placeholder) => host === placeholder || host.endsWith("." + placeholder)))
    return "Placeholder image services are not original photography and are rejected.";
  return undefined;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Bounded https download: at most 3 redirects (each re-validated), 16 MiB cap, 30 s timeout. */
export async function downloadSpecialistAsset(
  sourceUrl: string,
  signal: AbortSignal,
  fetchImpl: FetchLike = fetch,
): Promise<Buffer> {
  let current = sourceUrl;
  for (let hop = 0; hop <= 3; hop++) {
    const rejection = specialistAssetRejection(current);
    if (rejection) throw new Error(rejection);
    const timeout = AbortSignal.timeout(30_000);
    const response = await fetchImpl(current, {
      redirect: "manual",
      signal: AbortSignal.any([signal, timeout]),
      headers: { Accept: "image/*" },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || hop === 3) throw new Error("The asset URL redirected too many times.");
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok || !response.body) throw new Error("The asset could not be downloaded.");
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (Number.isSafeInteger(declared) && declared > MAX_ASSET_DOWNLOAD_BYTES)
      throw new Error("The asset exceeds the download limit.");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > MAX_ASSET_DOWNLOAD_BYTES) {
          await reader.cancel();
          throw new Error("The asset exceeds the download limit.");
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  }
  throw new Error("The asset could not be downloaded.");
}

/**
 * Download one specialist asset and install it under the assets/ contract.
 * Throws with a plain-language reason on any failure; the caller records the
 * asset as not installed and never substitutes anything for it.
 */
export async function installSpecialistAsset(
  sourceUrl: string,
  scope: ImportOwner,
  current: { project: string; id: string },
  signal: AbortSignal,
  sshConfig?: string,
  fetchImpl?: FetchLike,
) {
  const rejection = specialistAssetRejection(sourceUrl);
  if (rejection) throw new Error(rejection);
  const original = await downloadSpecialistAsset(sourceUrl, signal, fetchImpl);
  return installProjectImageBytes(original, scope, current, signal, sshConfig);
}

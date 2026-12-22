/**
 * Packaging test (slices 7-8): builds the real distributable zips via
 * scripts/package.mjs and asserts
 * - the zip's file list matches the package allowlist EXACTLY
 *   (no dev/test files, no source maps, no fixtures, nothing extra);
 * - builds are byte-identical per origin (deterministic packaging);
 * - the packaged manifest carries the source manifest's version;
 * - per-origin hygiene: the production build contains no URL literal
 *   other than https://orbaagent.dev, and the staging build contains
 *   no URL literal other than https://staging.orbaagent.dev — in
 *   particular no bare production origin survives anywhere in it;
 * - the staging variant is unmistakable: zip name and the manifest
 *   display name both carry the staging marker, and its host
 *   permissions / API base point at staging only;
 * - cross-contamination refusal: a staging build of a tree whose
 *   sources carry a production endpoint outside the two legitimate
 *   origin carriers fails the gate instead of shipping.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(appDir, "scripts", "package.mjs");

const PRODUCTION_ORIGIN = "https://orbaagent.dev";
const STAGING_ORIGIN = "https://staging.orbaagent.dev";

/** The exact, complete file list of the distributable package. */
const EXPECTED_FILES = [
  "dist/background/api-client.js",
  "dist/background/browser-api.js",
  "dist/background/channel-client.js",
  "dist/background/client-journal.js",
  "dist/background/command-executor.js",
  "dist/background/device-key.js",
  "dist/background/pairing.js",
  "dist/background/poll-transport.js",
  "dist/background/service-worker.js",
  "dist/background/tab-registry.js",
  "dist/background/tabs-port.js",
  "dist/background/worker-core.js",
  "dist/content/content-script.js",
  "dist/content/page-safety.js",
  "dist/shared/command-protocol.js",
  "dist/shared/device-auth.js",
  "dist/shared/panel-protocol.js",
  "dist/shared/permission-contract.js",
  "dist/sidepanel/index.html",
  "dist/sidepanel/panel-client.js",
  "dist/sidepanel/panel.js",
  "dist/sidepanel/permission-card.js",
  "manifest.json",
];

interface PackageSummary {
  name: string;
  version: string;
  origin: string;
  zip: string;
  zipName: string;
  sha256: string;
  files: string[];
}

function buildPackage(origin?: string): { summary: PackageSummary; zipBytes: Buffer } {
  const out = mkdtempSync(join(tmpdir(), "orba-ext-package-"));
  const args = [script, "--out", out, "--json"];
  if (origin) args.push("--origin", origin);
  const stdout = execFileSync(process.execPath, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const summary = JSON.parse(stdout.trim()) as PackageSummary;
  return { summary, zipBytes: readFileSync(summary.zip) };
}

/** Read entry names from a zip's central directory, in stored order. */
function zipEntryNames(zip: Buffer): string[] {
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0; i -= 1) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip: no end-of-central-directory record");
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  const names: string[] = [];
  for (let n = 0; n < count; n += 1) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("corrupt central directory");
    }
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    names.push(zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8"));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

/** Extract one entry's bytes (deflate via the local header offset). */
function zipEntryData(zip: Buffer, wanted: string): Buffer {
  let offset = 0;
  for (;;) {
    if (zip.readUInt32LE(offset) !== 0x04034b50) throw new Error("corrupt local header");
    const nameLength = zip.readUInt16LE(offset + 26);
    const extraLength = zip.readUInt16LE(offset + 28);
    const compressedSize = zip.readUInt32LE(offset + 18);
    const name = zip.subarray(offset + 30, offset + 30 + nameLength).toString("utf8");
    const dataStart = offset + 30 + nameLength + extraLength;
    if (name === wanted) {
      return zip.subarray(dataStart, dataStart + compressedSize);
    }
    offset = dataStart + compressedSize;
  }
}

function zipEntryText(zip: Buffer, name: string): string {
  return inflateRawSync(zipEntryData(zip, name)).toString("utf8");
}

/**
 * Every concrete URL literal in the package, normalized the same way
 * the packaging gate normalizes them (wildcard permission shapes
 * skipped, manifest `/*` suffixes stripped).
 */
function packageUrlOrigins(zip: Buffer): Set<string> {
  const origins = new Set<string>();
  for (const name of EXPECTED_FILES) {
    const text = zipEntryText(zip, name);
    for (const match of text.matchAll(/https?:\/\/[^\s"'`<>\)\]]+/g)) {
      if (match[0].includes("*")) continue;
      origins.add(match[0].replace(/\/\*$/, "").replace(/\/$/, ""));
    }
  }
  return origins;
}

describe("extension packaging (scripts/package.mjs)", () => {
  it(
    "builds a deterministic production zip whose file list matches the allowlist exactly",
    { timeout: 240_000 },
    () => {
      const first = buildPackage();
      const second = buildPackage();

      // Determinism: two builds from the same tree are byte-identical,
      // and the script's reported hash is the zip's real hash.
      const firstHash = createHash("sha256").update(first.zipBytes).digest("hex");
      expect(firstHash).toBe(first.summary.sha256);
      expect(second.summary.sha256).toBe(first.summary.sha256);
      expect(second.zipBytes.equals(first.zipBytes)).toBe(true);

      // The script's own file list and the zip's central directory both
      // match the allowlist exactly (sorted, nothing more, nothing less).
      expect(first.summary.files).toEqual(EXPECTED_FILES);
      expect(zipEntryNames(first.zipBytes)).toEqual(EXPECTED_FILES);

      // The packaged manifest is the source manifest, version included,
      // and the build is the production build: production origin only,
      // no staging literal anywhere.
      const sourceManifest = JSON.parse(
        readFileSync(join(appDir, "manifest.json"), "utf8"),
      ) as { version: string; name: string };
      expect(first.summary.version).toBe(sourceManifest.version);
      expect(first.summary.origin).toBe(PRODUCTION_ORIGIN);
      expect(first.summary.name).toBe(sourceManifest.name);
      expect(first.summary.zipName).toBe(
        `orba-extension-${sourceManifest.version}.zip`,
      );
      const packagedManifest = JSON.parse(
        zipEntryText(first.zipBytes, "manifest.json"),
      ) as { version: string };
      expect(packagedManifest.version).toBe(sourceManifest.version);
      expect(packageUrlOrigins(first.zipBytes)).toEqual(
        new Set([PRODUCTION_ORIGIN]),
      );
      for (const name of EXPECTED_FILES) {
        expect(zipEntryText(first.zipBytes, name)).not.toContain(STAGING_ORIGIN);
      }
    },
  );

  it(
    "builds a deterministic staging variant that carries no production origin",
    { timeout: 240_000 },
    () => {
      const first = buildPackage(STAGING_ORIGIN);
      const second = buildPackage(STAGING_ORIGIN);

      // Deterministic per origin, and a different artifact from the
      // production build.
      expect(second.summary.sha256).toBe(first.summary.sha256);
      expect(second.zipBytes.equals(first.zipBytes)).toBe(true);
      expect(first.summary.origin).toBe(STAGING_ORIGIN);
      expect(first.summary.files).toEqual(EXPECTED_FILES);
      expect(zipEntryNames(first.zipBytes)).toEqual(EXPECTED_FILES);

      // Confusion-proofing: the zip name and the manifest display name
      // both carry the staging marker.
      const sourceManifest = JSON.parse(
        readFileSync(join(appDir, "manifest.json"), "utf8"),
      ) as { version: string };
      expect(first.summary.zipName).toBe(
        `orba-extension-staging-${sourceManifest.version}.zip`,
      );
      expect(first.summary.name).toBe("Orba (Staging)");

      const packagedManifest = JSON.parse(
        zipEntryText(first.zipBytes, "manifest.json"),
      ) as {
        name: string;
        version: string;
        host_permissions: string[];
        externally_connectable: { matches: string[] };
      };
      expect(packagedManifest.name).toBe("Orba (Staging)");
      expect(packagedManifest.version).toBe(sourceManifest.version);
      expect(packagedManifest.host_permissions).toEqual([
        `${STAGING_ORIGIN}/*`,
      ]);
      expect(packagedManifest.externally_connectable.matches).toEqual([
        `${STAGING_ORIGIN}/*`,
      ]);

      // The compiled API base moved to staging.
      expect(
        zipEntryText(first.zipBytes, "dist/background/service-worker.js"),
      ).toContain(`"${STAGING_ORIGIN}"`);

      // Hygiene, per origin: every concrete URL literal in the package
      // is the staging origin, and the bare production origin literal
      // appears in no packaged file at all. (The staging origin string
      // does not contain the production origin as a substring, so this
      // scan is exact.)
      expect(packageUrlOrigins(first.zipBytes)).toEqual(
        new Set([STAGING_ORIGIN]),
      );
      for (const name of EXPECTED_FILES) {
        expect(zipEntryText(first.zipBytes, name)).not.toContain(
          PRODUCTION_ORIGIN,
        );
      }
    },
  );

  it(
    "refuses a staging build whose sources carry a production endpoint outside the retargeted carriers",
    { timeout: 240_000 },
    () => {
      // A disposable copy of the app (node_modules symlinked, build
      // outputs excluded) with a production endpoint planted in a
      // shared module — a file the variant retargeting does not own.
      // The staging gate must refuse the build, not rewrite or ship it.
      const copyDir = mkdtempSync(join(tmpdir(), "orba-ext-polluted-"));
      cpSync(appDir, copyDir, {
        recursive: true,
        filter: (src) => {
          const rel = relative(appDir, src);
          if (rel === "") return true;
          const top = rel.split(sep)[0];
          return top !== "node_modules" && top !== "dist" && top !== "build";
        },
      });
      symlinkSync(join(appDir, "node_modules"), join(copyDir, "node_modules"), "junction");
      appendFileSync(
        join(copyDir, "src", "shared", "command-protocol.ts"),
        `\nexport const PACKAGE_GATE_PROBE = "${PRODUCTION_ORIGIN}/probe";\n`,
      );

      const out = mkdtempSync(join(tmpdir(), "orba-ext-polluted-out-"));
      const result = spawnSync(
        process.execPath,
        [
          join(copyDir, "scripts", "package.mjs"),
          "--out",
          out,
          "--origin",
          STAGING_ORIGIN,
          "--json",
        ],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        `endpoint other than ${STAGING_ORIGIN}`,
      );
      expect(result.stderr).toContain("command-protocol");
    },
  );
});

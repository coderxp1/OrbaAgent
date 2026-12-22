#!/usr/bin/env node
/**
 * Reproducible packaging for the Orba browser extension (slice 7).
 *
 * Builds the extension from source (clean `dist/` + `npm run compile`),
 * assembles a distributable directory (`<out>/unpacked/`) and a
 * deterministic `.zip` (`<out>/orba-extension-<version>.zip`) suitable
 * for Chrome "Load unpacked" / developer distribution and as the
 * Edge Add-ons submission payload. The version is read from
 * `manifest.json`; this script never invents or bumps it.
 *
 * Determinism: zip entries are sorted by archive name, carry a fixed
 * DOS timestamp (1980-01-01, the zip epoch), fixed permissions, no
 * extra fields and no archive comment, and are deflated at level 9.
 * Two builds from the same tree produce byte-identical zips.
 *
 * Hygiene gates (the build fails rather than shipping a bad package):
 * - every packaged file must be `manifest.json`, a compiled `.js`
 *   under `dist/`, or the side-panel `dist/sidepanel/index.html`;
 * - no test files, no source maps, no fixtures anywhere in `dist/`;
 * - no URL literal in any packaged file except the single first-party
 *   API origin the build targets (this is what keeps test-fixture
 *   endpoints such as `*.example` out of the package — the stale
 *   pre-slice-3 `dist/sidepanel/fixtures.js` failed exactly this gate);
 * - no credential-shaped material (private keys, bearer tokens,
 *   session secrets) in any packaged file.
 *
 * Origins and variants (slice 8): the default build targets the
 * production origin `https://orbaagent.dev` and is byte-identical to
 * the slice-7 package. `--origin <url>` builds a variant package for
 * another first-party origin (e.g. `https://staging.orbaagent.dev`):
 * the origin lives in exactly two packaged places — the manifest's
 * host-permission / externally-connectable match patterns and the
 * compiled service worker's API-base constant — and only those two
 * are retargeted. Any other packaged file still carrying the default
 * origin (or any other endpoint) is NOT rewritten; the URL gate,
 * keyed to the requested origin, refuses the build. A variant zip is
 * named `orba-extension-<label>-<version>.zip` (label = the origin
 * hostname's first label) and its manifest display name gains a
 * ` (<Label>)` suffix, so a variant package can never be confused
 * with the production one.
 *
 * Usage:
 *   node scripts/package.mjs [--out <dir>] [--origin <url>] [--json]
 *
 * `<out>` defaults to `build/package` inside this app directory. The
 * script manages only `<out>/unpacked/`, the zip and `<out>/SHA256SUMS`;
 * sibling files in `<out>` (e.g. INSTALL.md) are left untouched.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const DEFAULT_ORIGIN = "https://orbaagent.dev";
const FORBIDDEN_NAME = [/\.test\./, /\.map$/, /fixtures/, /__tests__/];
const FORBIDDEN_CONTENT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/,
  /ORBA_SESSION_SECRET\s*=\s*\S+/,
];

function fail(message) {
  process.stderr.write(`package: error: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  let out = join(appDir, "build", "package");
  let origin = DEFAULT_ORIGIN;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") {
      i += 1;
      if (!argv[i]) fail("--out requires a directory argument");
      out = resolve(argv[i]);
    } else if (argv[i] === "--origin") {
      i += 1;
      if (!argv[i]) fail("--origin requires an origin argument");
      origin = argv[i];
    } else if (argv[i] === "--json") {
      json = true;
    } else {
      fail(`unknown argument: ${argv[i]}`);
    }
  }
  // An origin is a bare https origin: no path, no trailing slash, no
  // credentials. Anything else is a configuration error, not a build.
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(origin)) {
    fail(`--origin must be a bare https origin, got: ${origin}`);
  }
  return { out, origin, json };
}

/**
 * Variant identity for a non-default origin, or null for the default
 * (production) build. The label comes from the origin hostname's
 * first label (`staging.orbaagent.dev` -> label `staging`, display
 * `Staging`) and drives both the zip name and the manifest's display
 * name suffix.
 */
function variantFor(origin) {
  if (origin === DEFAULT_ORIGIN) return null;
  const hostname = origin.slice("https://".length).split(":")[0];
  const label = hostname
    .split(".")[0]
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "");
  if (!label) fail(`cannot derive a variant name from origin ${origin}`);
  return { label, displayLabel: label.charAt(0).toUpperCase() + label.slice(1) };
}

/**
 * Retarget the manifest for a variant build: the default origin's
 * match patterns in `host_permissions` and
 * `externally_connectable.matches` become the variant origin's, and
 * the display name gains the variant suffix. Fails if the source
 * manifest carries no default-origin pattern — a variant whose host
 * permissions did not move must never ship.
 */
function retargetManifest(manifestText, origin, displayLabel) {
  const parsed = JSON.parse(manifestText);
  let rewritten = 0;
  const mapMatch = (entry) => {
    if (entry === `${DEFAULT_ORIGIN}/*`) {
      rewritten += 1;
      return `${origin}/*`;
    }
    return entry;
  };
  if (Array.isArray(parsed.host_permissions)) {
    parsed.host_permissions = parsed.host_permissions.map(mapMatch);
  }
  if (
    parsed.externally_connectable &&
    Array.isArray(parsed.externally_connectable.matches)
  ) {
    parsed.externally_connectable.matches =
      parsed.externally_connectable.matches.map(mapMatch);
  }
  if (rewritten === 0) {
    fail(
      `manifest.json carries no ${DEFAULT_ORIGIN}/* match pattern to retarget to ${origin}`,
    );
  }
  parsed.name = `${parsed.name} (${displayLabel})`;
  return { text: `${JSON.stringify(parsed, null, 2)}\n`, name: parsed.name };
}

/**
 * Retarget the compiled service worker for a variant build: its
 * API-base constant is the one place the origin is compiled into
 * code. Fails if the literal is absent — a variant whose API base
 * did not move must never ship.
 */
function retargetServiceWorker(text, origin, name) {
  const parts = text.split(DEFAULT_ORIGIN);
  if (parts.length < 2) {
    fail(
      `expected the compiled API origin ${DEFAULT_ORIGIN} in ${name}; refusing to ship a variant whose API base did not move`,
    );
  }
  return parts.join(origin);
}

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function toArchiveName(absPath) {
  return relative(appDir, absPath).split(sep).join("/");
}

/** CRC-32 (IEEE) as required by the zip format. */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Fixed zip timestamp: 1980-01-01 00:00:00 (the earliest DOS date). */
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // year 1980, month 1, day 1

function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const compressed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // flags: UTF-8 names only
    local.writeUInt16LE(8, 8); // method: deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra field length
    chunks.push(local, nameBuf, compressed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); // central directory header
    entry.writeUInt16LE(20, 4); // version made by
    entry.writeUInt16LE(20, 6); // version needed
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(DOS_TIME, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs: regular file 0644
    entry.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([entry, nameBuf]));

    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // no archive comment
  return Buffer.concat([...chunks, centralBuf, end]);
}

function main() {
  const { out, origin, json } = parseArgs(process.argv.slice(2));
  const variant = variantFor(origin);

  const manifestPath = join(appDir, "manifest.json");
  const manifestText = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(manifestText);
  const version = manifest.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    fail(`manifest.json version is missing or malformed: ${String(version)}`);
  }

  // Clean build from source: a stale dist/ must never leak into the
  // package (it previously carried a fixtures file with no source).
  rmSync(join(appDir, "dist"), { recursive: true, force: true });
  const compile = spawnSync("npm", ["run", "compile"], {
    cwd: appDir,
    stdio: json ? "pipe" : "inherit",
  });
  if (compile.status !== 0) fail("`npm run compile` failed");

  const distDir = join(appDir, "dist");
  if (!existsSync(distDir)) fail("compile produced no dist/ directory");

  // Assemble the packaged entries as final bytes. The default build
  // copies every file verbatim; a variant build retargets exactly
  // the two legitimate origin carriers (the manifest and the
  // compiled service worker) and nothing else.
  let packageName = manifest.name;
  const packaged = [];
  if (variant) {
    const retargeted = retargetManifest(
      manifestText,
      origin,
      variant.displayLabel,
    );
    packageName = retargeted.name;
    packaged.push({
      name: "manifest.json",
      data: Buffer.from(retargeted.text, "utf8"),
    });
  } else {
    packaged.push({ name: "manifest.json", data: readFileSync(manifestPath) });
  }
  for (const abs of walk(distDir)) {
    const name = toArchiveName(abs);
    let data = readFileSync(abs);
    if (variant && name === "dist/background/service-worker.js") {
      data = Buffer.from(
        retargetServiceWorker(data.toString("utf8"), origin, name),
        "utf8",
      );
    }
    packaged.push({ name, data });
  }

  // Hygiene gates, keyed to the origin this build targets: the
  // default build admits only the production origin, a variant build
  // admits only its own — so a variant build that still carries the
  // production origin anywhere outside the two retargeted carriers
  // fails here instead of shipping cross-contaminated.
  for (const { name, data } of packaged) {
    if (FORBIDDEN_NAME.some((pattern) => pattern.test(name))) {
      fail(`forbidden file in package: ${name}`);
    }
    const isManifest = name === "manifest.json";
    const isPanelHtml = name === "dist/sidepanel/index.html";
    if (!isManifest && !isPanelHtml && !name.endsWith(".js")) {
      fail(`unexpected file type in package: ${name}`);
    }
    const text = data.toString("utf8");
    for (const pattern of FORBIDDEN_CONTENT) {
      if (pattern.test(text)) fail(`credential-shaped content in ${name}`);
    }
    for (const match of text.matchAll(/https?:\/\/[^\s"'`<>\)\]]+/g)) {
      // MV3 host-permission patterns (https://*/*) contain wildcards and
      // are permission shapes, not endpoints; skip them. Concrete URL
      // literals are what this gate governs.
      if (match[0].includes("*")) continue;
      // Manifest match patterns carry a trailing /* path; normalize it away.
      const url = match[0].replace(/\/\*$/, "").replace(/\/$/, "");
      if (url !== origin) {
        fail(`endpoint other than ${origin} in ${name}: ${match[0]}`);
      }
    }
  }

  packaged.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const files = packaged.map((entry) => entry.name);

  // Assemble the unpacked directory (only our own outputs are managed).
  const unpackedDir = join(out, "unpacked");
  rmSync(unpackedDir, { recursive: true, force: true });
  mkdirSync(unpackedDir, { recursive: true });
  for (const { name, data } of packaged) {
    const dest = join(unpackedDir, ...name.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data);
  }

  // Deterministic zip from the same sorted entry list.
  const zip = buildZip(packaged);
  const zipName = variant
    ? `orba-extension-${variant.label}-${version}.zip`
    : `orba-extension-${version}.zip`;
  const zipPath = join(out, zipName);
  writeFileSync(zipPath, zip);
  const sha256 = createHash("sha256").update(zip).digest("hex");
  writeFileSync(join(out, "SHA256SUMS"), `${sha256}  ${zipName}\n`);

  const summary = {
    name: packageName,
    version,
    origin,
    zip: zipPath,
    zipName,
    sha256,
    unpacked: unpackedDir,
    files,
  };
  if (json) {
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } else {
    process.stdout.write(
      [
        `packaged ${packageName} ${version} (origin ${origin})`,
        `zip:      ${zipPath}`,
        `sha256:   ${sha256}`,
        `unpacked: ${unpackedDir}`,
        `files (${files.length}):`,
        ...files.map((file) => `  ${file}`),
        "",
      ].join("\n"),
    );
  }
  if (!statSync(zipPath).isFile()) fail("zip was not written");
}

main();

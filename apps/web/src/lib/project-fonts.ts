import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ITool } from "@orbaagent/agent-runtime";

export const projectFonts = {
  geist: ["Geist", 100, 900],
  inter: ["Inter", 100, 900],
  manrope: ["Manrope", 200, 800],
  "plus-jakarta-sans": ["Plus Jakarta Sans", 200, 800],
  "dm-sans": ["DM Sans", 100, 900],
  "space-grotesk": ["Space Grotesk", 300, 700],
  "playfair-display": ["Playfair Display", 400, 900],
  fraunces: ["Fraunces", 100, 900],
  "cormorant-garamond": ["Cormorant Garamond", 300, 700],
} as const;

export const projectFontStagingPath = /^\.orba-font-transfer-[a-f0-9-]{36}\//;

const stageScript = String.raw`
const fs = require("node:fs");
const [stage, name, offset, ...chunks] = process.argv.slice(1);
if (name === "latin.woff2" && offset === "0") fs.mkdirSync(stage, { mode: 0o700 });
if (!fs.lstatSync(stage).isDirectory()) throw Error("Invalid font staging directory");
const flags = fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW |
  (offset === "0" ? fs.constants.O_CREAT | fs.constants.O_EXCL : fs.constants.O_APPEND);
const fd = fs.openSync(stage + "/" + name, flags, 0o600);
try {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== Number(offset)) throw Error("Invalid font transfer offset");
  fs.writeFileSync(fd, Buffer.from(chunks.join(""), "base64"));
} finally { fs.closeSync(fd); }
`;

const commitScript = String.raw`
const fs = require("node:fs");
const {createHash} = require("node:crypto");
const [stage, destination, manifest] = process.argv.slice(1);
function verify(directory) {
  if (!fs.lstatSync(directory).isDirectory()) throw Error("Invalid font directory");
  for (const [name, [size, hash]] of Object.entries(JSON.parse(manifest))) {
    const fd = fs.openSync(directory + "/" + name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const file = fs.fstatSync(fd);
      if (!file.isFile() || file.size !== size || createHash("sha256").update(fs.readFileSync(fd)).digest("hex") !== hash)
        throw Error("Font transfer integrity mismatch");
    } finally { fs.closeSync(fd); }
  }
}
verify(stage);
try { fs.lstatSync(destination); }
catch (error) {
  if (error.code !== "ENOENT") throw error;
  fs.renameSync(stage, destination);
  process.exit(0);
}
verify(destination);
fs.rmSync(stage, { recursive:true });
`;

export async function importProjectFont(
  id: keyof typeof projectFonts,
  command: Pick<ITool, "execute">,
  context: Parameters<ITool["execute"]>[1],
  toolCallId: string,
) {
  const [family, min, max] = projectFonts[id];
  const library = join(process.cwd(), "public", "project-fonts", id);
  const font = await readFile(join(library, "latin.woff2"));
  const license = await readFile(join(library, "LICENSE"));
  if (font.length > 128 * 1024 || font.toString("ascii", 0, 4) !== "wOF2" || license.length > 16 * 1024)
    throw Error("Invalid bundled font");
  const stylesheet = Buffer.from(
    `@font-face { font-family: "${family}"; src: url("./latin.woff2") format("woff2"); font-style: normal; font-weight: ${min} ${max}; font-display: swap; }\n`,
  );
  const files = {"latin.woff2": font, "OFL.txt": license, "font.css": stylesheet};
  const manifest = Object.fromEntries(Object.entries(files).map(([name, bytes]) =>
    [name, [bytes.length, createHash("sha256").update(bytes).digest("hex")]],
  ));
  const version = createHash("sha256").update(JSON.stringify(manifest)).digest("hex").slice(0, 16);
  const destination = `orba-font-${id}-${version}`;
  const stage = ".orba-font-transfer-" + randomUUID();
  const execute = async (script: string, ...args: string[]) => {
    const result = await command.execute({ _toolCallId:toolCallId, argv:["/usr/bin/orba-node", "-e", script, ...args] }, context);
    if (!result.success) throw Error("The isolated workspace could not verify the font transfer");
  };

  for (const [name, bytes] of Object.entries(files)) {
    for (let offset = 0; offset < bytes.length; offset += 18_000) {
      const chunk = bytes.subarray(offset, offset + 18_000).toString("base64");
      await execute(stageScript, stage, name, String(offset), ...(chunk.match(/.{1,3500}/g) ?? []));
    }
  }
  await execute(commitScript, stage, destination, JSON.stringify(manifest));
  return { family, stylesheet:destination + "/font.css", font:destination + "/latin.woff2",
    license:destination + "/OFL.txt", weights:[min,max], subset:"latin" };
}

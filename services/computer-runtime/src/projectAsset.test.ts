import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { receiveProjectAsset } from "./projectAsset.js";

const transfer = "123e4567-e89b-12d3-a456-426614174000";

function webpBytes() {
  const payload = Buffer.from("orba-project-asset-fixture");
  const bytes = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), payload]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  return bytes;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "orba-asset-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace, { mode: 0o700 });
  const checkpoint = join(root, "checkpoint");
  await writeFile(checkpoint, "dispatch-1", { mode: 0o600 });
  const bytes = webpBytes();
  const digest = createHash("sha256").update(bytes).digest("hex");
  const data = {
    base64: bytes.toString("base64"), digest, total: bytes.length, transfer, dispatchId: "dispatch-1",
  };
  return { root, workspace, checkpoint, bytes, digest, data };
}

it("installs generated images under assets/ and returns the canonical project-relative path", async () => {
  const { root, workspace, checkpoint, bytes, digest, data } = await fixture();
  try {
    const receipt = await receiveProjectAsset(workspace, checkpoint, data, new AbortController().signal);
    expect(receipt).toEqual({ offset: bytes.length, complete: true, path: `assets/orba-image-${digest}.webp`, sha256: digest });
    await expect(readFile(join(workspace, "assets", `orba-image-${digest}.webp`))).resolves.toEqual(bytes);
    // The previous validation is invalidated before the asset is installed.
    await expect(access(checkpoint)).rejects.toThrow();
    // No image is left at the workspace root.
    await expect(access(join(workspace, `orba-image-${digest}.webp`))).rejects.toThrow();
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

it("rejects an asset whose dispatch no longer matches the validation checkpoint", async () => {
  const { root, workspace, checkpoint, data } = await fixture();
  try {
    await expect(receiveProjectAsset(workspace, checkpoint, { ...data, dispatchId: "dispatch-2" },
      new AbortController().signal)).rejects.toThrow("Project image scope is no longer current");
    await expect(access(join(workspace, "assets"))).rejects.toThrow();
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

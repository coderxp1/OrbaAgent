import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { receiveProjectAsset, receiveProjectVideoAsset } from "./projectAsset.js";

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
    // The previous validation is invalidated, and the checkpoint rotates
    // to this transfer: the install is the latest verified state.
    await expect(readFile(checkpoint, "utf8")).resolves.toBe(transfer);
    // No image is left at the workspace root.
    await expect(access(join(workspace, `orba-image-${digest}.webp`))).rejects.toThrow();
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});


it("chains a second image install from the rotated checkpoint, and rejects the stale dispatch", async () => {
  const { root, workspace, checkpoint, bytes, digest, data } = await fixture();
  try {
    await receiveProjectAsset(workspace, checkpoint, data, new AbortController().signal);
    // The original dispatch id is spent after the first install.
    await expect(receiveProjectAsset(workspace, checkpoint, data,
      new AbortController().signal)).rejects.toThrow("Project image scope is no longer current");
    // The rotated checkpoint (the first transfer id) authorizes the next.
    const second = { ...data, transfer: "123e4567-e89b-12d3-a456-426614174001", dispatchId: transfer };
    const receipt = await receiveProjectAsset(workspace, checkpoint, second, new AbortController().signal);
    expect(receipt.complete).toBe(true);
    await expect(readFile(checkpoint, "utf8")).resolves.toBe(second.transfer);
    await expect(readFile(join(workspace, "assets", `orba-image-${digest}.webp`))).resolves.toEqual(bytes);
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

function mp4Bytes() {
  const payload = Buffer.from("orba-project-video-fixture".repeat(64));
  return Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(16), payload]);
}

it("installs generated video in chunks under assets/ with the canonical path", async () => {
  const { root, workspace, checkpoint } = await fixture();
  try {
    const bytes = mp4Bytes();
    const digest = createHash("sha256").update(bytes).digest("hex");
    const base = {digest, total: bytes.length, transfer, dispatchId: "dispatch-1", kind: "video"};
    const half = Math.floor(bytes.length / 2);
    const first = await receiveProjectVideoAsset(workspace, checkpoint,
      {...base, phase: "chunk", offset: 0, base64: bytes.subarray(0, half).toString("base64")}, new AbortController().signal);
    expect(first).toEqual({offset: half, complete: false});
    // A stale offset is answered with the resumable offset, not an error.
    const stale = await receiveProjectVideoAsset(workspace, checkpoint,
      {...base, phase: "chunk", offset: 0, base64: bytes.subarray(0, half).toString("base64")}, new AbortController().signal);
    expect(stale).toEqual({offset: half, complete: false});
    const second = await receiveProjectVideoAsset(workspace, checkpoint,
      {...base, phase: "chunk", offset: half, base64: bytes.subarray(half).toString("base64")}, new AbortController().signal);
    expect(second.offset).toBe(bytes.length);
    const receipt = await receiveProjectVideoAsset(workspace, checkpoint,
      {...base, phase: "finish"}, new AbortController().signal);
    expect(receipt).toEqual({offset: bytes.length, complete: true, path: `assets/orba-video-${digest}.mp4`, sha256: digest});
    await expect(readFile(join(workspace, "assets", `orba-video-${digest}.mp4`))).resolves.toEqual(bytes);
    // The checkpoint rotates to the finished transfer, like the image path.
    await expect(readFile(checkpoint, "utf8")).resolves.toBe(transfer);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

it("rejects a video whose bytes are not an MP4", async () => {
  const { root, workspace, checkpoint, bytes, digest } = await fixture();
  try {
    const base = {digest, total: bytes.length, transfer, dispatchId: "dispatch-1", kind: "video"};
    await receiveProjectVideoAsset(workspace, checkpoint,
      {...base, phase: "chunk", offset: 0, base64: bytes.toString("base64")}, new AbortController().signal);
    await expect(receiveProjectVideoAsset(workspace, checkpoint,
      {...base, phase: "finish"}, new AbortController().signal)).rejects.toThrow();
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

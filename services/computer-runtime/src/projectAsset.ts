import {createHash} from "node:crypto";
import {lstat, mkdir, open, readFile, realpath, rename, rm, writeFile} from "node:fs/promises";
import {join, dirname} from "node:path";

async function syncDirectory(path: string) {
  const directory = await open(path,"r");
  try { await directory.sync(); } finally { await directory.close(); }
}

export async function receiveProjectAsset(workspace: string, checkpoint: string, data: Record<string, unknown>, signal: AbortSignal) {
  const {base64,digest,total,transfer,dispatchId} = data;
  if (typeof base64 !== "string" || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) ||
      typeof transfer !== "string" || !/^[a-f0-9-]{36}$/.test(transfer) || typeof dispatchId !== "string")
    throw new Error("Invalid project image descriptor");
  const bytes = Buffer.from(base64,"base64");
  if (bytes.length !== total || bytes.length < 16 || bytes.length > 1024*1024 || bytes.toString("base64") !== base64 ||
      bytes.toString("ascii",0,4) !== "RIFF" || bytes.toString("ascii",8,12) !== "WEBP" ||
      createHash("sha256").update(bytes).digest("hex") !== digest)
    throw new Error("Project image integrity check failed");
  if (await readFile(checkpoint,"utf8") !== dispatchId || await realpath(workspace) !== workspace ||
      !(await lstat(workspace)).isDirectory()) throw new Error("Project image scope is no longer current");
  // Canonical asset contract: generated images live under the project-relative
  // assets/ directory, never at the workspace root, so a document-relative
  // reference resolves to them from any page depth in both the published
  // preview and the visual-review renderer. See docs/managed-project-assets.md.
  const filename = "assets/orba-image-" + digest + ".webp";
  const directory = join(workspace,"assets");
  await mkdir(directory,{recursive:true,mode:0o700});
  const temp = join(directory,".orba-image-" + transfer + ".tmp");
  signal.throwIfAborted();
  const file = await open(temp,"wx",0o600);
  try {
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    signal.throwIfAborted();
    // Invalidate the previous validation before installing the new asset,
    // then rotate the checkpoint to this transfer: the install becomes
    // the latest verified workspace state, so the NEXT asset install in
    // the same run chains from it (the web side learns the token from
    // its own transfer id). Before this rotation, the deleted
    // checkpoint made every second image install in a run fail with a
    // scope error the web side reported as a transfer failure
    // (staging, 2026-12-08: exactly one image installed per run).
    await rm(checkpoint);
    await syncDirectory(dirname(checkpoint));
    await rename(temp,join(workspace,filename));
    await syncDirectory(directory);
    await syncDirectory(workspace);
    await writeFile(checkpoint, transfer as string, {mode: 0o600, flush: true});
    await syncDirectory(dirname(checkpoint));
    return {offset:bytes.length,complete:true,path:filename,sha256:digest};
  } finally { await rm(temp,{force:true}); }
}

const VIDEO_CHUNK_MAX = 768 * 1024;
const VIDEO_MAX = 24 * 1024 * 1024;

/**
 * Chunked sibling of receiveProjectAsset for generated video. A hero
 * clip is megabytes, far beyond the single-shot image channel, so the
 * web side streams it in bounded chunks that append to a temp file
 * (the temp file's size is the resumable offset, mirroring the import
 * channel), and a finish call verifies the assembled bytes — length,
 * SHA-256 and the MP4 ftyp box — before the canonical
 * assets/orba-video-<digest>.mp4 rename. Only the finish step
 * invalidates the project's validation checkpoint: an abandoned
 * upload changes nothing.
 */
export async function receiveProjectVideoAsset(workspace: string, checkpoint: string, data: Record<string, unknown>, signal: AbortSignal) {
  const {phase, base64, digest, total, transfer, dispatchId, offset} = data;
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) ||
      typeof transfer !== "string" || !/^[a-f0-9-]{36}$/.test(transfer) || typeof dispatchId !== "string" ||
      typeof total !== "number" || !Number.isSafeInteger(total) || total < 16 || total > VIDEO_MAX)
    throw new Error("Invalid project video descriptor");
  if (await readFile(checkpoint,"utf8") !== dispatchId || await realpath(workspace) !== workspace ||
      !(await lstat(workspace)).isDirectory()) throw new Error("Project video scope is no longer current");
  const directory = join(workspace,"assets");
  await mkdir(directory,{recursive:true,mode:0o700});
  const temp = join(directory,".orba-video-" + transfer + ".tmp");
  if (phase === "cancel") {
    const {rm: remove} = await import("node:fs/promises");
    await remove(temp,{force:true});
    return {offset:0,cancelled:true};
  }
  if (phase === "chunk") {
    if (typeof base64 !== "string" || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
      throw new Error("Invalid project video chunk");
    const bytes = Buffer.from(base64,"base64");
    if (bytes.length < 1 || bytes.length > VIDEO_CHUNK_MAX || bytes.toString("base64") !== base64 ||
        offset + bytes.length > total) throw new Error("Project video chunk integrity check failed");
    const {stat} = await import("node:fs/promises");
    const current = await stat(temp).then(s=>s.size,()=>0);
    if (offset !== current) return {offset:current,complete:false};
    signal.throwIfAborted();
    const file = await open(temp,"a",0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    return {offset:current + bytes.length,complete:false};
  }
  if (phase === "finish") {
    const bytes = await readFile(temp);
    if (bytes.length !== total || createHash("sha256").update(bytes).digest("hex") !== digest ||
        bytes.toString("ascii",4,8) !== "ftyp")
      throw new Error("Project video integrity check failed");
    const filename = "assets/orba-video-" + digest + ".mp4";
    signal.throwIfAborted();
    await rm(checkpoint);
    await syncDirectory(dirname(checkpoint));
    await rename(temp,join(workspace,filename));
    await syncDirectory(directory);
    await syncDirectory(workspace);
    // Same checkpoint rotation as the image path: the finished install
    // is the latest verified state the next asset install chains from.
    await writeFile(checkpoint, transfer as string, {mode: 0o600, flush: true});
    await syncDirectory(dirname(checkpoint));
    return {offset:bytes.length,complete:true,path:filename,sha256:digest};
  }
  throw new Error("Invalid project video phase");
}

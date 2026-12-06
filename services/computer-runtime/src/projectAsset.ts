import {createHash} from "node:crypto";
import {lstat, mkdir, open, readFile, realpath, rename, rm} from "node:fs/promises";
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
    // Invalidate the previous validation before installing the new asset.
    await rm(checkpoint);
    await syncDirectory(dirname(checkpoint));
    await rename(temp,join(workspace,filename));
    await syncDirectory(directory);
    await syncDirectory(workspace);
    return {offset:bytes.length,complete:true,path:filename,sha256:digest};
  } finally { await rm(temp,{force:true}); }
}

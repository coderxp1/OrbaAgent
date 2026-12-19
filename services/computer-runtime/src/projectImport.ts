import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";
import {open, mkdir, rename, rm, stat, readFile, writeFile, statfs} from "node:fs/promises";
import {join, dirname} from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";

const execute = promisify(execFile);
const chunkSize = 1024 * 1024;

export async function receiveImport(root: string, workspace: string, body: Buffer, signal: AbortSignal) {
  const { action, transfer, offset, total, digest, base64 } = JSON.parse(body.toString());
  const limit = Number(process.env.ORBA_PROJECT_IMPORT_MAX_BYTES ?? 256 * 1024 * 1024);
  if (!Number.isSafeInteger(limit) || limit < 1 || !/^[a-f0-9-]{36}$/.test(transfer) ||
      !Number.isSafeInteger(total) || total < 1 || total > limit || !/^[0-9a-f]{64}$/.test(digest))
    throw new Error("Invalid import scope");
  const scope = createHash("sha256").update(workspace).digest("hex");
  const dir = join(root, "import-" + scope);
  const bytes = join(dir,"upload.zip"), staging = join(dir,"tree");
  await mkdir(dir,{recursive:true, mode:0o700});
  const identity = JSON.stringify({transfer,total,digest});
  const meta = join(dir,"manifest");
  try { await writeFile(meta,identity,{flag:"wx",flush:true,mode:0o600}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || await readFile(meta,"utf8") !== identity)
      throw new Error("A different import owns this workspace");
  }
  const receiptPath = join(dir,"receipt");
  const receipt = await readFile(receiptPath,"utf8").catch(e => {
    if (e.code !== "ENOENT") throw e;
  });
  const exists = async(path:string) => stat(path).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;});
  if (receipt) {
    // The durable receipt precedes atomic installation. Finish a crash-interrupted rename.
    if (await exists(staging)) await rename(staging,workspace);
    await execute("/usr/bin/sync",["-f","--",dirname(workspace)],{timeout:10000});
    await rm(bytes,{force:true});
    return {...JSON.parse(receipt),offset:total,complete:true};
  }
  if (await exists(workspace)) throw new Error("Project workspace already exists");
  if (action === "cancel") {
    await rm(dir,{recursive:true});
    return {offset:0,cancelled:true};
  }
  const current = await stat(bytes).then(s=>s.size,e=>{if(e.code==="ENOENT")return 0;throw e;});
  if (action === "status") return {offset:current};
  if (action === "chunk") {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > current ||
        typeof base64 !== "string" || base64.length > 4*Math.ceil(chunkSize/3)) throw new Error("Invalid chunk");
    const data = Buffer.from(base64,"base64");
    if (data.toString("base64") !== base64 || !data.length || data.length > chunkSize || offset + data.length > total)
      throw new Error("Invalid chunk length");
    if (current !== offset) return {offset:current};
    const free = await statfs(dir);
    if (free.bavail * free.bsize < data.length + 128*1024*1024) throw new Error("Insufficient guest storage");
    const handle = await open(bytes,"a",0o600);
    try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
    return {offset:offset+data.length};
  }
  if (action !== "finish" || current !== total) throw new Error("Incomplete transfer");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(bytes,{signal})) hash.update(chunk);
  if (hash.digest("hex") !== digest) throw new Error("Archive digest mismatch");
  await rm(staging,{recursive:true,force:true});
  await mkdir(staging,{mode:0o700});
  const {stdout} = await execute("/usr/bin/python3",["-I","/opt/orba-project-worker/infra/project-worker/import-archive.py",bytes,staging,String(limit)],
    {timeout:30000,signal,env:{},maxBuffer:16384});
  await execute("/usr/bin/sync",["-f","--",staging],{timeout:10000,signal});
  await writeFile(receiptPath+".tmp",stdout,{mode:0o600,flush:true});
  await rename(receiptPath+".tmp",receiptPath);
  await execute("/usr/bin/sync",["-f","--",dir],{timeout:10000});
  await rename(staging,workspace);
  await execute("/usr/bin/sync",["-f","--",dirname(workspace)],{timeout:10000});
  await rm(bytes,{force:true});
  return {...JSON.parse(stdout),offset:total,complete:true};
}

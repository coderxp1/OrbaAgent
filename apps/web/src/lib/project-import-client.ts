import {BlobReader,BlobWriter,ZipReader,ZipWriter} from "@zip.js/zip.js";
import {sha256} from "@noble/hashes/sha2.js";
import {bytesToHex} from "@noble/hashes/utils.js";
import {planProjectImport} from "./project-import-plan";

export interface LocalProjectFile {path:string;size:number;read:()=>Promise<Blob>}
export async function inspectZip(file:File,limit:number,signal:AbortSignal) {
  if(file.size>limit) throw Error("ZIP exceeds the project storage quota.");
  const zip=new ZipReader(new BlobReader(file),{filenameValidation:"strict",checkSignature:true});
  const files:LocalProjectFile[]=[];
  let total=0;
  try {
    for await(const entry of zip.getEntriesGenerator()) {
      signal.throwIfAborted();
      const path=entry.filename, mode=(entry.unixMode??0)&0o170000;
      if(entry.symlink||entry.encrypted||entry.diskNumberStart!==0||
        (mode!==0&&mode!==(entry.directory?0o040000:0o100000))||
        path.replace(/\/$/,"").split("/").some(p=>!p||p===".."||p==="."||/[\\:\x00-\x1f]/.test(p)))
        throw Error("ZIP contains an unsafe entry.");
      if(entry.directory) continue;
      total+=entry.uncompressedSize;
      if(total>limit||entry.uncompressedSize>Math.max(1024**2,entry.compressedSize*200)) throw Error("ZIP exceeds the extraction quota.");
      files.push({path,size:entry.uncompressedSize,read:async()=>{
        const chunks:BlobPart[]=[];let size=0;
        await entry.getData(new WritableStream<Uint8Array>({write(chunk){
          size+=chunk.length;
          if(size>entry.uncompressedSize) throw Error("Invalid ZIP size.");
          chunks.push(Uint8Array.from(chunk));
        }}),{signal,checkSignature:true});
        if(size!==entry.uncompressedSize) throw Error("Incomplete ZIP entry.");
        return new Blob(chunks);
      }});
    }
    return files;
  } finally {await zip.close();}
}
export async function prepareImport(files:LocalProjectFile[],limit:number,signal:AbortSignal) {
  const sources=new Map(files.map(f=>[f.path,f]));
  const plan=await planProjectImport(files.map(f=>({...f,readIgnoreRules:async()=>(await f.read()).text()})),signal);
  if(plan.totalBytes>limit) throw Error("Project exceeds the storage quota.");
  const writer=new ZipWriter(new BlobWriter(),{level:0,lastModDate:new Date(2000,0,1),extendedTimestamp:false,useWebWorkers:false});
  const excluded=plan.excluded, ends:number[]=[];
  let size=0;
  for(const entry of plan.included.sort((a,b)=>a.path<b.path?-1:1)) {
    signal.throwIfAborted();
    const blob=await sources.get(entry.path)!.read();
    let tail="",secret=false;
    const reader=blob.stream().getReader();
    try {
      for(;;) {
        const {done,value}=await reader.read();if(done)break;
        signal.throwIfAborted();
        const text=tail+new TextDecoder().decode(value);
        if(/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(text)){secret=true;break;}
        tail=text.slice(-100);
      }
    } finally {await reader.cancel();reader.releaseLock();}
    if(secret){excluded.push({path:entry.path,reason:"sensitive"});continue;}
    const added=await writer.add(entry.path,new BlobReader(blob),{signal});
    ends.push(added.offset);size+=blob.size;
  }
  if(!ends.length) throw Error("No eligible project files.");
  const archive=await writer.close();
  if(archive.size>limit) throw Error("Project archive exceeds storage quota.");
  ends.shift();ends.push(archive.size);
  const hash=sha256.create(), reader=archive.stream().getReader();
  try { for(;;){const {done,value}=await reader.read();if(done)break;signal.throwIfAborted();hash.update(value);} }
  finally {await reader.cancel();reader.releaseLock();}
  return {archive,digest:bytesToHex(hash.digest()),ends,excluded,size};
}

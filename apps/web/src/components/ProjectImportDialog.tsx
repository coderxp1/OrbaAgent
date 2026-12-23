"use client";
import {useEffect,useRef,useState} from "react";
import type {LocalProjectFile,prepareImport} from "@/lib/project-import-client";

type Prepared=Awaited<ReturnType<typeof prepareImport>>;
async function dropped(items:DataTransferItem[]) {
  const roots=items.map(i=>i.webkitGetAsEntry()).filter((e):e is FileSystemEntry=>!!e);
  const out:LocalProjectFile[]=[];
  async function visit(e:FileSystemEntry,path:string) {
    if(e.isFile){
      const f=await new Promise<File>((ok,no)=>(e as FileSystemFileEntry).file(ok,no));
      out.push({path:path||e.name,size:f.size,read:async()=>f});return;
    }
    const reader=(e as FileSystemDirectoryEntry).createReader();
    for(;;) {
      const entries=await new Promise<FileSystemEntry[]>((ok,no)=>reader.readEntries(ok,no));
      if(!entries.length)break;
      for(const child of entries) await visit(child,path?path+"/"+child.name:child.name);
    }
  }
  for(const root of roots) await visit(root,roots.length===1&&root.isDirectory?"":root.name);
  return out;
}

export function ProjectImportDialog({conversation,close}:{conversation:string;close:()=>void}) {
  const [prepared,setPrepared]=useState<Prepared>(),[message,setMessage]=useState("Choose a project folder or ZIP."),
    [offset,setOffset]=useState(0),[busy,setBusy]=useState(false),[complete,done]=useState(false),
    [limit,setLimit]=useState(0);
  const controller=useRef<AbortController|null>(null), transfer=useRef("");
  const endpoint="/api/worker-projects/import?conversation="+encodeURIComponent(conversation);
  useEffect(()=>{
    const c=new AbortController();
    fetch(endpoint,{signal:c.signal,cache:"no-store"}).then(async r=>{
      if(!r.ok) throw Error();setLimit((await r.json()).maxBytes);
    }).catch(()=>{if(!c.signal.aborted)setMessage("Project imports are unavailable for this account.");});
    return ()=>{c.abort();controller.current?.abort();};
  },[endpoint]);
  async function inspect(load:()=>Promise<LocalProjectFile[]>|File) {
    const c=new AbortController();controller.current=c;setBusy(true);setMessage("Checking project paths, exclusions and ZIP integrity…");
    try {
      const {prepareImport,inspectZip}=await import("@/lib/project-import-client");
      const source=await load();
      const files=source instanceof File?await inspectZip(source,limit,c.signal):source;
      setPrepared(await prepareImport(files,limit,c.signal));setMessage("Review the project before transfer.");
    } catch(e){setMessage(c.signal.aborted?"Inspection cancelled.":e instanceof Error?e.message:"Cannot read project.");}
    finally{setBusy(false);}
  }
  async function upload() {
    if(!prepared)return;
    const c=new AbortController();controller.current=c;setBusy(true);setMessage("Transferring project…");
    async function send(action:string,body?:BodyInit,pos=0){
      const r=await fetch(endpoint+"&action="+action+"&offset="+pos+"&transfer="+encodeURIComponent(transfer.current),
        {method:"POST",body,signal:c.signal});
      if(!r.ok)throw Error((await r.json().catch(()=>({}))).error??"Transfer unavailable.");
      return r.json();
    }
    try {
      const start=await send("start",JSON.stringify({total:prepared.archive.size,digest:prepared.digest}));
      transfer.current=start.id;
      let pos=Number(start.offset);setOffset(pos);
      while(pos<prepared.archive.size) {
        const result=await send("chunk",prepared.archive.slice(pos,pos+1024**2),pos);
        if(!Number.isSafeInteger(result.offset)||result.offset<=pos||result.offset>prepared.archive.size)throw Error("Invalid transfer acknowledgement.");
        pos=result.offset;setOffset(pos);
      }
      setMessage("Verifying files and installing the workspace…");
      const receipt=await send("finish");
      if(!receipt.complete||receipt.files!==prepared.ends.length)throw Error("Workspace verification failed.");
      done(true);setMessage("Project imported. Continue in this conversation to edit or build it.");
    } catch(e){setMessage(c.signal.aborted?"Transfer paused. Resume from the saved position.":e instanceof Error?e.message:"Transfer interrupted.");}
    finally{setBusy(false);}
  }
  async function cancel() {
    if(!transfer.current){close();return;}
    setBusy(true);
    try {
      const r=await fetch(endpoint+"&action=cancel&transfer="+encodeURIComponent(transfer.current),{method:"POST"});
      if(!r.ok)throw Error();close();
    }catch{setMessage("Cancellation was not confirmed. Retry when the worker is available.");}
    finally{setBusy(false);}
  }
  return <section role="dialog" aria-modal="true" aria-label="Import project" onDragOver={e=>e.preventDefault()} onDrop={e=>{
    e.preventDefault();if(!busy&&!prepared&&limit){const items=Array.from(e.dataTransfer.items);
      const single=e.dataTransfer.files[0];void inspect(()=>single&&items.length===1&&single.name.toLowerCase().endsWith(".zip")?single:dropped(items));}
  }} className="fixed inset-x-3 top-1/4 z-50 mx-auto max-w-lg space-y-4 rounded-xl border border-zinc-700 bg-zinc-900 p-5 text-zinc-100 shadow-xl">
    <h2 className="text-lg font-semibold">Import project</h2><p role="status">{message}</p>
    {!prepared&&!busy&&limit>0&&<div className="flex gap-4"><label>Choose folder<input className="block w-36" type="file" multiple {...{webkitdirectory:""}} onChange={e=>{
      const files=Array.from(e.target.files??[]);void inspect(async()=>files.map(f=>({path:f.webkitRelativePath.split("/").slice(1).join("/"),size:f.size,read:async()=>f})));
    }}/></label><label>Choose ZIP<input className="block w-36" type="file" accept=".zip" onChange={e=>{const f=e.target.files?.[0];if(f)void inspect(()=>f);}}/></label></div>}
    {prepared&&<><p>{prepared.ends.filter(end=>end<=offset).length} of {prepared.ends.length} files transferred · {(prepared.size/1024**2).toFixed(2)} MiB · {Math.floor(100*offset/prepared.archive.size)}%</p>
      <progress className="w-full" value={offset} max={prepared.archive.size}/>
      {!!prepared.excluded.length&&<details><summary>{prepared.excluded.length} excluded files</summary><ul className="max-h-36 overflow-auto">{prepared.excluded.map(f=><li key={f.path}>{f.path} · {f.reason}</li>)}</ul></details>}</>}
    <div className="flex gap-4">
      {prepared&&!busy&&!complete&&<button onClick={upload}>{transfer.current?"Resume import":"Import project"}</button>}
      {busy?<button onClick={()=>controller.current?.abort()}>Pause</button>:<button onClick={()=>complete?close():void cancel()}>{complete?"Done":"Cancel"}</button>}
    </div>
  </section>;
}

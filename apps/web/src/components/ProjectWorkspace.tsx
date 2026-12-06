"use client";
import {useEffect, useRef, useState} from "react";
import {unzipSync, strFromU8} from "fflate";

type Version = {id:string; sha256:string; created:number; preview:string|null; reviewStatus?: "pending"|"incomplete"|"reviewed"|null; current?:boolean};
type Delivery = {project:string; versions:Version[]; publishable:string|null; currentPreview?:string|null};

export function ProjectWorkspace({conversation, busy}:{conversation:string;busy:boolean}) {
  const panel = useRef<HTMLElement>(null);
  const [delivery,setDelivery] = useState<Delivery>();
  const [selected,select] = useState("");
  const [source,setSource] = useState<Record<string,Uint8Array>>();
  const [file,setFile] = useState("");
  const [tab,setTab] = useState<"Preview"|"Code">("Preview");
  const [width,setWidth] = useState("100%");
  const [hidden,hide] = useState(false);
  const [refresh,reload] = useState(0);
  const [error,setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const url = "/api/worker-projects/delivery?conversation="+encodeURIComponent(conversation);
    async function load() {
      const request = (method:string) => fetch(url,{method,signal:controller.signal,cache:"no-store"});
      const result = await request("GET");
      if (result.status === 404 || result.status === 401) {setDelivery(undefined); return;}
      if (!result.ok) throw Error();
      const last:Delivery = await result.json();
      setDelivery(last);
      if (last.publishable && !busy) {
        const published = await request("POST");
        if (!published.ok) throw Error();
        setDelivery(await published.json());
      }
      setError("");
    }
    const update=()=>load().catch(() => {if (!controller.signal.aborted) setError("The latest project version is unavailable.");});
    void update();
    const interval=busy?setInterval(update,2500):undefined;
    return () => {controller.abort();clearInterval(interval);};
  },[conversation,busy,refresh]);
  // Default to the promoted current preview (the latest technically
  // validated revision), not simply the newest published version: a newer
  // revision that failed review stays selectable in the version list but
  // is never the default preview.
  const version = delivery?.versions.find(v=>v.id===selected) ?? delivery?.versions.find(v=>v.current) ?? delivery?.versions[0];
  const download = version && delivery ? "/api/worker-projects/"+delivery.project+"/artifacts/"+version.id : "";
  useEffect(() => {
    setSource(undefined);
    if (!download || !version) return;
    const controller = new AbortController();
    const expected = version.sha256;
    async function open() {
      const res = await fetch(download,{signal:controller.signal,cache:"no-store"});
      if (!res.ok) throw Error();
      const zip = new Uint8Array(await res.arrayBuffer());
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256",zip));
      if (Array.from(digest,b=>b.toString(16).padStart(2,"0")).join("") !== expected) throw Error();
      const files = unzipSync(zip);
      if (!controller.signal.aborted) {
        setSource(files);
        setFile(Object.keys(files).find(p=>/(^|\/)index\.html$/i.test(p)) ?? Object.keys(files)[0] ?? "");
      }
    }
    open().catch(()=>{if (!controller.signal.aborted) setError("The project archive could not be verified.");});
    return () => controller.abort();
  },[download,version?.sha256]);
  if (!delivery || (!version && !error)) return null;
  if (hidden) return <button onClick={()=>hide(false)}>Open project</button>;
  const entry = Object.keys(source ?? {}).find(p=>/(^|\/)index\.html$/i.test(p));
  return <aside ref={panel} aria-label="Project workspace" className="fixed inset-0 z-30 flex flex-col gap-3 border-l border-zinc-700 bg-zinc-950 p-3 text-sm text-zinc-100 md:static md:z-auto md:w-[45%] md:min-w-72 md:max-w-[75%] md:resize-x md:overflow-auto">
    <header className="flex items-center justify-between"><strong>Project workspace</strong>
      <button onClick={()=>hide(true)}>Collapse</button></header>
    <div className="flex flex-wrap items-center gap-3">
      {(["Preview","Code"] as const).map(t=><button key={t} aria-pressed={tab===t} className={tab===t?"text-white underline":"text-zinc-400"} onClick={()=>setTab(t)}>{t}</button>)}
      <select aria-label="Preview viewport" value={width} onChange={e=>setWidth(e.target.value)}>
        <option value="100%">Desktop</option><option value="768px">Tablet</option><option value="390px">Mobile</option>
      </select>
      <button onClick={()=>reload(v=>v+1)}>Refresh</button>
      <button onClick={()=>{const action=document.fullscreenElement?document.exitFullscreen():panel.current?.requestFullscreen();action?.catch(()=>setError("Fullscreen is unavailable."));}}>Fullscreen</button>
      {download && <a href={download} download>Download project</a>}
    </div>
    {version && <select aria-label="Project version" value={selected} onChange={e=>select(e.target.value)}>
      <option value="">{delivery.currentPreview ? "Current preview" : "Latest version"}</option>
      {delivery.versions.map(v=><option key={v.id} value={v.id}>{new Date(v.created).toLocaleString()} · {v.sha256.slice(0,8)}{v.current ? " · current preview" : ""}</option>)}
    </select>}
    {version?.reviewStatus && <p role="status" className="text-xs text-zinc-400">
      {version.reviewStatus==="reviewed"?"Automated visual review passed":
        version.reviewStatus==="pending" && busy?"Visual review in progress":"Visual review incomplete"}
    </p>}
    {error && <p role="status">{error}</p>}
    {tab==="Code" && source && <><select aria-label="Project file" value={file} onChange={e=>setFile(e.target.value)}>{Object.keys(source).map(p=><option key={p}>{p}</option>)}</select>
      <pre className="overflow-auto whitespace-pre">{source[file] && strFromU8(source[file].subarray(0,256*1024))}</pre></>}
    {tab==="Preview" && entry && (version?.preview
      ? <iframe key={version.id+refresh} title="Interactive project preview" sandbox="allow-scripts" referrerPolicy="no-referrer" className="mx-auto min-h-64 max-w-full flex-1 bg-white" style={{width}} src={version.preview+entry.split("/").map(encodeURIComponent).join("/")}/>
      : <p>The isolated preview origin is unavailable.</p>)}
    {tab==="Preview" && source && !entry && <p>This version has no static HTML entry point.</p>}
  </aside>;
}

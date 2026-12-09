"use client";
import {useEffect, useRef, useState} from "react";
import {unzipSync, strFromU8} from "fflate";
import {selectSiteEntry} from "@/lib/project-reference-validation";

type Version = {id:string; sha256:string; created:number; preview:string|null; reviewStatus?: "pending"|"incomplete"|"reviewed"|null; reviewSource?: "technical"|"visual"; current?:boolean};
type Delivery = {project:string; versions:Version[]; publishable:string|null; currentPreview?:string|null};


const previewMime: Record<string,string> = {".html":"text/html",".css":"text/css",".js":"text/javascript",".mjs":"text/javascript",
  ".png":"image/png",".jpg":"image/jpeg",".jpeg":"image/jpeg",".svg":"image/svg+xml",".webp":"image/webp",
  ".gif":"image/gif",".woff2":"font/woff2",".woff":"font/woff",".ico":"image/x-icon",".json":"application/json"};

function previewExt(path:string){ const dot = path.lastIndexOf("."); return dot === -1 ? "" : path.slice(dot).toLowerCase(); }

/** Resolve a reference found in `fromFile` against the archive's paths. */
function resolveRef(fromFile:string, ref:string){
  const clean = ref.split("#")[0]!.split("?")[0]!;
  const base = clean.startsWith("/") ? [] : fromFile.split("/").slice(0,-1);
  for (const part of clean.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { base.pop(); continue; }
    base.push(part);
  }
  return base.join("/");
}

function isExternalRef(ref:string){
  return /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(ref) || ref.startsWith("data:") || ref.startsWith("#") || ref.startsWith("mailto:");
}

/**
 * Fallback preview built entirely in the browser from the verified
 * project archive (already downloaded and hash-checked above).
 * Subresources are INLINED into the entry document — stylesheets as
 * <style> blocks, scripts as inline <script>, images/fonts and other
 * assets as data URIs — because the preview iframe is sandboxed
 * without allow-same-origin, which gives it an opaque origin, and an
 * opaque-origin document cannot load blob: URLs minted by the parent
 * (staging, 2026-12-08: a published Bean & Leaf build rendered with
 * no stylesheet and a broken hero image for exactly this reason).
 * Only page-to-page links keep blob URLs, since navigating the
 * iframe itself to a parent-minted blob URL is allowed. The isolated
 * preview origin remains the primary path whenever the deployment
 * configures one. Known limitation: relative module imports inside
 * previewed JavaScript files are not rewritten.
 */
function buildBlobPreview(files:Record<string,Uint8Array>, entry:string){
  const urls = new Map<string,string>();
  const decoder = new TextDecoder();
  const toBase64 = (data:Uint8Array) => {
    let binary = "";
    for (let i = 0; i < data.length; i += 0x8000)
      binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
    return btoa(binary);
  };
  const dataUri = (path:string) =>
    `data:${previewMime[previewExt(path)] ?? "application/octet-stream"};base64,${toBase64(files[path]!)}`;
  const cssText = (path:string, depth:number):string => {
    let text = decoder.decode(files[path]!);
    if (depth < 4) text = text.replace(/@import\s+(?:url\(\s*)?(['"])([^'"]+)\1\s*\)?\s*;/g,(whole,quote,ref) => {
      const target = typeof ref === "string" ? ref.trim() : "";
      if (!target || isExternalRef(target)) return whole;
      const resolved = resolveRef(path,target);
      return files[resolved] && previewExt(resolved) === ".css" ? cssText(resolved, depth + 1) : whole;
    });
    return text.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g,(whole,quote,ref) => {
      const target = typeof ref === "string" ? ref.trim() : "";
      if (!target || isExternalRef(target)) return whole;
      const resolved = resolveRef(path,target);
      if (!files[resolved]) return whole;
      return previewExt(resolved) === ".css"
        ? `url(data:text/css;base64,${toBase64(new TextEncoder().encode(cssText(resolved, depth + 1)))})`
        : `url(${dataUri(resolved)})`;
    });
  };
  const pageUrl = (path:string, text:string) => {
    const url = URL.createObjectURL(new Blob([text],{type:"text/html"}));
    urls.set(path,url);
    return url;
  };
  let entryUrl: string | undefined;
  for (const [path,data] of Object.entries(files)) {
    if (previewExt(path) !== ".html") continue;
    let text = decoder.decode(data);
    text = text.replace(/<link\b[^>]*>/gi,(tag) => {
      const href = /\bhref\s*=\s*(['"])([^'"]+)\1/i.exec(tag)?.[2]?.trim() ?? "";
      if (!href || isExternalRef(href)) return tag;
      const resolved = resolveRef(path,href);
      if (!files[resolved]) return tag;
      if (previewExt(resolved) === ".css" && /\brel\s*=\s*(['"])[^'"]*stylesheet/i.test(tag))
        return `<style>${cssText(resolved,0)}</style>`;
      return tag.replace(/\bhref\s*=\s*(['"])([^'"]+)\1/i, (_m,quote) => `href=${quote}${dataUri(resolved)}${quote}`);
    });
    text = text.replace(/<script\b([^>]*)\bsrc\s*=\s*(['"])([^'"]+)\2([^>]*)>([\s\S]*?)<\/script>/gi,
      (whole,pre,quote,ref,post) => {
        const target = typeof ref === "string" ? ref.trim() : "";
        if (!target || isExternalRef(target)) return whole;
        const resolved = resolveRef(path,target);
        if (!files[resolved] || !/\.m?js$/i.test(resolved)) return whole;
        const type = /\btype\s*=\s*(['"])([^'"]+)\1/i.exec(pre + post)?.[2];
        return `<script${type ? ` type="${type}"` : ""}>${decoder.decode(files[resolved]!)}</script>`;
      });
    // srcset candidates, data-full (lightbox) and poster references
    // carry the same relative paths as src — rewrite them too, or a
    // browser that prefers srcset over src (all modern ones) loads
    // dead relative URLs from the opaque preview origin (the Bean &
    // Leaf hero rendered as an empty gradient for exactly this
    // reason, 2026-12-08).
    text = text.replace(/\bsrcset\s*=\s*(['"])([^'"]+)\1/gi, (_whole, quote: string, value: string) => {
      const rewritten = value.split(",").map((candidate) => {
        const parts = candidate.trim().split(/\s+/).filter(Boolean);
        const ref = parts[0] ?? "";
        if (!ref || isExternalRef(ref)) return candidate.trim();
        const resolved = resolveRef(path, ref);
        if (!files[resolved] || previewExt(resolved) === ".html") return candidate.trim();
        return [dataUri(resolved), ...parts.slice(1)].join(" ");
      }).join(", ");
      return `srcset=${quote}${rewritten}${quote}`;
    });
    text = text.replace(/\b(data-full|poster)\s*=\s*(['"])([^'"]+)\2/gi, (whole, attr: string, quote: string, ref: string) => {
      const target = typeof ref === "string" ? ref.trim() : "";
      if (!target || isExternalRef(target)) return whole;
      const resolved = resolveRef(path, target);
      if (!files[resolved] || previewExt(resolved) === ".html") return whole;
      return `${attr}=${quote}${dataUri(resolved)}${quote}`;
    });
    text = text.replace(/\b(src|href)\s*=\s*(['"])([^'"]+)\2/gi,(whole,attr,quote,ref) => {
      const target = typeof ref === "string" ? ref.trim() : "";
      if (!target || isExternalRef(target)) return whole;
      const resolved = resolveRef(path,target);
      if (!files[resolved]) return whole;
      if (previewExt(resolved) === ".html") {
        const existing = urls.get(resolved);
        return existing ? `${attr}=${quote}${existing}${quote}` : whole;
      }
      if (previewExt(resolved) === ".css") return whole; // stylesheet links handled above
      return `${attr}=${quote}${dataUri(resolved)}${quote}`;
    });
    const url = pageUrl(path,text);
    if (path === entry) entryUrl = url;
  }
  return {url: entryUrl, revoke: () => { for (const url of urls.values()) URL.revokeObjectURL(url); }};
}

export function ProjectWorkspace({conversation, busy}:{conversation:string;busy:boolean}) {
  const panel = useRef<HTMLElement>(null);
  const [delivery,setDelivery] = useState<Delivery>();
  const [selected,select] = useState("");
  const [source,setSource] = useState<Record<string,Uint8Array>>();
  const [file,setFile] = useState("");
  const [tab,setTab] = useState<"Preview"|"Code">("Preview");
  const [width,setWidth] = useState("100%");
  const [refresh,reload] = useState(0);
  // Panel visibility (paul, 2026-12-08): the workspace stays CLOSED by
  // default. Execution is not preview intent — Q&A, terminal commands,
  // GitHub work, research and builds in progress never open it. It
  // opens itself exactly once per promoted version: when a run that
  // happened in this session finishes and a technically reviewed
  // (promoted) preview version exists. The user can always open or
  // close it manually; a load error is shown only inside an open panel,
  // never as a panel by itself.
  const [userOpen,setUserOpen] = useState<boolean|null>(null);
  const wasBusy = useRef(false);
  const openedFor = useRef<string|null>(null);
  const closedFor = useRef<string|null>(null);
  useEffect(() => { if (busy) wasBusy.current = true; },[busy]);
  useEffect(() => {
    const current = delivery?.currentPreview ?? null;
    if (!busy && current && wasBusy.current && openedFor.current !== current && closedFor.current !== current) {
      openedFor.current = current;
      setUserOpen(true);
    }
  },[busy,delivery?.currentPreview]);
  const [error,setError] = useState("");
  const [blobPreview,setBlobPreview] = useState<string>();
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
        setFile(selectSiteEntry(Object.keys(files)) ?? Object.keys(files)[0] ?? "");
      }
    }
    open().catch(()=>{if (!controller.signal.aborted) setError("The project archive could not be verified.");});
    return () => controller.abort();
  },[download,version?.sha256]);
  const entryPath = selectSiteEntry(Object.keys(source ?? {}));
  useEffect(() => {
    setBlobPreview(undefined);
    if (!source || !entryPath || version?.preview) return;
    const built = buildBlobPreview(source, entryPath);
    if (!built.url) return;
    setBlobPreview(built.url);
    return () => built.revoke();
  },[source,entryPath,version?.preview,refresh]);
  if (!delivery) return null;
  // Nothing renderable yet (a bare workspace with no published version,
  // e.g. after a single terminal command): render nothing at all — the
  // manual affordance appears once there is a version to open.
  if (userOpen !== true && !delivery.versions.length && !delivery.currentPreview) return null;
  if (userOpen !== true) return <button onClick={()=>setUserOpen(true)} className="self-start p-3 text-sm text-zinc-300 underline">Open project</button>;
  const entry = selectSiteEntry(Object.keys(source ?? {}));
  return <aside ref={panel} aria-label="Project workspace" className="fixed inset-0 z-30 flex flex-col gap-3 border-l border-zinc-700 bg-zinc-950 p-3 text-sm text-zinc-100 md:static md:z-auto md:w-[45%] md:min-w-72 md:max-w-[75%] md:resize-x md:overflow-auto">
    <header className="flex items-center justify-between"><strong>Project workspace</strong>
      <button onClick={()=>{closedFor.current = delivery?.currentPreview ?? null; setUserOpen(false);}}>Collapse</button></header>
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
      {version.reviewStatus==="reviewed"
        ? version.reviewSource==="technical" ? "Technical review passed" : "Automated visual review passed"
        : version.reviewStatus==="pending" && busy ? "Review in progress" : "Review incomplete"}
    </p>}
    {error && <p role="status">{error}</p>}
    {tab==="Code" && source && <><select aria-label="Project file" value={file} onChange={e=>setFile(e.target.value)}>{Object.keys(source).map(p=><option key={p}>{p}</option>)}</select>
      <pre className="overflow-auto whitespace-pre">{source[file] && strFromU8(source[file].subarray(0,256*1024))}</pre></>}
    {tab==="Preview" && entry && (version?.preview
      ? <iframe key={version.id+refresh} title="Interactive project preview" sandbox="allow-scripts" referrerPolicy="no-referrer" className="mx-auto min-h-64 max-w-full flex-1 bg-white" style={{width}} src={version.preview+entry.split("/").map(encodeURIComponent).join("/")}/>
      : blobPreview
        ? <iframe key={"blob-"+(version?.id ?? "")+refresh} title="Interactive project preview" sandbox="allow-scripts" referrerPolicy="no-referrer" className="mx-auto min-h-64 max-w-full flex-1 bg-white" style={{width}} src={blobPreview}/>
        : <p>The isolated preview origin is unavailable.</p>)}
    {tab==="Preview" && source && !entry && <p>This version has no static HTML entry point.</p>}
  </aside>;
}

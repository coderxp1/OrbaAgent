"use client";
import {usePreviewState} from "./usePreviewState";
import {useEffect, useRef, useState} from "react";
import {unzipSync, strFromU8} from "fflate";
import {Check, CloudUpload, Code2, Download, ExternalLink, Eye, Film, Monitor, PanelRightClose, Settings} from "lucide-react";
import {selectSiteEntry} from "@/lib/project-reference-validation";
import {decidePanelAutoOpen} from "./projectPanelAutoOpen";
import {subscribeRefetchOnReturn} from "./refetchOnReturn";

type Version = {id:string; sha256:string; created:number; preview:string|null; reviewStatus?: "pending"|"incomplete"|"reviewed"|null; reviewSource?: "technical"|"visual"; current?:boolean};
type Delivery = {project:string; versions:Version[]; publishable:string|null; currentPreview?:string|null; deliveryFailure?: {reason:string; created:number}|null; deliveryObservation?: {reason:string; created:number}|null};

/** Per-version panel marks, persisted per browser (cycle 111): the
 * panel auto-opens exactly once per promoted version — when the run
 * that produced it finishes in this session, or when a conversation
 * is loaded showing a promoted version this browser has never
 * opened (the disconnect/reopen case: before cycle 111 the auto-open
 * only fired for runs observed live in the page session, so a
 * delivered version waited behind a manual "Open project" click).
 * A version the user collapsed the panel on is never auto-opened
 * again. Bounded lists; losing them only costs one re-open. */
const OPENED_VERSIONS_KEY = "orba-panel-opened-versions";
const CLOSED_VERSIONS_KEY = "orba-panel-closed-versions";
function readVersionMarks(key:string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch { return []; }
}
function markVersion(key:string, id:string) {
  try {
    const list = readVersionMarks(key);
    if (!list.includes(id)) {
      list.push(id);
      localStorage.setItem(key, JSON.stringify(list.slice(-50)));
    }
  } catch {}
}
type MediaItem = {name:string; kind:"video"|"image"; url:string; size:number; modifiedAt:number};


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
  const [tab,setTab] = useState<"Preview"|"Live"|"Code">("Preview");
  const [settingsOpen,setSettingsOpen] = useState(false);
  const [publishing,setPublishing] = useState(false);
  // Panel preference (paul, 2026-12-08): whether a newly promoted
  // preview opens the panel on its own. Persisted per browser,
  // controlled from the panel's settings (gear) menu.
  const [autoOpen,setAutoOpen] = useState<boolean>(() => {
    try { return localStorage.getItem("orba-panel-autoopen") !== "off"; } catch { return true; }
  });
  const [width,setWidth] = useState("100%");
  const [refresh,reload] = useState(0);
  // Stability backlog item 8: the delivery and media fetches below
  // run on mount and poll only while busy, so a promotion that
  // lands while this page is backgrounded, frozen or restored from
  // cache is invisible to them — after the attempt-13 build-4
  // disconnect test the panel never auto-opened on reopen because
  // the component never observed the promoted version. A
  // refetch-on-return tick (focus / visibility / pageshow) feeds
  // the fresh state into the unchanged auto-open decision below.
  const [returnTick,bumpReturnTick] = useState(0);
  useEffect(() => subscribeRefetchOnReturn(() => bumpReturnTick(v => v + 1)),[]);
  // Panel visibility (paul, 2026-12-08): the workspace stays CLOSED by
  // default. Execution is not preview intent — Q&A, terminal commands,
  // GitHub work, research and builds in progress never open it. It
  // opens itself exactly once per promoted version: when a run that
  // happened in this session finishes and a technically reviewed
  // (promoted) preview version exists — or, since cycle 111, when a
  // conversation loads showing a promoted version this browser has
  // never opened (the disconnect/reopen case). The per-version marks
  // persist in localStorage; a version the user collapsed the panel
  // on never auto-opens again. The user can always open or close it
  // manually; a load error is shown only inside an open panel, never
  // as a panel by itself.
  const [userOpen,setUserOpen] = useState<boolean|null>(null);
  const pendingFile = useRef<string|null>(null);
  // The contextual panel can ask for this panel to open (artifact
  // click), optionally straight to a file in the code view.
  useEffect(() => {
    const handler = (event: Event) => {
      const file = (event as CustomEvent<{ file?: string }>).detail?.file;
      if (file) { pendingFile.current = file; setTab("Code"); }
      setUserOpen(true);
    };
    window.addEventListener("orba:open-project", handler);
    return () => window.removeEventListener("orba:open-project", handler);
  },[]);
  const wasBusy = useRef(false);
  useEffect(() => { if (busy) wasBusy.current = true; },[busy]);
  useEffect(() => {
    const current = delivery?.currentPreview ?? null;
    const decision = decidePanelAutoOpen({
      autoOpen,
      busy,
      currentPreview: current,
      openedVersions: readVersionMarks(OPENED_VERSIONS_KEY),
      closedVersions: readVersionMarks(CLOSED_VERSIONS_KEY),
    });
    if (!decision.open || !current) return;
    markVersion(OPENED_VERSIONS_KEY, current);
    setView("site");
    setUserOpen(true);
  },[busy,delivery?.currentPreview,autoOpen]);
  // Delivered media (paul, 2026-12-09): the chat box is where the
  // agent works; the finished work is SEEN here. A run that delivers
  // a video or image into the conversation's Orba storage opens the
  // panel on the media view, exactly once per delivery — the same
  // rule the promoted website version follows.
  const [media,setMedia] = useState<MediaItem[]>([]);
  const [mediaPick,setMediaPick] = useState("");
  const [view,setView] = useState<"site"|"media">("site");
  const openedForMedia = useRef<string|null>(null);
  const closedForMedia = useRef<string|null>(null);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const res = await fetch("/api/chat/assets?c="+encodeURIComponent(conversation),{signal:controller.signal,cache:"no-store"});
        if (!res.ok) return;
        const data = await res.json() as {media?:MediaItem[]};
        if (Array.isArray(data.media)) setMedia(data.media);
      } catch {}
    }
    void load();
    const interval = busy ? setInterval(load,2500) : undefined;
    return () => {controller.abort(); clearInterval(interval);};
  },[conversation,busy,refresh,returnTick]);
  const newestMedia = media[0] ?? null;
  useEffect(() => {
    if (autoOpen && !busy && newestMedia && wasBusy.current && openedForMedia.current !== newestMedia.name && closedForMedia.current !== newestMedia.name) {
      openedForMedia.current = newestMedia.name;
      setView("media");
      setUserOpen(true);
    }
  },[busy,newestMedia,autoOpen]);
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
  },[conversation,busy,refresh,returnTick]);
  // Default to the promoted current preview (the latest technically
  // validated revision), not simply the newest published version: a newer
  // revision that failed review stays selectable in the version list but
  // is never the default preview. Live mode is the exception by design:
  // it follows the newest published version as the agent works. An
  // explicit pick in the version selector overrides both.
  const defaultVersion = delivery?.versions.find(v=>v.current) ?? delivery?.versions[0];
  const version = delivery?.versions.find(v=>v.id===selected)
    ?? (tab==="Live" ? delivery?.versions[0] : defaultVersion);
  const previewFrame = usePreviewState(conversation,version?.id,version?.preview);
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
        const wanted = pendingFile.current && files[pendingFile.current] ? pendingFile.current : null;
        pendingFile.current = null;
        setFile(wanted ?? selectSiteEntry(Object.keys(files)) ?? Object.keys(files)[0] ?? "");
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
  if (!delivery && media.length === 0) return null;
  // Nothing renderable yet (a bare workspace with no published version,
  // e.g. after a single terminal command): render nothing at all — the
  // manual affordance appears once there is a version to open. A
  // recorded delivery failure also earns the affordance: the user
  // must be able to see that the latest work never published.
  if (userOpen !== true && !(delivery?.versions.length) && !delivery?.currentPreview && !delivery?.deliveryFailure && !delivery?.deliveryObservation && media.length === 0) return null;
  if (userOpen !== true) return <button onClick={()=>{if (delivery?.currentPreview) markVersion(OPENED_VERSIONS_KEY, delivery.currentPreview); setUserOpen(true);}} className="self-start p-3 text-sm text-zinc-300 underline">{media.length ? "Open preview" : "Open project"}</button>;
  const activeMedia = media.find(m=>m.name===mediaPick) ?? newestMedia;
  const entry = selectSiteEntry(Object.keys(source ?? {}));
  const iconButton = "flex size-9 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-zinc-300 transition-colors hover:bg-white/10 hover:text-white";
  return <aside ref={panel} aria-label="Project workspace" className="fixed inset-0 z-30 flex flex-col gap-3 border-l border-zinc-700 bg-zinc-950 p-3 text-sm text-zinc-100 md:static md:z-auto md:w-[45%] md:min-w-72 md:max-w-[75%] md:resize-x md:overflow-auto">
    {/* Panel toolbar (paul's reference, 2026-12-08): collapse icon,
        a segmented Preview | Live control, settings, code. Every
        control is functional: Preview = the reviewed promoted
        version, Live = the newest version following the agent's
        work, the gear holds the panel's real settings, and the
        code button switches to the file view. */}
    <header className="flex items-center gap-2">
      <button type="button" aria-label="Collapse panel" title="Collapse panel" className={iconButton}
        onClick={()=>{if (delivery?.currentPreview) markVersion(CLOSED_VERSIONS_KEY, delivery.currentPreview); if (newestMedia) closedForMedia.current = newestMedia.name; setUserOpen(false);}}>
        <PanelRightClose className="size-4.5" aria-hidden />
      </button>
      <div className="flex rounded-lg border border-white/10 bg-black/40 p-0.5" role="group" aria-label="Preview mode">
        <button type="button" aria-pressed={view==="site" && tab==="Preview"} onClick={()=>{setView("site"); setTab("Preview");}}
          className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 ${view==="site" && tab==="Preview" ? "bg-white/10 text-white" : "text-zinc-400 hover:text-zinc-200"}`}>
          <Eye className="size-4" aria-hidden /> Preview
        </button>
        <button type="button" aria-pressed={view==="site" && tab==="Live"} onClick={()=>{setView("site"); setTab("Live");}}
          className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 ${view==="site" && tab==="Live" ? "bg-white/10 text-white" : "text-zinc-400 hover:text-zinc-200"}`}>
          <Monitor className="size-4" aria-hidden /> Live
          {busy && <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" aria-label="Updating" />}
        </button>
        {media.length > 0 && <button type="button" aria-pressed={view==="media"} onClick={()=>setView("media")}
          className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 ${view==="media" ? "bg-white/10 text-white" : "text-zinc-400 hover:text-zinc-200"}`}>
          <Film className="size-4" aria-hidden /> Media
        </button>}
      </div>
      <div className="relative">
        <button type="button" aria-label="Panel settings" title="Panel settings" aria-expanded={settingsOpen} className={iconButton}
          onClick={()=>setSettingsOpen(o=>!o)}>
          <Settings className="size-4.5" aria-hidden />
        </button>
        {settingsOpen && <>
          <div className="fixed inset-0 z-10" onClick={()=>setSettingsOpen(false)} />
          <div className="absolute left-0 z-20 mt-2 w-64 rounded-xl border border-white/10 bg-zinc-900 p-2 shadow-xl">
            <label className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-white/5">
              <input type="checkbox" className="mt-0.5" checked={autoOpen} onChange={e=>{
                setAutoOpen(e.target.checked);
                try { localStorage.setItem("orba-panel-autoopen", e.target.checked ? "on" : "off"); } catch {}
              }} />
              <span>Open the preview automatically when a new version is ready</span>
            </label>
            {download && <a href={download} download className="block rounded-lg px-2 py-1.5 text-zinc-200 hover:bg-white/5">Download project (.zip)</a>}
          </div>
        </>}
      </div>
      <button type="button" aria-label="View code" title="View code" aria-pressed={view==="site" && tab==="Code"} className={`${iconButton} ${view==="site" && tab==="Code" ? "bg-white/15 text-white" : ""}`}
        onClick={()=>{setView("site"); setTab(t=>t==="Code" ? "Preview" : "Code");}}>
        <Code2 className="size-4.5" aria-hidden />
      </button>
      <div className="ml-auto flex items-center gap-2 text-zinc-400">
        <select aria-label="Preview viewport" value={width} onChange={e=>setWidth(e.target.value)} className="rounded-md bg-transparent text-xs">
          <option value="100%">Desktop</option><option value="768px">Tablet</option><option value="390px">Mobile</option>
        </select>
        <button type="button" className="text-xs hover:text-white" onClick={()=>reload(v=>v+1)}>Refresh</button>
        <button type="button" className="text-xs hover:text-white" onClick={()=>{const action=document.fullscreenElement?document.exitFullscreen():panel.current?.requestFullscreen();action?.catch(()=>setError("Fullscreen is unavailable."));}}>Fullscreen</button>
        <button type="button" aria-label="Open preview in a new tab" title="Open preview in a new tab" disabled={!blobPreview}
          className="rounded-md p-1 hover:text-white disabled:opacity-40"
          onClick={()=>{if (blobPreview) window.open(blobPreview, "_blank", "noopener");}}>
          <ExternalLink className="size-4" aria-hidden />
        </button>
        {version && (version.current
          ? <span className="flex items-center gap-1 rounded-full bg-emerald-400/10 px-2.5 py-1 text-xs text-emerald-300"><Check className="size-3.5" aria-hidden /> Published</span>
          : <button type="button" disabled={version.reviewStatus!=="reviewed" || publishing}
              title={version.reviewStatus==="reviewed" ? "Make this version the published preview" : "This version must pass review before it can be published"}
              className="flex items-center gap-1.5 rounded-full bg-white px-3 py-1 text-xs font-medium text-zinc-900 hover:bg-zinc-200 disabled:cursor-not-allowed disabled:bg-white/20 disabled:text-zinc-400"
              onClick={async ()=>{
                setPublishing(true);
                try {
                  const res = await fetch("/api/worker-projects/delivery?conversation="+encodeURIComponent(conversation),
                    {method:"PUT", headers:{"content-type":"application/json"}, body: JSON.stringify({artifactId: version.id})});
                  if (!res.ok) throw Error();
                  setDelivery(await res.json());
                } catch { setError("Publishing failed. Only a version that passed review can be published."); }
                finally { setPublishing(false); }
              }}>
              <CloudUpload className="size-3.5" aria-hidden /> {publishing ? "Publishing…" : "Publish"}
            </button>)}
      </div>
    </header>
    {delivery?.deliveryFailure && <p role="alert" className="rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-200">
      Latest changes could not be published — {delivery.deliveryFailure.reason}. The preview still shows the previous published version.
    </p>}
    {delivery?.deliveryObservation && <output className="block rounded-lg border border-zinc-400/20 bg-zinc-400/5 px-3 py-2 text-xs text-zinc-300">
      The version in the preview is published and current. Note from the run: {delivery.deliveryObservation.reason}.
    </output>}
    {view==="site" && version && delivery && <select aria-label="Project version" value={selected} onChange={e=>select(e.target.value)}>
      <option value="">{tab==="Live" ? "Live (newest version)" : delivery.currentPreview ? "Current preview" : "Latest version"}</option>
      {delivery.versions.map(v=><option key={v.id} value={v.id}>{new Date(v.created).toLocaleString()} · {v.sha256.slice(0,8)}{v.current ? " · current preview" : ""}</option>)}
    </select>}
    {view==="site" && tab==="Live" && version && !version.current && <p role="status" className="text-xs text-zinc-400">Live: showing the newest version as work lands. The reviewed preview may differ.</p>}
    {view==="site" && version?.reviewStatus && <p role="status" className="text-xs text-zinc-400">
      {version.reviewStatus==="reviewed"
        ? version.reviewSource==="technical" ? "Technical review passed" : "Automated visual review passed"
        : version.reviewStatus==="pending" && busy ? "Review in progress" : "Review incomplete"}
    </p>}
    {error && <p role="status">{error}</p>}
    {view==="media" && activeMedia && <>
      {media.length > 1 && <select aria-label="Delivered media" value={activeMedia.name} onChange={e=>setMediaPick(e.target.value)}>
        {media.map(m=><option key={m.name} value={m.name}>{m.name}</option>)}
      </select>}
      {activeMedia.kind === "video"
        ? <video key={activeMedia.name} src={activeMedia.url} controls playsInline className="mx-auto max-h-full min-h-64 w-full flex-1 bg-black" />
        : <img key={activeMedia.name} src={activeMedia.url} alt={activeMedia.name} className="mx-auto max-h-full max-w-full flex-1 object-contain" />}
      <div className="flex items-center gap-3 text-xs text-zinc-400">
        <span className="truncate">{activeMedia.name}</span>
        <a href={activeMedia.url} download className="ml-auto flex shrink-0 items-center gap-1.5 text-zinc-200 hover:text-white">
          <Download className="size-3.5" aria-hidden /> Download
        </a>
      </div>
    </>}
    {view==="site" && tab==="Code" && source && <><select aria-label="Project file" value={file} onChange={e=>setFile(e.target.value)}>{Object.keys(source).map(p=><option key={p}>{p}</option>)}</select>
      <pre className="overflow-auto whitespace-pre">{source[file] && strFromU8(source[file].subarray(0,256*1024))}</pre></>}
    {view==="site" && tab!=="Code" && entry && (version?.preview
      ? <iframe ref={previewFrame} key={version.id+refresh} title="Interactive project preview" sandbox="allow-scripts" referrerPolicy="no-referrer" className="mx-auto min-h-64 max-w-full flex-1 bg-white" style={{width}} src={version.preview+entry.split("/").map(encodeURIComponent).join("/")}/>
      : blobPreview
        ? <iframe key={"blob-"+(version?.id ?? "")+refresh} title="Interactive project preview" sandbox="allow-scripts" referrerPolicy="no-referrer" className="mx-auto min-h-64 max-w-full flex-1 bg-white" style={{width}} src={blobPreview}/>
        : <p>The isolated preview origin is unavailable.</p>)}
    {view==="site" && tab!=="Code" && source && !entry && <p>This version has no static HTML entry point.</p>}
  </aside>;
}

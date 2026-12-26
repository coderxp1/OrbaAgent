"use client";
import {useEffect,useRef} from "react";

// Replies travel on the requesting document's port, never via a wildcard
// postMessage to a WindowProxy that may already have navigated.
export function usePreviewState(conversation:string, version?:string, preview?:string|null) {
  const ref=useRef<HTMLIFrameElement>(null);
  useEffect(()=>{
    if (!version || !preview?.startsWith("https://127.0.0.2:41732/api/project-preview/") ||
        location.origin!=="http://127.0.0.1:41731") return;
    const controller=new AbortController();
    let pending=false, next=0;
    async function receive(event:MessageEvent) {
      if (!ref.current || event.source!==ref.current.contentWindow || event.origin!=="null" ||
          event.data?.type!=="orba.preview.state.v1" || event.ports.length!==1) return;
      const [port]=event.ports;
      const {op,revision,value}=event.data;
      if (pending || Date.now()<next || (op!=="read" && op!=="write") ||
          (op==="write" && (!Number.isSafeInteger(revision) || typeof value!=="string" || value.length>16384))) {
        port.postMessage({status:429});port.close();return;
      }
      pending=true;
      next=Date.now()+150;
      try {
        const response=await fetch("/api/worker-projects/preview-state",{
          method:"POST",signal:controller.signal,redirect:"error",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({conversation,version,op,...(op==="write"?{revision,value}:{})}),
        });
        port.postMessage(response.ok ? await response.json() : {status:response.status});
      } catch { port.postMessage({status:503}); }
      finally { pending=false;port.close(); }
    }
    window.addEventListener("message",receive);
    return ()=>{controller.abort();window.removeEventListener("message",receive);};
  },[conversation,version,preview]);
  return ref;
}

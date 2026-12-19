import {authorize,resolveRequestIdentity} from "@/lib/auth/guard";
import {isTrustedOrigin} from "@/lib/auth/session-cookie";
import {reserveImport,lookupImport,forwardImport,recordImport} from "@/lib/project-worker-import";

async function readBounded(request:Request,limit:number) {
  const reader=request.body?.getReader();
  if(!reader) throw Error();
  const chunks:Buffer[]=[];let size=0;
  try {
    for(;;) {
      const {done,value}=await reader.read();
      if(done) break;
      size+=value.length;
      if(size>limit) {await reader.cancel();throw Error();}
      chunks.push(Buffer.from(value));
    }
  } finally {reader.releaseLock();}
  return Buffer.concat(chunks,size);
}

async function handle(request:Request) {
  const {identity,mode}=await resolveRequestIdentity(request);
  const denied=authorize(identity,mode,request);
  if(denied) return denied;
  if(!identity.authenticated) return new Response(null,{status:401});
  if(request.method!=="GET"&&!isTrustedOrigin(request)) return new Response(null,{status:403});
  const db=process.env.ORBA_PROJECT_WORKER_STATE_DB,tenant=identity.tenantId,owner=identity.userId;
  if(!db||!tenant||!owner||process.env.ORBA_PROJECT_WORKER_ENABLED!=="true"||
    process.env.ORBA_PROJECT_WORKER_IMPORT_ENABLED!=="true"||
    tenant!==process.env.ORBA_PROJECT_WORKER_TENANT||owner!==process.env.ORBA_PROJECT_WORKER_USER)
    return new Response(null,{status:404});
  const q=new URL(request.url).searchParams;
  const conversation=q.get("conversation")??"",action=q.get("action")??"";
  if(request.method!=="GET" && (!/^session_[0-9]{13}$/.test(conversation)||!["start","chunk","finish","cancel"].includes(action))) return new Response(null,{status:400});
  const scope={tenant,owner,conversation};
  const quota=Number(process.env.ORBA_PROJECT_IMPORT_QUOTA_BYTES??1024**3);
  const limit=Number(process.env.ORBA_PROJECT_IMPORT_MAX_BYTES??256*1024**2);
  if(![quota,limit].every(v=>Number.isSafeInteger(v)&&v>0)) return new Response(null,{status:503});
  if(request.method==="GET") return Response.json({maxBytes:limit},{headers:{"Cache-Control":"no-store"}});
  let transfer;
  if(action==="start") {
    let descriptor;
    try {descriptor=JSON.parse((await readBounded(request,1024)).toString());} catch {return new Response(null,{status:400});}
    if(!Number.isSafeInteger(descriptor?.total)||descriptor.total<1||descriptor.total>limit||
      typeof descriptor.digest!=="string"||!/^[0-9a-f]{64}$/.test(descriptor.digest)) return new Response(null,{status:400});
    try {transfer=reserveImport(db,scope,descriptor.total,descriptor.digest,quota);}
    catch {return Response.json({error:"Use a new conversation or check the project storage quota."},{status:409});}
  } else transfer=lookupImport(db,scope);
  if(!transfer || (action!=="start" && transfer.id!==q.get("transfer"))) return new Response(null,{status:404});
  const offset=Number(q.get("offset")??0);
  let chunk:Buffer|undefined;
  if(action==="chunk") {
    if(!Number.isSafeInteger(offset)||offset<0) return new Response(null,{status:400});
    try {chunk=await readBounded(request,1024*1024);} catch {return new Response(null,{status:413});}
  }
  try {
    const result=await forwardImport(scope,transfer,action==="start"?"status":action,offset,chunk,request.signal);
    if(result.complete) recordImport(db,transfer,false);
    else if(action==="cancel" && result.cancelled) recordImport(db,transfer,true);
    return Response.json({...result,id:transfer.id,project:transfer.project},{headers:{"Cache-Control":"no-store"}});
  } catch {return Response.json({error:"The worker could not confirm the transfer. Retry to recover its saved offset."},{status:503});}
}

export {handle as POST,handle as GET};

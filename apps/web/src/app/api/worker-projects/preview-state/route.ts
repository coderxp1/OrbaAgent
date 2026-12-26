import {authorize,resolveRequestIdentity} from "@/lib/auth/guard";
import {isTrustedOrigin} from "@/lib/auth/session-cookie";
import {openProjectWorkerDatabase} from "@/lib/project-worker-state";
import {previewState} from "@/lib/preview-state";

export async function POST(request:Request) {
  const {identity,mode}=await resolveRequestIdentity(request);
  const denied=authorize(identity,mode,request);
  if (denied) return denied;
  const env=process.env, tenant=identity.tenantId, owner=identity.userId;
  const path=env.ORBA_PROJECT_WORKER_STATE_DB;
  if (!identity.authenticated || !isTrustedOrigin(request) || !path ||
      env.ORBA_MUSE_SELECTOR!=="true" || env.ORBA_PROJECT_WORKER_ENABLED!=="true" ||
      !tenant || !owner || tenant!==env.ORBA_PROJECT_WORKER_TENANT || owner!==env.ORBA_PROJECT_WORKER_USER)
    return new Response(null,{status:403});
  const size=Number(request.headers.get("content-length"));
  if (!(size>0 && size<=65536) || request.headers.get("content-type")!=="application/json")
    return new Response(null,{status:413});
  const data=await request.json().catch(()=>null);
  if (!data || typeof data.conversation!=="string" || !/^session_[0-9]{13}$/.test(data.conversation) ||
      typeof data.version!=="string" || !/^[a-f0-9-]{36}$/.test(data.version) ||
      !["read","write"].includes(data.op)) return new Response(null,{status:400});
  const db=openProjectWorkerDatabase(path);
  try {
    const result=previewState(db,{tenant,owner,conversation:data.conversation,version:data.version},
      data.op==="write" ? {revision:data.revision,value:data.value} : undefined);
    return Response.json(result,{status:result.status,headers:{"Cache-Control":"private, no-store"}});
  } finally { db.close(); }
}

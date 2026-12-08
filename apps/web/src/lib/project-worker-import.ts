import {createHmac,randomUUID,timingSafeEqual} from "node:crypto";
import {readFile} from "node:fs/promises";
import {projectResultSignatureHeader} from "@orbaagent/shared/project-worker-protocol";
import {dispatchProjectOverSsh} from "./project-worker-ssh";
import {openProjectWorkerDatabase} from "./project-worker-state";

export type ImportOwner = {tenant:string;owner:string;conversation:string};
type Transfer = {id:string;project:string;total:number;digest:string;state:string};
function database(path:string) {
  const db=openProjectWorkerDatabase(path);
  db.exec(`CREATE TABLE IF NOT EXISTS worker_imports(
    id TEXT PRIMARY KEY, project TEXT NOT NULL UNIQUE REFERENCES worker_projects(id),
    total INTEGER NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL, updated INTEGER NOT NULL)`);
  return db;
}
export function lookupImport(path:string,scope:ImportOwner) {
  const db=database(path);
  try {
    return db.prepare(`SELECT i.* FROM worker_imports i JOIN worker_projects p ON p.id=i.project
      WHERE p.tenant=? AND p.owner=? AND p.conversation=?`).get(scope.tenant,scope.owner,scope.conversation) as Transfer|undefined;
  } finally {db.close();}
}
export function reserveImport(path:string,scope:ImportOwner,total:number,digest:string,quota:number) {
  const db=database(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    const existing = db.prepare(`SELECT i.* FROM worker_projects p LEFT JOIN worker_imports i ON i.project=p.id
      WHERE p.tenant=? AND p.owner=? AND p.conversation=?`).get(scope.tenant,scope.owner,scope.conversation);
    if(existing) {
      if(existing.total!==total || existing.digest!==digest) throw new Error("Open a new conversation for this import.");
      db.exec("COMMIT");
      return existing as Transfer;
    }
    const used=db.prepare(`SELECT COALESCE(SUM(i.total),0) AS bytes FROM worker_imports i
      JOIN worker_projects p ON p.id=i.project WHERE p.tenant=?`).get(scope.tenant);
    if(Number(used?.bytes)+total>quota) throw new Error("Project storage quota exceeded.");
    const id=randomUUID(), project=randomUUID(), now=Date.now();
    db.prepare("INSERT INTO worker_projects VALUES(?,?,?,?,?,?)").run(project,scope.tenant,scope.owner,scope.conversation,now,now);
    db.prepare("INSERT INTO worker_imports VALUES(?,?,?,?,?,?)").run(id,project,total,digest,"uploading",now);
    db.exec("COMMIT");
    return {id,project,total,digest,state:"uploading"};
  } finally {db.close();}
}

export async function forwardImport(scope:ImportOwner,transfer:Pick<Transfer,"id"|"project"|"total"|"digest">,action:string,offset:number,data:Buffer|undefined,signal:AbortSignal,dispatchId?:string,sshConfig=process.env.ORBA_PROJECT_WORKER_SSH_CONFIG_FILE!,extra?:Record<string,unknown>) {
  const key=await readFile(process.env.ORBA_PROJECT_WORKER_KEY_FILE!);
  if(key.length<32) throw new Error("Signing unavailable");
  const requestId=randomUUID();
  const body=JSON.stringify({tenantId:scope.tenant,taskId:transfer.project,requestId,expiresAt:Date.now()+20000,
    argv:["import"],action,transfer:transfer.id,total:transfer.total,digest:transfer.digest,offset,dispatchId,base64:data?.toString("base64"),...extra});
  const signature=createHmac("sha256",key).update("POST /v1/project-import\n"+body).digest("hex");
  const response=await dispatchProjectOverSsh(sshConfig,
    {body,headers:{authorization:"OrbaWorker "+signature}},signal,"import");
  if(!response.ok) throw new Error("Private workspace transfer unavailable");
  const reply=await response.text(), mac=response.headers.get(projectResultSignatureHeader);
  const expected=createHmac("sha256",key).update("RESULT /v1/project-import\n"+reply).digest();
  if(!mac||!/^[a-f0-9]{64}$/.test(mac)||!timingSafeEqual(Buffer.from(mac,"hex"),expected)) throw new Error("Invalid transfer signature");
  const value=JSON.parse(reply);
  if(value.requestId!==requestId||value.tenantId!==scope.tenant||value.taskId!==transfer.project||
    !Number.isSafeInteger(value.result?.offset)||value.result.offset<0||value.result.offset>transfer.total)
    throw new Error("Invalid transfer receipt");
  return value.result as {offset:number;complete?:boolean;cancelled?:boolean;files?:number;manifest?:string;path?:string;sha256?:string};
}

export function recordImport(path:string,t:Transfer,cancel:boolean) {
  const db=database(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    if(cancel) {
      db.prepare("DELETE FROM worker_imports WHERE id=? AND state='uploading'").run(t.id);
      db.prepare(`DELETE FROM worker_projects WHERE id=? AND NOT EXISTS(SELECT 1 FROM worker_imports WHERE project=?)
        AND NOT EXISTS(SELECT 1 FROM worker_dispatches WHERE project=?)`).run(t.project,t.project,t.project);
    } else db.prepare("UPDATE worker_imports SET state='ready',updated=? WHERE id=?").run(Date.now(),t.id);
    db.exec("COMMIT");
  } finally {db.close();}
}

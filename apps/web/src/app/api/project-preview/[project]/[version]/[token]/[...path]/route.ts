import {unzipSync} from "fflate";
import {extname} from "node:path";
import {validPreview} from "@/lib/project-preview";
import {readProjectArchive} from "@/lib/project-worker-artifacts";

const media: Record<string,string> = {".html":"text/html", ".css":"text/css", ".js":"text/javascript", ".mjs":"text/javascript",
  ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".svg":"image/svg+xml", ".webp":"image/webp",
  ".gif":"image/gif", ".woff2":"font/woff2", ".ico":"image/x-icon", ".json":"application/json"};
export async function GET(request: Request, context: {params: Promise<{project:string;version:string;token:string;path:string[]}>}) {
  const {project,version,token,path} = await context.params;
  const missing = () => new Response(null,{status:404,headers:{"Cache-Control":"no-store"}});
  if (!(await validPreview(request,project,version,token))) return missing();
  const db = process.env.ORBA_PROJECT_WORKER_STATE_DB, tenant = process.env.ORBA_PROJECT_WORKER_TENANT,
    owner = process.env.ORBA_PROJECT_WORKER_USER;
  if (!db || !tenant || !owner) return missing();
  const name = path.join("/"), type = media[extname(name).toLowerCase()];
  if (!type) return missing();
  const zip = readProjectArchive(db,{project,tenant,owner},version);
  if (!zip) return missing();
  const data = unzipSync(zip,{filter: entry => entry.name === name})[name];
  if (!data) return missing();
  const host = new URL(process.env.ORBA_PROJECT_PREVIEW_ORIGIN!).origin;
  return new Response(Uint8Array.from(data),{headers:{
    "Content-Type":type,"Cache-Control":"private, no-store","Referrer-Policy":"no-referrer",
    "X-Content-Type-Options":"nosniff","Access-Control-Allow-Origin":"*",
    "Content-Security-Policy":`sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' ${host}; style-src 'unsafe-inline' ${host}; img-src data: ${host}; font-src ${host}; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors https://orbaagent.dev`
  }});
}

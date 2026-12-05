import {createServer} from "node:net";
import {realpath} from "node:fs/promises";
import {renderProject} from "./projectVisualReview.js";

const root="/var/lib/orba-project-worker/workspaces";
const path="/run/orba-project-review/render.sock";
let active=false;
createServer(socket=>{
  const abort=new AbortController();
  socket.setTimeout(32_000,()=>socket.destroy());
  socket.on("close",()=>abort.abort());
  socket.on("error",()=>socket.destroy());
  let input="";
  socket.setEncoding("utf8");
  async function receive(chunk:string) {
    input+=chunk;
    if(input.length>2048){socket.destroy();return;}
    if(!input.includes("\n"))return;
    socket.off("data",receive);
    if(active){socket.end();return;}
    active=true;
    try{
      const {workspace,entry}=JSON.parse(input);
      if(typeof workspace!=="string"||!workspace.startsWith(root+"/")||
        !/^[a-f0-9]{64}$/.test(workspace.slice(root.length+1))||await realpath(workspace)!==workspace||
        typeof entry!=="string"||!entry.split("/").every((s:string)=>/^[a-zA-Z0-9._-]+$/.test(s)&&s!=="."&&s!==".."))
        throw Error();
      const captures=await renderProject(workspace,entry,abort.signal);
      socket.end(JSON.stringify(captures));
    }catch{socket.end();}
    finally{active=false;}
  }
  socket.on("data",receive);
}).listen(path);

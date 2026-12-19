import {createConnection} from "node:net";

export async function renderProjectOverSocket(workspace:string,entry:string,signal:AbortSignal) {
  return new Promise<unknown>((resolve,reject)=>{
    const socket=createConnection("/run/orba-project-review/render.sock");
    const abort=()=>socket.destroy(new Error("Review transport cancelled"));
    socket.setTimeout(31_000,abort);
    signal.addEventListener("abort",abort,{once:true});
    socket.on("close",()=>signal.removeEventListener("abort",abort));
    const chunks:Buffer[]=[];
    let size=0;
    socket.on("data",(chunk:Buffer)=>{
      size+=chunk.length;
      if(size>2200000){abort();return;}
      chunks.push(chunk);
    });
    socket.on("connect",()=>socket.write(JSON.stringify({workspace,entry})+"\n"));
    socket.on("error",reject);
    socket.on("end",()=>{
      try{resolve(JSON.parse(Buffer.concat(chunks).toString()));}
      catch{reject(new Error("Isolated browser did not return captures"));}
    });
    if(signal.aborted)abort();
  });
}

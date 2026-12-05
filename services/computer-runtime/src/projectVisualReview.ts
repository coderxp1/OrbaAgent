import {createHash} from "node:crypto";
import {constants} from "node:fs";
import {mkdtemp,open,rm} from "node:fs/promises";
import {join} from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";

const execute = promisify(execFile);
const widths = [1440,768,390];
const renderer = "/usr/local/lib/orba-review/render.mjs";

export async function renderProject(workspace:string, entry:string, signal:AbortSignal) {
  const output = await mkdtemp("/tmp/orba-review-");
  try {
    // Chromium runs in the dedicated KVM guest and a second mount, PID and
    // network namespace. The project is read-only and credentials are absent.
    await execute("/usr/bin/bwrap",[
      "--unshare-all","--unshare-user","--die-with-parent","--cap-drop","ALL",
      "--ro-bind","/usr","/usr","--ro-bind","/lib","/lib","--ro-bind-try","/lib64","/lib64",
      "--dev","/dev","--proc","/proc","--tmpfs","/tmp","--symlink","usr/bin","/bin",
      "--ro-bind",workspace,"/workspace","--bind",output,"/result","--chdir","/workspace",
      "--clearenv","--setenv","PATH","/usr/bin:/bin","--setenv","HOME","/tmp",
      "--setenv","LD_LIBRARY_PATH","/usr/local/lib/orba-review/usr/lib/x86_64-linux-gnu",
      "--setenv","FONTCONFIG_FILE","/usr/local/lib/orba-review/fonts.conf",
      "/usr/bin/orba-node",renderer,entry,
    ],{signal,timeout:28000,killSignal:"SIGKILL",maxBuffer:8192,env:{}});
    const captures = [];
    for (const width of widths) {
      const file = await open(join(output,width+".jpg"),constants.O_NOFOLLOW|constants.O_NONBLOCK|constants.O_RDONLY);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.nlink!==1 || stat.size<4 || stat.size>512*1024) throw Error("Invalid browser capture");
        const bytes=await file.readFile();
        if (bytes.length!==stat.size || bytes[0]!==255 || bytes[1]!==216) throw Error("Incomplete browser capture");
        captures.push({width,base64:bytes.toString("base64"),sha256:createHash("sha256").update(bytes).digest("hex")});
      } finally {await file.close();}
    }
    const layout = await open(join(output,"layout.json"),constants.O_NOFOLLOW|constants.O_NONBLOCK|constants.O_RDONLY);
    try {
      const file = await layout.stat();
      if (!file.isFile() || file.nlink!==1 || file.size>12000) throw Error("Invalid layout evidence");
      const observations: unknown = JSON.parse(await layout.readFile("utf8"));
      if (!Array.isArray(observations) || observations.length!==widths.length) throw Error("Missing viewport layout evidence");
      return captures.map((capture,index)=>({...capture,layout:observations[index]}));
    } finally {await layout.close();}
  } finally {await rm(output,{recursive:true,force:true});}
}

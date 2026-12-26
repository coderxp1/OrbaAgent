const { spawn } = require("node:child_process");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { chromium } = require("./playwright-core");
const { createInterface } = require("node:readline");
const url = "http://127.0.0.1:41731";
const smoke = process.argv.includes("--check");
const mode = process.argv[2] || "both";
let browser, desktop, link, listener, context, stopping=false;
const cert= require('node:child_process').execFileSync(
  path.join(process.env.SystemRoot,'System32/OpenSSH/ssh.exe'),
  ['-T','-o','StrictHostKeyChecking=yes','-o','BatchMode=yes','orbaagent-main',
   'cat ~/.local/share/orbaagent-muse/dispatch23/preview.crt'],
  {timeout:15000,windowsHide:true});
const https=require('node:https');
const {X509Certificate}=require('node:crypto');
const pin=new X509Certificate(cert);
if(!pin.checkIP('127.0.0.2') || Date.parse(pin.validTo)<=Date.now())throw Error('Preview certificate missing or expired');
async function securePreview(route){
 const req=route.request(), u=new URL(req.url());
 if (u.origin!=='https://127.0.0.2:41732'||u.username||u.password||!['GET','HEAD'].includes(req.method())||!u.pathname.startsWith('/api/project-preview/'))return route.abort();
 try{
  const result=await new Promise((ok,no)=>{
   const q=https.request({hostname:'127.0.0.2',port:41732,path:u.pathname,method:req.method(),ca:cert,rejectUnauthorized:true,agent:false,timeout:15000,
    checkServerIdentity:(host,peer)=>require('node:tls').checkServerIdentity(host,peer)||
     (peer.fingerprint256===pin.fingerprint256?undefined:Error('Certificate changed'))},resp=>{
     const buffers=[];let n=0;
     resp.on('error',no);
     resp.on('data',b=>{n+=b.length;if(n>32*1024*1024)resp.destroy(Error('Preview too large'));else buffers.push(b)});
     resp.on('end',()=>{
       const headers={};
       for(const k of ['content-type','cache-control','referrer-policy','x-content-type-options','content-security-policy','access-control-allow-origin','permissions-policy']){
          if(typeof resp.headers[k]==='string')headers[k]=resp.headers[k];
       }
       if(!headers['content-security-policy']?.startsWith('sandbox allow-scripts;'))return no(Error('Sandbox required'));
       ok({status:resp.statusCode,headers,body:Buffer.concat(buffers)});
     });
   });q.on('timeout',()=>q.destroy(Error('Timeout')));q.on('error',no);q.end();
  });
  return await route.fulfill(result);
 }catch{return route.abort()}
}

const ssh = spawn(path.join(process.env.SystemRoot,"System32/OpenSSH/ssh.exe"), [
 "-T","-o","StrictHostKeyChecking=yes","-o","BatchMode=yes","-o","ExitOnForwardFailure=yes",
 "-o","ServerAliveInterval=20","-o","ServerAliveCountMax=3","-L","127.0.0.1:41731:127.0.0.1:41731",
 "-L","127.0.0.2:41732:127.0.0.2:41732","orbaagent-main","cd ~/projects/OrbaAgent && exec flock -n ~/.local/share/orbaagent-muse/pilot/owner.lock /home/orbaagent-dev/.local/bin/node --import file:///home/orbaagent-dev/.local/share/orbaagent-muse/dispatch23/gateway.mjs infra/owner/workspace.mjs"
],{windowsHide:true,stdio:["pipe","pipe","inherit"]});
async function stop(code=0){
 if(stopping)return;
 stopping=true;
 ssh.stdin.end();
 if(link) link.end();if(listener?.listening)listener.close();
 setTimeout(()=>process.exit(code),2500);
 if(browser) await browser.close().catch(()=>{});
}
function fail(){if(!stopping)console.error("Session unavailable. Close other owner launchers and check SSH or revocation status.");stop(1)}
ssh.once("error",fail);ssh.once("exit",fail);
process.once("SIGINT",()=>stop());
const deadline=setTimeout(fail,90000);
(async()=>{
 for await(const value of createInterface({input:ssh.stdout})){
  if(!/^v1\.[\w-]{1,512}\.[\w-]{43}$/.test(value))return fail();
  if(mode!=="desktop" && (!context || browser)){
   const first=!browser;
   if(first){
    browser=await chromium.launch({channel:"chrome",headless:smoke});
    context=await browser.newContext({viewport:null,serviceWorkers:"block"});
    await context.route("https://127.0.0.2:41732/**",securePreview);
    browser.once("disconnected",()=>{browser=null;if(!desktop)stop()});
   }
   if(context && browser){
    await context.addCookies([{url,name:"orba_session",value,httpOnly:true,sameSite:"Lax"}]);
    if(first){
     const check=await context.request.get(url+"/api/chat/conversations",{maxRedirects:0});
     if(!check.ok())throw Error("Session rejected");
     const page=await context.newPage();
     await page.goto(url+"/app",{waitUntil:"domcontentloaded"});
     await page.locator("textarea:visible").waitFor();
     console.log("Web Workspace authenticated");
     page.on("close",()=>{if(browser)browser.close().catch(()=>{})});
    }
   }
  }
  if(mode!=="web" && (!link || desktop)){
   if(!desktop){
    const profile=fs.mkdtempSync(path.join(os.tmpdir(),"orba23-"));
    const id=require("node:crypto").randomBytes(32).toString("hex");
    const proof=require("node:crypto").randomBytes(32).toString("hex");
    const ready=new Promise((resolve,reject)=>{
     listener=require("node:net").createServer(socket=>{
      socket.on("error",fail);
      const lines=createInterface({input:socket});
      lines.on("line",line=>{
       if(!link && line===proof){link=socket;listener.close();socket.write(value+"\n")}
       else if(link===socket && line==="owner-ready")resolve();
       else socket.destroy();
      });
     });
     listener.on("error",reject);
    });
    await new Promise(resolve=>listener.listen("\\\\.\\pipe\\orba-"+id,resolve));
    desktop=spawn(path.join(__dirname,"./Desktop/orba.exe"),["--user-data-dir="+profile],{
      env:{...process.env,ORBA_OWNER_PIPE:"1",ORBA_OWNER_PREVIEW_SHA256:pin.fingerprint256,ORBA_PIPE_ID:id,ORBA_PIPE_PROOF:proof,ORBA_DESKTOP_BACKEND:url},stdio:["pipe","pipe","ignore"]});
    desktop.once("error",fail);
    desktop.once("exit",()=>{desktop=null;if(!link)fail();else if(!browser)stop()});
    await ready;
    console.log("Desktop authenticated");
   }else link.write(value+"\n");
  }
  clearTimeout(deadline);
  console.log("Private session active. Ctrl+C ends testing.");
  if(smoke){setTimeout(()=>stop(),6000);return}
 }
})().catch(fail);

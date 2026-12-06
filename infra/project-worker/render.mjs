import { chromium } from "playwright";
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { realpath, stat, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";

const workspace = "/workspace/";
const mime = new Map(Object.entries({
  ".html":"text/html; charset=utf-8", ".css":"text/css; charset=utf-8", ".js":"text/javascript; charset=utf-8",
  ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".webp":"image/webp", ".svg":"image/svg+xml",
  ".woff2":"font/woff2", ".json":"application/json", ".gif":"image/gif", ".mjs":"text/javascript; charset=utf-8",
}));
const server = createServer(async (req,res)=>{
  try {
    if (req.method !== "GET") throw new Error();
    const relative = decodeURIComponent(new URL(req.url,"http://127.0.0.1").pathname).slice(1);
    const file = await realpath(resolve(workspace,relative));
    const type = mime.get(extname(file).toLowerCase());
    if (!file.startsWith(workspace) || !(await stat(file)).isFile() || !type) throw new Error();
    res.writeHead(200,{
      "Content-Type":type,
      "X-Content-Type-Options":"nosniff",
      "Content-Security-Policy":"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' http://127.0.0.1:*; style-src 'unsafe-inline' http://127.0.0.1:*; img-src data: http://127.0.0.1:*; font-src http://127.0.0.1:*; connect-src 'none'; form-action 'none'; base-uri 'none'",
    });
    createReadStream(file).on("error",()=>res.destroy()).pipe(res);
  } catch {res.writeHead(404).end();}
});
await new Promise((ok,reject)=>server.once("error",reject).listen(0,"127.0.0.1",ok));
const origin = "http://127.0.0.1:"+server.address().port;
let browser;
let stage="launch";
let activeWidth=0;
const started=performance.now();
function deadline(thunk,ms) {
  let timer;
  return Promise.race([
    Promise.resolve().then(thunk),
    new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("Stage deadline")),ms);}),
  ]).finally(()=>clearTimeout(timer));
}
try {
  browser = await chromium.launch({
    executablePath:"/usr/local/lib/orba-review/headless-shell/chrome-headless-shell",
    chromiumSandbox:false,
    args:["--disable-dev-shm-usage","--disable-background-networking","--disable-extensions","--disable-gpu"],
    timeout:8000,
  });
  const observations=[];
  const entry = process.argv[2].split("/").map(encodeURIComponent).join("/");
  for (const [width,height] of [[1440,1000],[768,1000],[390,844]]) {
    activeWidth=width;
    stage="context";
    const context = await deadline(()=>browser.newContext({viewport:{width,height},serviceWorkers:"block",acceptDownloads:false}),2500);
    {
      await context.route("**/*",route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      stage="page";
      let page = await deadline(()=>context.newPage(),2500);
      stage="navigation";
      const navigate = () => page.goto(origin+"/"+entry+"?viewport="+width,{waitUntil:"load",timeout:4500});
      let response;
      let navigationRetries = 0;
      try { response=await navigate(); }
      catch (error) {
        if (!(error instanceof Error) || !error.message.includes("net::ERR_ABORTED")) throw error;
        navigationRetries++;
        await deadline(()=>page.close(),1500);
        page=await deadline(()=>context.newPage(),2500);
        response=await navigate();
      }
      if (!response?.ok()) throw Error("Preview entry did not render");
      // Read layout in a separate JS world. Project scripts cannot redefine the
      // DOM measurement methods used by these checks.
      stage="layout";
      const cdp = await deadline(()=>context.newCDPSession(page),1500);
      const {frameTree} = await cdp.send("Page.getFrameTree");
      const {executionContextId} = await cdp.send("Page.createIsolatedWorld", {
        frameId:frameTree.frame.id,worldName:"orba-layout-inspection",
      });
      const {result,exceptionDetails} = await deadline(()=>cdp.send("Runtime.evaluate", {
        contextId:executionContextId,awaitPromise:true,returnByValue:true,
        expression:`(async () => {
          await Promise.race([document.fonts.ready,new Promise(resolve=>setTimeout(resolve,1500))]);
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          const visible = node => {
            const rect=node.getBoundingClientRect(), style=getComputedStyle(node);
            return rect.width>0 && rect.height>0 && style.visibility==="visible" && style.display!=="none" && style.opacity!=="0";
          };
          const headings=Array.from(document.querySelectorAll("h1,h2,h3")).filter(visible);
          const primary=headings.find(node=>node.tagName==="H1");
          const visibleImages=Array.from(document.images).filter(visible);
          const hero=primary?.closest("[data-hero], section, header, main, [role=main]") ?? document.body;
          const cta=Array.from(hero.querySelectorAll("a[href], button, [role=button]"))
            .find(node=>{
              if (!visible(node) || node.closest("nav") || node.matches(":disabled, [aria-disabled=true]")) return false;
              const r=node.getBoundingClientRect();
              return r.top>=0 && r.bottom<=innerHeight && r.left>=0 && r.right<=innerWidth && r.width>=40 && r.height>=32;
            });
          const unresolvedStyles=Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
            .some(link=>!link.disabled && !link.sheet);
          const outside = rect => rect.left < -2 || rect.right > innerWidth+2;
          const clippedHeadings=headings.filter(node=>outside(node.getBoundingClientRect()) ||
            ((getComputedStyle(node).overflowX==="hidden" || getComputedStyle(node).overflowY==="hidden") &&
              (node.scrollHeight>node.clientHeight+2 || node.scrollWidth>node.clientWidth+2))).length;
          const menus=Array.from(document.querySelectorAll("header nav a[href], nav a[href], header button")).filter(visible);
          const usableNavigation=menus.some(node=>{const r=node.getBoundingClientRect();return !outside(r) && r.width>=24 && r.height>=20;});
          const visiblePhotoPaths=visibleImages.filter(image=>image.complete && image.naturalWidth>=240 &&
            image.naturalHeight>=160 && image.getBoundingClientRect().width>=100 && image.getBoundingClientRect().height>=80)
            .map(image=>new URL(image.currentSrc).pathname).filter(path=>/^\\/(?:assets\\/)?orba-image-[0-9a-f]{64}\\.webp$/.test(path)).slice(0,32);
          return {
            horizontalOverflow:document.documentElement.scrollWidth>innerWidth+2,
            hasVisibleHeading:!!primary,
            brokenImages:visibleImages.filter(image=>image.complete && !image.naturalWidth).length,
            fontsReady:!unresolvedStyles && document.fonts.status==="loaded" && !Array.from(document.fonts).some(font=>font.status==="error"),
            clippedHeadings,primaryActionVisible:!!cta,usableNavigation,visiblePhotoPaths,
          };
        })()`,
      }),3000);
      await deadline(()=>cdp.detach(),1000);
      if(exceptionDetails || !result.value) throw Error("Layout inspection failed");
      observations.push({width,navigationRetries,...result.value});
      stage="screenshot";
      await page.screenshot({path:`/result/${width}.jpg`,type:"jpeg",quality:70,animations:"disabled",timeout:4500});
    }
  }
  stage="record";
  await writeFile("/result/layout.json",JSON.stringify(observations),{flag:"wx",mode:0o600});
} catch (error) {
  const category=error instanceof Error && error.message.includes("net::ERR_ABORTED")
    ? "navigation_aborted" : error instanceof Error && /timeout|deadline/i.test(error.message) ? "stage_timeout" : "stage_error";
  console.error(JSON.stringify({stage,width:activeWidth,category,elapsedMs:Math.round(performance.now()-started)}));
  process.exitCode=1;
} finally {
  try {
    if (browser) await deadline(()=>browser.close(),2200);
  } catch {
    console.error(JSON.stringify({stage:"shutdown",category:"stage_timeout",elapsedMs:Math.round(performance.now()-started)}));
    process.exitCode=1;
  } finally {server.closeAllConnections();server.close();}
  // Leaving the Bubblewrap PID namespace terminates any remaining children.
  process.exit(process.exitCode ?? 0);
}

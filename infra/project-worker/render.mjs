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
try {
  browser = await chromium.launch({
    executablePath:"/usr/local/lib/orba-review/chromium/chrome",
    chromiumSandbox:false,
    args:["--disable-dev-shm-usage","--disable-background-networking","--disable-extensions","--no-zygote"],
    timeout:8000,
  });
  const observations=[];
  const entry = process.argv[2].split("/").map(encodeURIComponent).join("/");
  for (const [width,height] of [[1440,1000],[768,1000],[390,844]]) {
    const context = await browser.newContext({viewport:{width,height},serviceWorkers:"block",acceptDownloads:false});
    try {
      await context.route("**/*",route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      let page = await context.newPage();
      const navigate = () => page.goto(origin+"/"+entry+"?viewport="+width,{waitUntil:"load",timeout:4500});
      let response;
      try { response=await navigate(); }
      catch (error) {
        if (!(error instanceof Error) || !error.message.includes("net::ERR_ABORTED")) throw error;
        await page.close();
        page=await context.newPage();
        response=await navigate();
      }
      if (!response?.ok()) throw Error("Preview entry did not render");
      await page.evaluate(async () => {await document.fonts.ready;});
      const layout = await page.evaluate(() => ({
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 2,
        hasVisibleHeading: Array.from(document.querySelectorAll("h1")).some(node => node.getClientRects().length > 0),
        visiblePhotoPaths: Array.from(document.images)
          .filter(image => image.complete && image.naturalWidth >= 240 && image.naturalHeight >= 160 &&
            image.getBoundingClientRect().width >= 100 && image.getBoundingClientRect().height >= 80 &&
            getComputedStyle(image).visibility === "visible")
          .map(image => new URL(image.currentSrc).pathname)
          .filter(path => /^\/orba-image-[0-9a-f]{64}\.webp$/.test(path))
          .slice(0,32),
      }));
      observations.push({width,...layout});
      await page.screenshot({path:`/result/${width}.jpg`,type:"jpeg",quality:70,animations:"disabled",timeout:4500});
    } finally {await context.close();}
  }
  await writeFile("/result/layout.json",JSON.stringify(observations),{flag:"wx",mode:0o600});
} finally {
  let timer;
  try {
    await Promise.race([browser?.close(),new Promise(resolve=>{timer=setTimeout(resolve,1500);})]);
  } finally {clearTimeout(timer);server.closeAllConnections();server.close();}
}

// Run only over the owner's SSH stdio channel. Never print tokens to a terminal.
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { lstatSync, readFileSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { signSessionToken } from "../../apps/web/src/lib/auth/session.ts";

if (process.stdout.isTTY || !process.env.SSH_CONNECTION) process.exit(1);
process.umask(0o077);
const pilot = join(homedir(), ".local/share/orbaagent-muse/pilot");
const dispatch = join(pilot, "../dispatch23");
const secret = randomBytes(32).toString("hex");
const origin = "http://127.0.0.1:41731";
const tenantId = "internal-orba", userId = "engineering";
const env = {
  HOME: homedir(), PATH: process.env.PATH, NEXT_TELEMETRY_DISABLED: "1",
  ORBA_AUTH_MODE: "required", ORBA_SESSION_SECRET: secret,
  ORBA_MUSE_SELECTOR: "true", ORBA_INTERNAL_MUSE_CODE: "true",
  ORBA_MUSE_USER: userId, ORBA_MUSE_TENANT: tenantId,
  ALLOWED_ORIGINS: origin, ORBA_CHAT_RUNS_DB_FILE: join(pilot,"runs.sqlite"),
};
if (existsSync(join(dispatch,"approved"))) {
  const key = join(dispatch,"signing-key");
  const s = lstatSync(key);
  if (!s.isFile() || s.size !== 32 || (s.mode & 0o077)) throw Error("Unsafe dispatch key");
  Object.assign(env, {
    ORBA_PROJECT_WORKER_IMPORT_ENABLED: "true",
    ORBA_PROJECT_IMPORT_MAX_BYTES: "1048576", ORBA_PROJECT_IMPORT_QUOTA_BYTES: "16777216",
    ORBA_PROJECT_WORKER_ENABLED: "true", ORBA_PROJECT_WORKER_TENANT: tenantId,
    ORBA_PROJECT_WORKER_USER: userId, ORBA_PROJECT_WORKER_KEY_FILE: key,
    ORBA_PROJECT_WORKER_SSH_CONFIG_FILE: join(dispatch,"config"),
    ORBA_PROJECT_WORKER_STATE_DB: join(dispatch,"projects.sqlite"),
  });
  if (existsSync(join(dispatch,"review-approved"))) {
    env.ORBA_PROJECT_REVIEW_SSH_CONFIG_FILE = env.ORBA_PROJECT_WORKER_SSH_CONFIG_FILE;
    env.ORBA_PROJECT_VISUAL_REVIEW_ENABLED = "true";
  }
  if (existsSync(join(dispatch,"preview-origin"))) {
    const host = readFileSync(join(dispatch,"preview-origin"),"utf8").trim();
    const url = new URL(host);
    const gateway = join(dispatch,"gateway-key");
    const stat = lstatSync(gateway);
    if (url.protocol !== "https:" || url.origin !== host ||
        !stat.isFile() || (stat.mode & 0o077) || stat.size > 66 ||
        !/^[a-f0-9]{64}$/.test(readFileSync(gateway,"utf8").trim())) {
      throw Error("Invalid private preview settings");
    }
    env.ORBA_PROJECT_PREVIEW_ORIGIN = host;
    env.ORBA_PREVIEW_GATEWAY_KEY_FILE = gateway;
  }
}
const child = spawn("node_modules/.bin/next", ["dev","-H","127.0.0.1","-p","41731"], {
  cwd: join(import.meta.dirname,"../../apps/web"), env, detached:true, stdio:"ignore",
});
function stop() {
  try { process.kill(-child.pid,"SIGTERM"); } catch {}
  process.exit();
}
child.once("exit",stop);
for (const event of ["SIGTERM","SIGHUP","SIGINT"]) process.once(event,stop);
process.stdin.resume();
process.stdin.once("end",stop);
process.stdout.on("error",stop);
setTimeout(stop, 4*3600_000);
const disabled = () => existsSync(join(pilot,"revoked"));
setInterval(()=>{if(disabled()) stop()}, 3000);
let ready = false;
for (let i=0;i<60;i++) {
  await sleep(500);
  try {
    const response = await fetch(origin+"/api/chat/conversations",{redirect:"error", signal:AbortSignal.timeout(8000)});
    if (response.status === 401) { ready=true; break; }
    if (response.status !== 503) break;
  } catch {}
}
if (!ready || disabled()) stop();
function renew() {
  const expiresAt = Math.floor(Date.now()/1000)+900;
  const token = signSessionToken(secret,{tenantId,userId,expiresAt});
  process.stdout.write(token+"\n");
}
renew();
setInterval(renew,600_000);

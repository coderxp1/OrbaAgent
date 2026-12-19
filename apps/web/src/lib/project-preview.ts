import {createHmac, timingSafeEqual} from "node:crypto";
import {readFile} from "node:fs/promises";

function origin() {
  const configured = process.env.ORBA_PROJECT_PREVIEW_ORIGIN;
  if (!configured) return;
  const url = new URL(configured);
  if (url.protocol === "https:" && configured === url.origin) return configured;
}

async function sign(project: string, version: string, expiry: number) {
  const key = await readFile(process.env.ORBA_PROJECT_WORKER_KEY_FILE!);
  if (key.length < 32) throw new Error("Preview signing unavailable");
  return createHmac("sha256", key).update(JSON.stringify(["preview-v1", origin(), process.env.ORBA_PROJECT_WORKER_TENANT,
    process.env.ORBA_PROJECT_WORKER_USER, project, version, expiry])).digest();
}

export async function previewBase(request: Request, project: string, version: string) {
  const host = origin();
  if (!host || new URL(host).host === request.headers.get("host")) return null;
  const expiry = Date.now() + 5 * 60_000;
  const mac = await sign(project, version, expiry);
  return host + "/api/project-preview/" + [project, version, expiry + "-" + mac.toString("hex")].join("/") + "/";
}

export async function validPreview(request: Request, project: string, version: string, token: string) {
  const gatewayKeyPath = process.env.ORBA_PREVIEW_GATEWAY_KEY_FILE;
  const presented = request.headers.get("x-orba-preview-gateway");
  if (!gatewayKeyPath || !presented || !/^[a-f0-9]{64}$/.test(presented)) return false;
  const gatewayKey = (await readFile(gatewayKeyPath,"utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(gatewayKey) || !timingSafeEqual(Buffer.from(gatewayKey),Buffer.from(presented))) return false;
  const host = origin(), parts = /^(\d{13})-([a-f0-9]{64})$/.exec(token);
  if (!host || !parts ||
      process.env.ORBA_PROJECT_WORKER_ENABLED !== "true") return false;
  const expiry = Number(parts[1]);
  return expiry > Date.now() && expiry <= Date.now() + 300_000 &&
    timingSafeEqual(await sign(project, version, expiry), Buffer.from(parts[2]!, "hex"));
}

/**
 * Local HTTP harness server (workstream 05 e2e proof).
 *
 * Mounts the web app's REAL route handlers — the extension pairing
 * finish/redeem pair and the whole /api/device/* family the
 * extension talks to — on a plain node:http server bound to
 * 127.0.0.1, so the REAL extension client (OrbaApiClient over global
 * fetch) exercises them over the wire, byte for byte as it would
 * against staging.
 *
 * What is real here: the route handlers, the device store and grant
 * store (SQLite worker-state DB in a temp dir), the device channel
 * tracker, all token/PoP/result-signature crypto, and the audit
 * journal. What is NOT in this process: Next.js itself (routing is
 * this file's dispatch table instead of the app router) and
 * Supabase Auth — the pairing flow's session validation is faked at
 * the `@/lib/supabase/server` module boundary by the test file,
 * exactly as the app's own route tests
 * (apps/web/src/app/api/auth/extension/route.test.ts and
 * apps/web/src/app/api/device/routes.test.ts) fake it. A local
 * Supabase instance cannot run in this environment (no Docker, no
 * supabase CLI), which is the documented blocker for a full
 * `next start` proof; the OAuth leg remains staging-gated.
 */

import { createServer, type Server } from "node:http";

import { GET as finishGET } from "../../web/src/app/api/auth/extension/finish/route";
import { POST as redeemPOST } from "../../web/src/app/api/auth/extension/redeem/route";
import { GET as channelGET, POST as channelPOST } from "../../web/src/app/api/device/channel/route";
import { GET as channelPollGET } from "../../web/src/app/api/device/channel/poll/route";
import { POST as channelResultsPOST } from "../../web/src/app/api/device/channel/results/route";
import { GET as meGET } from "../../web/src/app/api/device/me/route";
import {
  GET as permissionsGET,
  POST as permissionsPOST,
} from "../../web/src/app/api/device/permissions/route";
import { POST as refreshPOST } from "../../web/src/app/api/device/refresh/route";
import { POST as revokePOST } from "../../web/src/app/api/device/revoke/route";
import { GET as runsGET } from "../../web/src/app/api/device/runs/route";
import {
  getDeviceChannelTracker,
  type DeviceChannelTracker,
} from "../../web/src/lib/auth/device-channel";
import { getDeviceStore, type DeviceStore } from "../../web/src/lib/auth/device-store";

type Handler = (request: Request) => Promise<Response> | Response;

const ROUTES: ReadonlyArray<readonly [string, string, Handler]> = [
  ["GET", "/api/auth/extension/finish", finishGET],
  ["POST", "/api/auth/extension/redeem", redeemPOST],
  ["GET", "/api/device/channel", channelGET],
  ["POST", "/api/device/channel", channelPOST],
  ["GET", "/api/device/channel/poll", channelPollGET],
  ["POST", "/api/device/channel/results", channelResultsPOST],
  ["GET", "/api/device/me", meGET],
  ["GET", "/api/device/permissions", permissionsGET],
  ["POST", "/api/device/permissions", permissionsPOST],
  ["POST", "/api/device/refresh", refreshPOST],
  ["POST", "/api/device/revoke", revokePOST],
  ["GET", "/api/device/runs", runsGET],
];

export interface HarnessServer {
  baseUrl: string;
  /** The server-side device store the handlers share (same process). */
  store: DeviceStore;
  /** The server-side channel tracker (command issuance + outcomes). */
  tracker: DeviceChannelTracker;
  close(): Promise<void>;
}

export async function startHarnessServer(): Promise<HarnessServer> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const route = ROUTES.find(([m, p]) => m === req.method && p === url.pathname);
        if (!route) {
          res.writeHead(404, { "Content-Type": "text/plain" }).end("not found");
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks);
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (typeof value === "string") headers.set(name, value);
        }
        const request = new Request(url.toString(), {
          method: req.method,
          headers,
          ...(body.length > 0 ? { body } : {}),
        });
        const response = await route[2](request);
        const out = Buffer.from(await response.arrayBuffer());
        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value, name) => {
          responseHeaders[name] = value;
        });
        res.writeHead(response.status, responseHeaders).end(out);
      } catch {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("harness error");
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no server address");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const store = getDeviceStore();
  return {
    baseUrl,
    store,
    tracker: getDeviceChannelTracker(store),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Audit entries the server journaled for one device, oldest first. */
export function auditFor(store: DeviceStore, deviceId: string) {
  return store.listAudit({ deviceId });
}

/** Poll a predicate until it holds or the budget runs out. */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
  stepMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

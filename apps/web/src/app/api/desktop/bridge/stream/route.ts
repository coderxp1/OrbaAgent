import { authorize, resolveRequestIdentity, unauthorizedResponse } from "@/lib/auth/guard";
import {
  type BridgeFrame,
  deliverPendingBridgeTasks,
  getDesktopBridgeChannelHub,
} from "@/lib/desktop-bridge";
import { listDesktopDevices } from "@/lib/desktop-bridge-store";

/**
 * GET /api/desktop/bridge/stream — the durable task stream
 * (COMPUTER-USE-DESIGN.md §2). Server-sent events in exactly
 * the framing the desktop client's transport parses
 * (`data: {json}` blocks separated by blank lines): task
 * frames, stop/revoke frames, and heartbeat pings. On open,
 * every deliverable task of the account's registered desktops
 * is (re)delivered from its first unresulted step — the client
 * has already reported its in-flight state by then.
 */

// The stream is long-lived by design; the client reconnects
// with its in-flight report when it drops.
export const maxDuration = 3600;

const streamHeaders = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  // Keep proxies from buffering or compressing streamed responses.
  "X-Accel-Buffering": "no",
  "Content-Encoding": "identity",
};

export async function GET(request: Request) {
  const { identity, mode } = await resolveRequestIdentity(request);
  const rejection = authorize(identity, mode, request);
  if (rejection) return rejection;
  if (!identity.authenticated) return unauthorizedResponse();
  const caller = { tenantId: identity.tenantId, userId: identity.userId };

  const hub = getDesktopBridgeChannelHub();
  const encoder = new TextEncoder();
  let unsubscribe: () => void = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (heartbeat) clearInterval(heartbeat);
    unsubscribe();
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (frame: BridgeFrame) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
        } catch {
          cleanup();
        }
      };
      unsubscribe = hub.subscribe(caller, {
        send,
        close: () => {
          cleanup();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        },
      });
      heartbeat = setInterval(() => send({ type: "ping" }), 20_000);
      heartbeat.unref?.();
      // Report precedes stream in the client's connect order, so
      // reconciliation has already happened: deliver what is
      // deliverable now.
      for (const device of listDesktopDevices(caller)) {
        if (device.revokedAt) continue;
        deliverPendingBridgeTasks(caller, device.deviceId, { hub });
      }
    },
    cancel() {
      cleanup();
    },
  });
  request.signal?.addEventListener("abort", cleanup);

  return new Response(stream, { headers: streamHeaders });
}

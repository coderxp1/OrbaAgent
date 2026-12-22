// Durable task channel between the backend and the local bridge
// (COMPUTER-USE-DESIGN.md §2). This is the client half of the
// /api/desktop/bridge/* contract the design requires from the core
// engine workstream; the transport is the existing authenticated
// per-origin main-process request client from backend.js — no new
// credential handling, no new auth.
//
// Offline discipline:
//  - channel down => no new tasks are accepted (tasks only ever
//    arrive over the stream) and a running task parks at its next
//    step boundary (bridge.js checks isOnline() between steps);
//  - results and acks that cannot be delivered are already in the
//    local journal, whose outbox syncs them when the channel returns;
//  - on (re)connect the bridge reports its in-flight task state
//    BEFORE the stream opens, so a resumed run cannot re-issue a
//    completed side effect;
//  - the global stop never travels through here: stop is local-first
//    and this module only offers a best-effort notification.
const ROUTES = {
  report: "/api/desktop/bridge/report",
  stream: "/api/desktop/bridge/stream",
  ack: "/api/desktop/bridge/ack",
  result: "/api/desktop/bridge/result",
  journal: "/api/desktop/bridge/journal",
  stop: "/api/desktop/bridge/stop",
};

function createChannel(options) {
  const transport = options?.transport;
  if (typeof transport !== "function") throw new Error("Bridge channel requires a transport.");
  const journal = options.journal;
  const deviceId = options.deviceId ?? null;
  const onTask = typeof options.onTask === "function" ? options.onTask : async () => {};
  const onRemoteStop = typeof options.onRemoteStop === "function" ? options.onRemoteStop : () => {};
  const onRevoke = typeof options.onRevoke === "function" ? options.onRevoke : () => {};
  const getInFlight = typeof options.getInFlight === "function" ? options.getInFlight : () => [];
  const schedule =
    typeof options.schedule === "function"
      ? options.schedule
      : (fn, ms) => {
          const t = setTimeout(fn, ms);
          t.unref?.();
          return t;
        };
  const unschedule =
    typeof options.unschedule === "function"
      ? options.unschedule
      : (handle) => clearTimeout(handle);

  let state = "offline"; // offline | connecting | online
  let started = false;
  let reconnectHandle = null;
  let backoffMs = 1000;
  let streamAbort = null;

  function isOnline() {
    return state === "online";
  }
  function getState() {
    return state;
  }

  async function post(route, body) {
    return transport(route, body, undefined, "POST");
  }

  async function syncJournal() {
    if (!journal) return 0;
    const pending = journal.pendingSync(deviceId);
    if (!pending.length) return 0;
    await post(ROUTES.journal, { deviceId, entries: pending });
    journal.markSynced(pending[pending.length - 1].seq);
    return pending.length;
  }

  async function ack(taskId, stepIndex, status) {
    try {
      await post(ROUTES.ack, { deviceId, taskId, stepIndex, status });
      return true;
    } catch {
      journal?.append({
        kind: "ack",
        taskId,
        stepIndex,
        outcome: "undelivered",
        summary: "Acknowledgement could not be delivered; it will sync with the journal.",
      });
      return false;
    }
  }

  async function deliverResult(payload) {
    try {
      await post(ROUTES.result, { deviceId, ...payload });
      syncJournal().catch(() => {});
      return true;
    } catch {
      // The verb outcome is already journaled by the dispatcher; the
      // outbox carries it on reconnect. Nothing is reported as
      // delivered that was not.
      return false;
    }
  }

  async function notifyStop(info) {
    try {
      await post(ROUTES.stop, { deviceId, ...info });
      return true;
    } catch {
      return false;
    }
  }

  function handleFrame(frame) {
    if (!frame || typeof frame !== "object") return;
    if (frame.type === "task" && frame.task && typeof frame.task === "object") {
      // Fire and forget: runTask journals its own progress and never
      // throws back into the stream handler.
      Promise.resolve(onTask(frame.task)).catch(() => {});
    } else if (frame.type === "revoke" && typeof frame.taskId === "string") {
      onRevoke(frame.taskId);
    } else if (frame.type === "stop") {
      onRemoteStop(typeof frame.taskId === "string" ? frame.taskId : null);
    }
    // 'ping' and unknown frames need no action.
  }

  async function connectOnce() {
    if (state === "online") return true;
    state = "connecting";
    try {
      // Report first, accept work second — the ordering is the
      // duplicate-execution guard for resumed runs.
      await post(ROUTES.report, { deviceId, inFlight: getInFlight() });
      await syncJournal().catch(() => {});
    } catch {
      state = "offline";
      throw new Error("Bridge channel is unreachable.");
    }
    state = "online";
    backoffMs = 1000;
    const stream = transport(ROUTES.stream, null, handleFrame, "GET");
    streamAbort = stream;
    Promise.resolve(stream).then(
      () => {
        if (state === "online") {
          state = "offline";
          queueReconnect();
        }
      },
      () => {
        if (state === "online") {
          state = "offline";
          queueReconnect();
        }
      },
    );
    return true;
  }

  function queueReconnect() {
    if (!started || reconnectHandle) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, 30000);
    reconnectHandle = schedule(() => {
      reconnectHandle = null;
      connectOnce().catch(() => queueReconnect());
    }, delay);
  }

  function start() {
    if (started) return;
    started = true;
    connectOnce().catch(() => queueReconnect());
  }

  function stop() {
    started = false;
    if (reconnectHandle) {
      unschedule(reconnectHandle);
      reconnectHandle = null;
    }
    state = "offline";
  }

  return {
    start,
    stop,
    connectOnce,
    isOnline,
    getState,
    ack,
    deliverResult,
    notifyStop,
    syncJournal,
    handleFrame,
    ROUTES,
  };
}

module.exports = { createChannel };

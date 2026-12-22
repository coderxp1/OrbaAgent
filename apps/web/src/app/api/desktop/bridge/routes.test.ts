import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRequestIdentity } from "@/lib/auth/guard";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as ackPOST } from "./ack/route";
import { POST as revokeDevicePOST } from "./devices/revoke/route";
import { POST as journalPOST } from "./journal/route";
import { POST as reportPOST } from "./report/route";
import { POST as resultPOST } from "./result/route";
import { POST as stopPOST } from "./stop/route";
import { GET as streamGET } from "./stream/route";
import { POST as tasksPOST } from "./tasks/route";
import { POST as taskStopPOST } from "./tasks/stop/route";

vi.mock("@/lib/auth/guard", () => ({
  authorize: () => null,
  resolveRequestIdentity: vi.fn(),
}));

/**
 * Route-level tests for /api/desktop/bridge/* (core engine
 * slice 5): the handlers are thin adapters over the bridge
 * service, exercised here through the real Request/Response
 * surface with the guard mocked to one account (the pattern of
 * the chat permissions route tests). The service-level rules
 * live in lib/desktop-bridge.test.ts.
 */

const account = {
  authenticated: true,
  source: "supabase",
  tenantId: "tenant-routes",
  userId: "user-routes",
  role: "user",
} as const;

let dir: string;
let previousDb: string | undefined;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-bridge-routes-"));
  previousDb = process.env.ORBA_PROJECT_WORKER_STATE_DB;
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
  vi.mocked(resolveRequestIdentity).mockResolvedValue({ identity: account, mode: "required" });
});

afterAll(() => {
  if (previousDb === undefined) delete process.env.ORBA_PROJECT_WORKER_STATE_DB;
  else process.env.ORBA_PROJECT_WORKER_STATE_DB = previousDb;
  rmSync(dir, { recursive: true, force: true });
});

function post(path: string, body: Record<string, unknown>): Request {
  return new Request(`https://example.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const deviceId = "dev-routes";
let taskId = "";

describe("/api/desktop/bridge channel routes", () => {
  it("report registers the device; ack before registration is refused at the gate", async () => {
    const early = await ackPOST(
      post("/api/desktop/bridge/ack", { deviceId: "dev-unregistered", taskId: "x", stepIndex: 0 }),
    );
    expect(early.status).toBe(403);

    const res = await reportPOST(
      post("/api/desktop/bridge/report", { deviceId, inFlight: [] }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { accepted: boolean; registered: boolean };
    expect(body.accepted).toBe(true);
    expect(body.registered).toBe(true);
  });

  it("task creation needs a connected desktop; with one reported it creates and returns the token once", async () => {
    const noDevice = await tasksPOST(
      post("/api/desktop/bridge/tasks", {
        deviceId: "dev-absent",
        conversationId: "session_routes",
        profile: "max",
        summary: "Look at the fixture app",
        steps: [{ verb: "bridge.window.list", args: {} }],
      }),
    );
    expect(noDevice.status).toBe(409);
    const noDeviceBody = (await noDevice.json()) as { code: string };
    expect(noDeviceBody.code).toBe("needs_authorization");

    const created = await tasksPOST(
      post("/api/desktop/bridge/tasks", {
        deviceId,
        conversationId: "session_routes",
        profile: "max",
        summary: "Look at the fixture app",
        steps: [
          { verb: "bridge.window.list", args: {} },
          { verb: "bridge.display.list", args: {} },
        ],
      }),
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      task: { taskId: string; status: string };
      taskToken: string;
    };
    expect(createdBody.taskToken).toMatch(/^dbt_/);
    taskId = createdBody.task.taskId;
  });

  it("the stream delivers the pending task as an SSE task frame", async () => {
    const res = await streamGET(
      new Request("https://example.test/api/desktop/bridge/stream", { method: "GET" }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain("data: ");
    expect(text).toContain('"type":"task"');
    expect(text).toContain(taskId);
    await reader.cancel();
  });

  it("ack and result flow through the routes; a duplicate result is answered from the journal", async () => {
    const ack = await ackPOST(
      post("/api/desktop/bridge/ack", { deviceId, taskId, stepIndex: 0, status: "started" }),
    );
    expect(ack.status).toBe(200);

    const payload = {
      deviceId,
      taskId,
      stepIndex: 0,
      idempotencyKey: "route-step-0",
      outcome: "success",
      summary: "2 window(s) open",
      data: { windows: [] },
    };
    const first = await resultPOST(post("/api/desktop/bridge/result", payload));
    expect(first.status).toBe(200);
    expect(((await first.json()) as { duplicate: boolean }).duplicate).toBe(false);
    const second = await resultPOST(post("/api/desktop/bridge/result", payload));
    expect(second.status).toBe(200);
    expect(((await second.json()) as { duplicate: boolean }).duplicate).toBe(true);

    const unknown = await resultPOST(
      post("/api/desktop/bridge/result", { ...payload, taskId: "dbtask_nope", stepIndex: 0 }),
    );
    expect(unknown.status).toBe(409);
    expect(((await unknown.json()) as { code: string }).code).toBe("unknown-task");
  });

  it("journal sync dedupes by client sequence", async () => {
    const entries = [
      { seq: 1, kind: "verb", verb: "bridge.window.list", outcome: "success", summary: "ok" },
    ];
    const first = await journalPOST(post("/api/desktop/bridge/journal", { deviceId, entries }));
    expect(((await first.json()) as { accepted: number }).accepted).toBe(1);
    const second = await journalPOST(post("/api/desktop/bridge/journal", { deviceId, entries }));
    const body = (await second.json()) as { accepted: number; duplicates: number };
    expect(body.accepted).toBe(0);
    expect(body.duplicates).toBe(1);
  });

  it("a server stop through the route ends the task; later results are refused", async () => {
    const stopped = await taskStopPOST(post("/api/desktop/bridge/tasks/stop", { taskId }));
    expect(stopped.status).toBe(200);
    expect(((await stopped.json()) as { task: { status: string } }).task.status).toBe("stopped");

    const late = await resultPOST(
      post("/api/desktop/bridge/result", {
        deviceId,
        taskId,
        stepIndex: 1,
        outcome: "success",
        summary: "too late",
      }),
    );
    expect(late.status).toBe(409);
    expect(((await late.json()) as { code: string }).code).toBe("task-stopped");
  });

  it("the client's stop notification is accepted for its remaining tasks", async () => {
    const res = await stopPOST(
      post("/api/desktop/bridge/stop", { deviceId, taskId: null, source: "tray", panic: false }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { stopped: string[] }).stopped).toEqual([]);
  });

  it("revoking the device closes the gate: a later report is refused", async () => {
    const revoked = await revokeDevicePOST(
      post("/api/desktop/bridge/devices/revoke", { deviceId }),
    );
    expect(revoked.status).toBe(200);
    const report = await reportPOST(
      post("/api/desktop/bridge/report", { deviceId, inFlight: [] }),
    );
    expect(report.status).toBe(403);
    expect(((await report.json()) as { code: string }).code).toBe("device-revoked");
  });
});

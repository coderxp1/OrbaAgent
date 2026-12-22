import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as auditRead from "./audit-read";
import {
  type AuditEvent,
  type ConnectorExecutionSnapshot,
  auditLocationCompleteness,
  queryAuditEvents,
  queryAuditEventsAsync,
} from "./audit-read";
import * as capabilityRouterStore from "./capability-router-store";
import { recordConnectorJobRunLink } from "./connector-run-links";
import * as connectorRunLinks from "./connector-run-links";
import * as delegationStore from "./delegation-store";
import { connectorOwner } from "./managed-apps";

vi.mock("./supabase/server", () => ({
  connectorDataClient: vi.fn(() => {
    throw new Error("Supabase is not configured in this test.");
  }),
  supabaseAdminClient: vi.fn(),
}));

const A = { tenantId: "tenant-a", userId: "user-a" };
const B = { tenantId: "tenant-b", userId: "user-b" };

let dir: string;

function createDb(file: string, schema: string, seed: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(file);
  try {
    db.exec(schema);
    seed(db);
  } finally {
    db.close();
  }
}

const WORKER_SCHEMA = `
CREATE TABLE permission_requests (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL, tool TEXT NOT NULL, summary TEXT NOT NULL,
  summary_hash TEXT NOT NULL, status TEXT NOT NULL, decision TEXT,
  consumed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, decided_at INTEGER,
  payload_json TEXT, run_id TEXT, dispatch_status TEXT, dispatch_outcome TEXT,
  dispatch_at INTEGER, core_key TEXT
);
CREATE TABLE tool_policies (
  tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, tool TEXT NOT NULL,
  mode TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id, tool)
);
CREATE TABLE task_grants (
  tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  run_id TEXT NOT NULL, tool TEXT NOT NULL, mode TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id, run_id, tool)
);
CREATE TABLE tool_call_outcomes (
  tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, tool TEXT NOT NULL,
  tool_call_id TEXT NOT NULL, summary_hash TEXT NOT NULL, outcome_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id, tool, tool_call_id)
);
CREATE TABLE delegations (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL, parent_run_id TEXT NOT NULL,
  caller_profile TEXT NOT NULL, target_profile TEXT NOT NULL,
  task_hash TEXT NOT NULL, task TEXT NOT NULL, status TEXT NOT NULL,
  result_text TEXT, assets TEXT NOT NULL DEFAULT '[]',
  tool_calls INTEGER NOT NULL DEFAULT 0, images INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER, error TEXT, created_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE TABLE router_decisions (
  decision_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL, run_id TEXT, profile TEXT NOT NULL,
  intent_json TEXT NOT NULL, candidates_json TEXT NOT NULL, filters_json TEXT NOT NULL,
  source_errors_json TEXT NOT NULL, outcome TEXT NOT NULL, chosen_method_id TEXT,
  reason TEXT, card_request_id TEXT, checkpoint_json TEXT,
  resumed_from_decision_id TEXT, created_at INTEGER NOT NULL
);`;

const CHAT_SCHEMA = `
CREATE TABLE chat_runs (
  run_id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, status TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  finished_at INTEGER, result_json TEXT, resume_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE run_traces (run_id TEXT PRIMARY KEY, trace TEXT NOT NULL, updated_at INTEGER NOT NULL);`;

const SKILLS_SCHEMA = `
CREATE TABLE skill_activations (
  tenant TEXT NOT NULL, owner TEXT NOT NULL, trace TEXT NOT NULL, run TEXT NOT NULL,
  skill TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, ownership TEXT NOT NULL,
  sha256 TEXT NOT NULL, phase TEXT NOT NULL, created INTEGER NOT NULL,
  PRIMARY KEY (tenant,owner,run,skill,phase)
);`;

const JOBS_SCHEMA = `
CREATE TABLE background_jobs (
  job_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  name TEXT NOT NULL, status TEXT NOT NULL, progress INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT, result_json TEXT, error TEXT, idempotency_key TEXT,
  server_instance TEXT NOT NULL, lease_owner TEXT, lease_expires_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  started_at INTEGER, finished_at INTEGER,
  location TEXT NOT NULL DEFAULT 'cloud', schedule_id TEXT, occurrence_epoch INTEGER
);
CREATE TABLE schedules (
  schedule_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  cron TEXT NOT NULL, timezone TEXT NOT NULL, job_kind TEXT NOT NULL,
  payload_ref TEXT NOT NULL, payload_json TEXT, location TEXT NOT NULL DEFAULT 'cloud',
  device_id TEXT, missed_policy TEXT NOT NULL DEFAULT 'skip',
  device_grace_ms INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE schedule_missed_occurrences (
  schedule_id TEXT NOT NULL, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  occurrence_epoch INTEGER NOT NULL, reason TEXT NOT NULL, recorded_at INTEGER NOT NULL,
  PRIMARY KEY (schedule_id, occurrence_epoch)
);`;

const LEGACY_JOBS_SCHEMA = `
CREATE TABLE background_jobs (
  job_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
  name TEXT NOT NULL, status TEXT NOT NULL, progress INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT, result_json TEXT, error TEXT, idempotency_key TEXT,
  server_instance TEXT NOT NULL, lease_owner TEXT, lease_expires_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  started_at INTEGER, finished_at INTEGER
);`;

function seedWorkerState(file: string) {
  createDb(file, WORKER_SCHEMA, (db) => {
    const req = db.prepare(
      `INSERT INTO permission_requests (id, tenant_id, user_id, conversation_id, tool, summary,
        summary_hash, status, decision, consumed, created_at, decided_at, run_id,
        dispatch_status, dispatch_outcome, dispatch_at, core_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    );
    req.run(
      "req-a1",
      A.tenantId,
      A.userId,
      "conv-a",
      "project_run_command",
      "Run rm -rf build",
      "hash-a1",
      "allowed",
      "allow_once",
      1100,
      1200,
      "run-a1",
      "executed",
      "removed build/",
      1300,
      "core-a1",
    );
    req.run(
      "req-a2",
      A.tenantId,
      A.userId,
      "conv-a",
      "project_patch_file",
      "Patch index.html",
      "hash-a2",
      "pending",
      null,
      3100,
      null,
      "run-a2",
      null,
      null,
      null,
      null,
    );
    req.run(
      "req-b1",
      B.tenantId,
      B.userId,
      "conv-b",
      "project_run_command",
      "Run ls",
      "hash-b1",
      "pending",
      null,
      1100,
      null,
      "run-b1",
      null,
      null,
      null,
      null,
    );
    db.prepare("INSERT INTO tool_policies VALUES (?, ?, ?, ?, ?)").run(
      A.tenantId,
      A.userId,
      "project_run_command",
      "ask",
      900,
    );
    db.prepare("INSERT INTO task_grants VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      A.tenantId,
      A.userId,
      "conv-a",
      "run-a1",
      "project_patch_file",
      "allow",
      1150,
      1150 + 86_400_000,
    );
    db.prepare("INSERT INTO tool_call_outcomes VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      A.tenantId,
      A.userId,
      "project_run_command",
      "call-1",
      "hash-a1",
      JSON.stringify({ status: "succeeded" }),
      1250,
    );
    db.prepare(
      `INSERT INTO delegations (id, tenant_id, user_id, conversation_id, parent_run_id,
        caller_profile, target_profile, task_hash, task, status, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "del-a1",
      A.tenantId,
      A.userId,
      "conv-a",
      "run-a1",
      "orba-light",
      "orba-video",
      "taskhash-a",
      "Make a video",
      "completed",
      1400,
      1500,
    );
    db.prepare(
      `INSERT INTO router_decisions (decision_id, tenant_id, user_id, conversation_id, run_id,
        profile, intent_json, candidates_json, filters_json, source_errors_json, outcome,
        chosen_method_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '[]', '[]', '[]', ?, ?, ?)`,
    ).run(
      "dec-a1",
      A.tenantId,
      A.userId,
      "conv-a",
      "run-a1",
      "orba-max",
      JSON.stringify({ summaryHash: "hash-a1", tool: "project_run_command" }),
      "routed",
      "bridge:project_run_command",
      1050,
    );
  });
}

function seedChatRuns(file: string) {
  createDb(file, CHAT_SCHEMA, (db) => {
    const run = db.prepare(
      `INSERT INTO chat_runs (run_id, trace_id, conversation_id, tenant_id, user_id, status,
        created_at, updated_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    run.run("run-a1", "trace-a1", "conv-a", A.tenantId, A.userId, "completed", 1000, 2000, 2000);
    run.run("run-a2", "trace-a2", "conv-a", A.tenantId, A.userId, "running", 3000, 3000, null);
    run.run("run-b1", "trace-b1", "conv-b", B.tenantId, B.userId, "completed", 1000, 2000, 2000);
    db.prepare("INSERT INTO run_traces VALUES (?, ?, ?)").run(
      "run-a1",
      JSON.stringify({ profile: "orba-max", tools: [] }),
      2000,
    );
  });
}

function seedSkills(file: string) {
  createDb(file, SKILLS_SCHEMA, (db) => {
    db.prepare("INSERT INTO skill_activations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      A.tenantId,
      A.userId,
      "trace-a1",
      "run-a1",
      "skill-1",
      "pdf-tools",
      2,
      "personal",
      "sha-a",
      "loaded",
      1600,
    );
    db.prepare("INSERT INTO skill_activations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      B.tenantId,
      B.userId,
      "trace-b1",
      "run-b1",
      "skill-1",
      "pdf-tools",
      2,
      "personal",
      "sha-a",
      "loaded",
      1600,
    );
  });
}

function seedJobs(file: string, legacy = false) {
  createDb(file, legacy ? LEGACY_JOBS_SCHEMA : JOBS_SCHEMA, (db) => {
    if (legacy) {
      db.prepare(
        `INSERT INTO background_jobs (job_id, tenant_id, user_id, name, status,
          server_instance, created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("job-old", A.tenantId, A.userId, "legacy-job", "COMPLETED", "srv", 1000, 2000, 2000);
      return;
    }
    const job = db.prepare(
      `INSERT INTO background_jobs (job_id, tenant_id, user_id, name, status, idempotency_key,
        server_instance, created_at, updated_at, finished_at, location, schedule_id, occurrence_epoch)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    job.run(
      "job-a1",
      A.tenantId,
      A.userId,
      "nightly-sync",
      "COMPLETED",
      "sched:sched-a:42",
      "srv",
      5000,
      6000,
      6000,
      "device:browser",
      "sched-a",
      42,
    );
    job.run(
      "job-a2",
      A.tenantId,
      A.userId,
      "plain-job",
      "QUEUED",
      null,
      "srv",
      7000,
      7000,
      null,
      "cloud",
      null,
      null,
    );
    job.run(
      "job-b1",
      B.tenantId,
      B.userId,
      "other-job",
      "COMPLETED",
      null,
      "srv",
      5000,
      6000,
      6000,
      "cloud",
      null,
      null,
    );
    db.prepare(
      `INSERT INTO schedules (schedule_id, tenant_id, user_id, cron, timezone, job_kind,
        payload_ref, location, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "sched-a",
      A.tenantId,
      A.userId,
      "0 9 * * *",
      "UTC",
      "nightly-sync",
      "ref-1",
      "device:browser",
      9000,
      4000,
      4000,
    );
    db.prepare("INSERT INTO schedule_missed_occurrences VALUES (?, ?, ?, ?, ?, ?)").run(
      "sched-a",
      A.tenantId,
      A.userId,
      41,
      "device_absent_beyond_grace",
      4500,
    );
  });
}

function stubProjectEnv() {
  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", join(dir, "worker-state.sqlite"));
  vi.stubEnv("ORBA_PROJECT_DB_FILE", join(dir, "projects.sqlite"));
  vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", "");
  vi.stubEnv("ORBA_JOBS_DB_FILE", "");
}

function seedAll(legacyJobs = false) {
  seedWorkerState(join(dir, "worker-state.sqlite"));
  seedChatRuns(join(dir, "orba-chat-runs.sqlite"));
  seedSkills(join(dir, "personal-skills.sqlite"));
  seedJobs(join(dir, "orba-background-jobs.sqlite"), legacyJobs);
  recordConnectorJobRunLink({
    jobId: "job-conn-1",
    ...A,
    conversationId: "conv-a",
    runId: "run-a1",
  });
}

function connectorSnapshots(): ConnectorExecutionSnapshot[] {
  return [
    {
      id: "exec-1",
      ownerKey: connectorOwner(A),
      toolkit: "gmail",
      operation: "GMAIL_FETCH_EMAILS",
      outcome: "succeeded",
      createdAt: new Date(1700).toISOString(),
      jobId: "job-conn-1",
    },
    {
      id: "exec-2",
      ownerKey: connectorOwner(A),
      toolkit: "gmail",
      operation: "GMAIL_LIST_LABELS",
      outcome: "failed",
      createdAt: new Date(1800).toISOString(),
      jobId: "job-conn-2",
    },
    {
      id: "exec-3",
      ownerKey: connectorOwner(B),
      toolkit: "gmail",
      operation: "GMAIL_FETCH_EMAILS",
      outcome: "succeeded",
      createdAt: new Date(1700).toISOString(),
      jobId: null,
    },
  ];
}

function hubSnapshots() {
  return {
    hubExecutions: [
      {
        id: "he-1",
        connectionId: "conn-1",
        tenantId: A.tenantId,
        userId: A.userId,
        tool: "create_video",
        argumentDigest: "dig-1",
        status: "succeeded",
        startedAt: 1900,
        finishedAt: 1950,
      },
      {
        id: "he-b",
        connectionId: "conn-1",
        tenantId: B.tenantId,
        userId: B.userId,
        tool: "create_video",
        status: "succeeded",
        startedAt: 1900,
        finishedAt: 1950,
      },
    ],
    hubAudit: [
      {
        id: "ha-1",
        tenantId: A.tenantId,
        userId: A.userId,
        connectionId: "conn-1",
        event: "tool_approved",
        details: { digest: "dig-2" },
        at: 950,
      },
    ],
  };
}

function bySource(events: AuditEvent[], source: string) {
  return events.filter((event) => event.sourceSystem === source);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-audit-read-"));
  stubProjectEnv();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("per-source projection", () => {
  it("projects every journal into the unified schema with source-faithful fields", () => {
    seedAll();
    const { events } = queryAuditEvents(
      { identity: A, limit: 500 },
      { ...hubSnapshots(), connectorExecutions: connectorSnapshots() },
    );

    const runs = bySource(events, "chat_runs");
    expect(runs.map((e) => e.action).sort()).toEqual([
      "run_finished",
      "run_started",
      "run_started",
    ]);
    const finished = runs.find((e) => e.action === "run_finished")!;
    expect(finished).toMatchObject({
      id: "chat_runs:run-a1:run_finished",
      ts: 2000,
      actor: "agent",
      subject: "orba-max",
      outcome: "completed",
      conversationId: "conv-a",
      runId: "run-a1",
    });
    // The run's text is content, never projected.
    expect(finished.summary).not.toContain("text");

    const perms = bySource(events, "permissions");
    const decided = perms.find((e) => e.action === "permission_decided")!;
    expect(decided).toMatchObject({
      ts: 1200,
      actor: "user",
      subject: "project_run_command",
      operationIdentity: "hash-a1",
      digest: "core-a1",
      outcome: "allow_once",
      runId: "run-a1",
    });
    expect(perms.find((e) => e.action === "permission_dispatched")).toMatchObject({
      ts: 1300,
      actor: "system",
      outcome: "executed",
    });
    expect(perms.find((e) => e.action === "policy_changed")).toMatchObject({
      actor: "user",
      outcome: "ask",
    });
    expect(perms.find((e) => e.action === "task_grant_created")).toMatchObject({
      runId: "run-a1",
      outcome: "allow",
    });
    expect(perms.find((e) => e.action === "tool_executed")).toMatchObject({
      operationIdentity: "hash-a1",
      outcome: "succeeded",
    });
    // The undecided request projects as requested only.
    expect(perms.filter((e) => e.sourceId === "req-a2").map((e) => e.action)).toEqual([
      "permission_requested",
    ]);

    const delegation = bySource(events, "delegations").find(
      (e) => e.action === "delegation_finished",
    )!;
    expect(delegation).toMatchObject({
      subject: "orba-video",
      operationIdentity: "taskhash-a",
      outcome: "completed",
      runId: "run-a1",
    });

    const router = bySource(events, "router");
    expect(router).toHaveLength(1);
    expect(router[0]).toMatchObject({
      action: "router_decision",
      actor: "system",
      operationIdentity: "hash-a1",
      outcome: "routed",
      subject: "bridge:project_run_command",
    });

    const skill = bySource(events, "skills");
    expect(skill).toHaveLength(1);
    expect(skill[0]).toMatchObject({
      action: "skill_activated",
      subject: "pdf-tools",
      digest: "sha-a",
      runId: "run-a1",
    });
    // The activation journal records no conversation; none is invented.
    expect(skill[0].conversationId).toBeUndefined();

    const hub = bySource(events, "mcp_hub");
    expect(hub.map((e) => e.action).sort()).toEqual(["hub_tool_approved", "hub_tool_executed"]);
    expect(hub.find((e) => e.action === "hub_tool_executed")).toMatchObject({
      digest: "dig-1",
      outcome: "succeeded",
      actor: "agent",
    });

    const jobs = bySource(events, "background_jobs");
    const jobFinished = jobs.find((e) => e.action === "job_finished" && e.sourceId === "job-a1")!;
    expect(jobFinished).toMatchObject({
      operationIdentity: "sched:sched-a:42",
      outcome: "COMPLETED",
    });
    const missed = jobs.find((e) => e.action === "job_missed")!;
    expect(missed).toMatchObject({
      operationIdentity: "sched:sched-a:41",
      outcome: "device_absent_beyond_grace",
    });
  });

  it("joins connector executions to runs only through a recorded link", () => {
    seedAll();
    const { events } = queryAuditEvents(
      { identity: A, limit: 500 },
      { connectorExecutions: connectorSnapshots() },
    );
    const connectors = bySource(events, "connectors");
    // exec-3 belongs to another owner and is never projected.
    expect(connectors.map((e) => e.sourceId).sort()).toEqual(["exec-1", "exec-2"]);
    const joined = connectors.find((e) => e.sourceId === "exec-1")!;
    expect(joined).toMatchObject({
      action: "connector_executed",
      runJoin: "present",
      runId: "run-a1",
      conversationId: "conv-a",
      outcome: "succeeded",
      subject: "GMAIL_FETCH_EMAILS",
    });
    const unjoined = connectors.find((e) => e.sourceId === "exec-2")!;
    expect(unjoined.runJoin).toBe("absent");
    expect(unjoined.runId).toBeUndefined();
    expect(unjoined.conversationId).toBeUndefined();
    // No arguments exist in the source; no digest is reconstructed.
    expect(joined.digest).toBeUndefined();
    expect(joined.operationIdentity).toBeUndefined();
  });
});

describe("location discipline", () => {
  it("reads location from the record and never infers it", () => {
    seedAll();
    const { events } = queryAuditEvents({ identity: A, limit: 500 });
    const locationOf = (source: string, action: string, sourceId?: string) =>
      events.find(
        (e) =>
          e.sourceSystem === source &&
          e.action === action &&
          (!sourceId || e.sourceId === sourceId),
      )?.location;
    // Recorded on the job row / schedule row, normalized.
    expect(locationOf("background_jobs", "job_finished", "job-a1")).toBe("browser");
    expect(locationOf("background_jobs", "job_created", "job-a2")).toBe("cloud");
    expect(locationOf("background_jobs", "job_missed")).toBe("browser");
    // Sources that record no location project as unknown — the
    // chat spine is NOT silently stamped "cloud".
    expect(locationOf("chat_runs", "run_finished")).toBe("unknown");
    expect(locationOf("permissions", "permission_decided")).toBe("unknown");
    expect(locationOf("router", "router_decision")).toBe("unknown");
    expect(locationOf("skills", "skill_activated")).toBe("unknown");
  });

  it("projects a pre-F4 jobs database (no location column) as unknown, not cloud", () => {
    seedAll(true);
    const { events } = queryAuditEvents({ identity: A, limit: 500 });
    const legacy = bySource(events, "background_jobs");
    expect(legacy.length).toBeGreaterThan(0);
    for (const event of legacy) expect(event.location).toBe("unknown");
  });

  it("reports per-source location completeness from the records", () => {
    seedAll();
    const report = auditLocationCompleteness(A, {
      ...hubSnapshots(),
      connectorExecutions: connectorSnapshots(),
    });
    const byName = new Map(report.map((entry) => [entry.sourceSystem, entry]));
    expect(byName.get("background_jobs")).toMatchObject({
      locationFieldRecorded: true,
      events: 4,
      withLocation: 4,
      withoutLocation: 0,
      locations: { browser: 3, cloud: 1 },
    });
    expect(byName.get("chat_runs")).toMatchObject({
      locationFieldRecorded: false,
      withLocation: 0,
    });
    expect(byName.get("chat_runs")!.withoutLocation).toBe(3);
    expect(byName.get("permissions")!.locationFieldRecorded).toBe(false);
    expect(byName.get("skills")!.locationFieldRecorded).toBe(false);
    expect(byName.get("mcp_hub")!.locationFieldRecorded).toBe(false);
    expect(byName.get("connectors")!.locationFieldRecorded).toBe(false);
    // The device surfaces record location at the source but have
    // no synced journal in this model yet; the report says so.
    expect(byName.get("browser_extension")).toMatchObject({
      available: false,
      locationFieldRecorded: true,
      events: 0,
    });
    expect(byName.get("desktop_bridge")).toMatchObject({
      available: false,
      locationFieldRecorded: true,
      events: 0,
    });
  });
});

describe("query surface", () => {
  it("filters by conversation, by run, by kind and by time window", () => {
    seedAll();
    const all = queryAuditEvents({ identity: A, limit: 500 }).events;
    const conv = queryAuditEvents({ identity: A, conversationId: "conv-a", limit: 500 }).events;
    expect(conv.length).toBeGreaterThan(0);
    expect(conv.every((e) => e.conversationId === "conv-a")).toBe(true);
    expect(conv.length).toBeLessThan(all.length);

    const run = queryAuditEvents({ identity: A, runId: "run-a1", limit: 500 }).events;
    expect(run.length).toBeGreaterThan(0);
    expect(run.every((e) => e.runId === "run-a1")).toBe(true);

    const kinds = queryAuditEvents({ identity: A, kinds: ["router_decision"], limit: 500 }).events;
    expect(kinds).toHaveLength(1);
    expect(kinds[0].action).toBe("router_decision");

    const window = queryAuditEvents({ identity: A, since: 1400, until: 1600, limit: 500 }).events;
    expect(window.length).toBeGreaterThan(0);
    expect(window.every((e) => e.ts >= 1400 && e.ts <= 1600)).toBe(true);
  });

  it("paginates deterministically through same-timestamp events without repeats", () => {
    seedAll();
    const full = queryAuditEvents({ identity: A, limit: 500 }).events;
    const paged: AuditEvent[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const result = queryAuditEvents({ identity: A, limit: 3, cursor });
      paged.push(...result.events);
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    expect(paged.map((e) => e.id)).toEqual(full.map((e) => e.id));
    expect(new Set(paged.map((e) => e.id)).size).toBe(paged.length);
  });

  it("scopes every query to the identity — another tenant's events never appear", () => {
    seedAll();
    const snapshots = { ...hubSnapshots(), connectorExecutions: connectorSnapshots() };
    for (const query of [
      { identity: A, limit: 500 },
      { identity: A, conversationId: "conv-b", limit: 500 },
      { identity: A, runId: "run-b1", limit: 500 },
      { identity: A, since: 0, until: Number.MAX_SAFE_INTEGER, limit: 500 },
    ]) {
      const { events } = queryAuditEvents(query, snapshots);
      expect(events.every((e) => e.tenantId === A.tenantId && e.userId === A.userId)).toBe(true);
      expect(events.map((e) => e.sourceId)).not.toContain("run-b1");
      expect(events.map((e) => e.sourceId)).not.toContain("req-b1");
    }
    // The conversation/run queries for B's ids return nothing for A.
    expect(queryAuditEvents({ identity: A, conversationId: "conv-b" }, snapshots).events).toEqual(
      [],
    );
    expect(queryAuditEvents({ identity: A, runId: "run-b1" }, snapshots).events).toEqual([]);
  });

  it("fetches connector executions through the async entry, and tolerates fetch failure", async () => {
    seedAll();
    const page = await queryAuditEventsAsync(
      { identity: A, limit: 500 },
      { fetchConnectorExecutions: async () => connectorSnapshots() },
    );
    expect(
      bySource(page.events, "connectors")
        .map((e) => e.sourceId)
        .sort(),
    ).toEqual(["exec-1", "exec-2"]);
    // The default fetcher hits the (mocked, throwing) Supabase
    // client and degrades to no connector events, never throws.
    const degraded = await queryAuditEventsAsync({ identity: A, limit: 500 });
    expect(bySource(degraded.events, "connectors")).toEqual([]);
    expect(degraded.events.length).toBeGreaterThan(0);
  });
});

describe("read-only contract", () => {
  function dumpDatabase(file: string): string {
    const db = new DatabaseSync(file);
    try {
      const tables = (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      const dump: Record<string, unknown[]> = {};
      for (const table of tables) {
        dump[table] = db.prepare(`SELECT * FROM "${table}"`).all();
      }
      return JSON.stringify(dump);
    } finally {
      db.close();
    }
  }

  it("exposes no mutating export and performs no writes (store spies + table dumps)", async () => {
    seedAll();
    const files = [
      join(dir, "worker-state.sqlite"),
      join(dir, "orba-chat-runs.sqlite"),
      join(dir, "personal-skills.sqlite"),
      join(dir, "orba-background-jobs.sqlite"),
    ];
    const before = files.map(dumpDatabase);

    const startSpy = vi.spyOn(delegationStore, "startDelegation");
    const finishSpy = vi.spyOn(delegationStore, "finishDelegation");
    const routerSpy = vi.spyOn(capabilityRouterStore, "recordRouterDecision");
    const linkSpy = vi.spyOn(connectorRunLinks, "recordConnectorJobRunLink");

    const snapshots = { ...hubSnapshots(), connectorExecutions: connectorSnapshots() };
    queryAuditEvents({ identity: A, limit: 500 }, snapshots);
    queryAuditEvents({ identity: A, conversationId: "conv-a", limit: 500 }, snapshots);
    auditLocationCompleteness(A, snapshots);
    await queryAuditEventsAsync(
      { identity: A, limit: 500 },
      { fetchConnectorExecutions: async () => connectorSnapshots() },
    );

    expect(startSpy).not.toHaveBeenCalled();
    expect(finishSpy).not.toHaveBeenCalled();
    expect(routerSpy).not.toHaveBeenCalled();
    expect(linkSpy).not.toHaveBeenCalled();
    expect(files.map(dumpDatabase)).toEqual(before);

    const exports_ = Object.keys(auditRead).sort();
    expect(exports_).toEqual(
      [
        "auditLocationCompleteness",
        "projectBackgroundJobRows",
        "projectChatRunRows",
        "projectConnectorExecutionRows",
        "projectDelegationRows",
        "projectHubRecords",
        "projectPermissionRows",
        "projectRouterDecisionRows",
        "projectSkillActivationRows",
        "queryAuditEvents",
        "queryAuditEventsAsync",
        "recordedLocation",
      ].sort(),
    );
    for (const name of exports_) {
      expect(name).not.toMatch(/^(create|insert|update|delete|set|write|remove)/i);
    }
    // The one record-prefixed export is the pure location
    // normalizer, not a writer.
    expect(exports_.filter((name) => /^record/i.test(name))).toEqual(["recordedLocation"]);
  });
});

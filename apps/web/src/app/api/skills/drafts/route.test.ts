import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRequestIdentity } from "@/lib/auth/guard";
import { skillsDatabasePath } from "@/lib/personal-skills";
import { assembleSkillDraft, reportRouteOutcome } from "@/lib/skill-creation";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET, POST } from "./route";

vi.mock("@/lib/auth/guard", () => ({
  authorize: () => null,
  resolveRequestIdentity: vi.fn(),
}));
vi.mock("@/lib/auth/session-cookie", () => ({
  isTrustedOrigin: () => true,
}));

/**
 * Landing wiring, skills loop step 6: an approval on the
 * registration card's route settles the interrupted task's
 * resumption (resumeTaskAfterSkillRegistration) and reports
 * the recorded outcome in the response. An instruction-only
 * skill resumes with the skill; a rejection records no
 * resumption at all.
 */

const account = {
  authenticated: true,
  source: "supabase",
  tenantId: "tenant-a",
  userId: "user-a",
  role: "user",
} as const;
const scope = { tenant: "tenant-a", user: "user-a" };

const instructionDraft = [
  "---",
  "name: tide-table-reader",
  "description: Reads tide tables for surf planning.",
  "---",
  "Read the tide table and report the next low tide.",
].join("\n");

let dir: string;
let file: string;
const savedEnv: Record<string, string | undefined> = {};

function draftRequest(body: unknown) {
  return new Request("http://localhost/api/skills/drafts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function openDraft(capability: string, markdown: string) {
  const selection = reportRouteOutcome(
    file,
    scope,
    { conversationId: "conv-1", runId: `run-${capability}`, taskRef: "task-42" },
    {
      capability,
      operationClass: "read",
      summary: `Serve ${capability}`,
      summaryHash: `hash-${capability}`,
    },
    {
      outcome: "unavailable",
      decisionId: `decision-${capability}`,
      reason: "no method could serve this operation",
      considered: [],
      filters: [],
    },
  )!;
  return assembleSkillDraft(file, scope, {
    gapId: selection.gapId,
    conversationId: "conv-1",
    authoringRun: `run-${capability}`,
    markdown,
  });
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-drafts-route-"));
  for (const key of [
    "ORBA_PROJECT_WORKER_STATE_DB",
    "ORBA_PROJECT_WORKER_ENABLED",
    "ORBA_PROJECT_WORKER_USER",
    "ORBA_PROJECT_WORKER_TENANT",
  ])
    savedEnv[key] = process.env[key];
  process.env.ORBA_PROJECT_WORKER_STATE_DB = join(dir, "state.db");
  process.env.ORBA_PROJECT_WORKER_ENABLED = "true";
  process.env.ORBA_PROJECT_WORKER_USER = "user-a";
  process.env.ORBA_PROJECT_WORKER_TENANT = "tenant-a";
  file = skillsDatabasePath()!;
  vi.mocked(resolveRequestIdentity).mockResolvedValue({ identity: account, mode: "required" });
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("skill drafts route", () => {
  it("an approval registers the skill and reports the recorded task resumption", async () => {
    const draft = openDraft("tide-table-reading", instructionDraft);
    const response = await POST(draftRequest({ draftId: draft.id, decision: "approve" }));
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.skillId).toBeDefined();
    expect(body.version).toBe(1);
    expect(body.resumption).toMatchObject({ status: "resumed_with_skill", replayed: false });
    expect(body.resumption.note).toContain("tide-table-reader");
  });

  it("a rejection registers nothing and reports no resumption", async () => {
    const draft = openDraft(
      "harbor-depth-reading",
      instructionDraft.replace("tide-table-reader", "harbor-depth-reader"),
    );
    const response = await POST(draftRequest({ draftId: draft.id, decision: "reject" }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ ok: true, rejected: true });
  });

  it("the card remains readable through the same route", async () => {
    const draft = openDraft(
      "swell-forecast-reading",
      instructionDraft.replace("tide-table-reader", "swell-forecast-reader"),
    );
    const response = await GET(
      new Request(`http://localhost/api/skills/drafts?id=${draft.id}`, { method: "GET" }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.draft.id).toBe(draft.id);
  });

  it("a non-pilot identity is refused before any registry access", async () => {
    vi.mocked(resolveRequestIdentity).mockResolvedValueOnce({
      identity: { ...account, userId: "user-b" },
      mode: "required",
    });
    const response = await GET(
      new Request("http://localhost/api/skills/drafts", { method: "GET" }),
    );
    expect(response.status).toBe(404);
  });
});

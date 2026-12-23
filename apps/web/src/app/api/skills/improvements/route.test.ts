import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRequestIdentity } from "@/lib/auth/guard";
import {
  installSkill,
  parseSkill,
  readSkill,
  recordSkillExecutionOutcome,
  skillsDatabasePath,
} from "@/lib/personal-skills";
import { proposeSkillImprovement } from "@/lib/skill-loop";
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
 * Landing wiring, skills loop step 8: the improvement
 * decision surface. The route is the ONLY way an improvement
 * draft reaches the registry — approval applies it as a new
 * version through the lifecycle; a decided draft cannot be
 * decided again; the measured evidence rides on the card.
 */

const account = {
  authenticated: true,
  source: "supabase",
  tenantId: "tenant-a",
  userId: "user-a",
  role: "user",
} as const;
const scope = { tenant: "tenant-a", user: "user-a" };

const v1 = [
  "---",
  "name: tide-reader",
  "description: Reads tide tables.",
  "---",
  "Read the tide table.",
].join("\n");
const v2 = [
  "---",
  "name: tide-reader",
  "description: Reads tide tables.",
  "---",
  "Read the tide table and report the next low tide.",
].join("\n");

let dir: string;
let file: string;
let skillId: string;
let draftId: string;
const savedEnv: Record<string, string | undefined> = {};

function decisionRequest(body: unknown) {
  return new Request("http://localhost/api/skills/improvements", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-improvements-route-"));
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

  skillId = installSkill(file, scope, parseSkill(v1), "editor")!;
  recordSkillExecutionOutcome(file, scope, {
    skillId,
    runId: "run-tide-1",
    outcome: "succeeded",
    durationMs: 100,
    verdict: "ok",
  });
  draftId = proposeSkillImprovement(file, scope, {
    skillId,
    proposingRun: "run-tide-2",
    markdown: v2,
    rationale: "Add the low-tide report.",
  })!.id;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("skill improvements route", () => {
  it("lists the skill's pending improvement cards with their measured evidence", async () => {
    const response = await GET(
      new Request(`http://localhost/api/skills/improvements?skill=${skillId}`, { method: "GET" }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.drafts).toHaveLength(1);
    expect(body.drafts[0].id).toBe(draftId);
    expect(body.drafts[0].status).toBe("pending");
    expect(body.drafts[0].evidence.total).toBe(1);
    // Listing changed nothing in the registry.
    expect((readSkill(file, scope, skillId) as { version: number }).version).toBe(1);
  });

  it("an approval applies the improvement as a new version; a second decision is refused", async () => {
    const response = await POST(decisionRequest({ draftId, decision: "approve" }));
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toEqual({ ok: true, skillId, version: 2 });
    expect((readSkill(file, scope, skillId) as { version: number }).version).toBe(2);

    const again = await POST(decisionRequest({ draftId, decision: "approve" }));
    expect(again.status).toBe(404);
    expect((readSkill(file, scope, skillId) as { version: number }).version).toBe(2);
  });

  it("an unknown skill lists nothing and a malformed decision is a 400", async () => {
    const missing = await GET(
      new Request("http://localhost/api/skills/improvements?skill=nope", { method: "GET" }),
    );
    expect(missing.status).toBe(404);
    const malformed = await POST(decisionRequest({ draftId: "not-a-uuid", decision: "approve" }));
    expect(malformed.status).toBe(400);
  });

  it("a non-pilot identity is refused before any registry access", async () => {
    vi.mocked(resolveRequestIdentity).mockResolvedValueOnce({
      identity: { ...account, tenantId: "tenant-b" },
      mode: "required",
    });
    const response = await GET(
      new Request(`http://localhost/api/skills/improvements?skill=${skillId}`, { method: "GET" }),
    );
    expect(response.status).toBe(404);
  });
});

import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditEvent } from "@orbaagent/shared";
import { expect, it } from "vitest";
import { appendToolAuthorization } from "./toolAuthorizationAudit.js";

it.skipIf(process.platform === "win32")("persists correlated sanitized authorization records", () => {
  const root = mkdtempSync(join(tmpdir(), "orba-auth-audit-"));
  const file = join(root, "audit.jsonl");
  const event: AuditEvent = {
    id: "decision", traceId: "trace", agentRunId: "run", timestamp: "1970-01-01",
    tenantId: "tenant", userId: "user", toolName: "read_file", action: "read_file",
    riskTier: "TIER_0_READ", approved: true, reason: "secret reason",
    redactedArgs: { argument: "secret argument" },
  };
  try {
    appendToolAuthorization(file, event, "/private/workspace", "authorized");
    appendToolAuthorization(file, event, "/private/workspace", "succeeded");
    const persisted = readFileSync(file, "utf-8");
    expect(persisted).not.toMatch(/secret|workspace|argument/);
    const records = persisted.trim().split("\n").map((line) => JSON.parse(line));
    expect(records.map(({ status }) => status)).toEqual(["authorized", "succeeded"]);
    expect(records[0]).toMatchObject({
      decisionId: "decision", tenantId: "tenant", userId: "user", runId: "run",
    });
    expect(records[0].resource).toBe(records[1].resource);

    const other = join(root, "world-readable");
    writeFileSync(other, "", { mode: 0o644 });
    expect(() => appendToolAuthorization(other, event, "/workspace", "authorized")).toThrow();
    const linked = join(root, "linked");
    symlinkSync(file, linked);
    expect(() => appendToolAuthorization(linked, event, "/workspace", "authorized")).toThrow();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

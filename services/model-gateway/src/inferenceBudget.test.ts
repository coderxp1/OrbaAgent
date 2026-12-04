import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { reserveInference } from "./inferenceBudget.js";

it("reserves atomically across callers and keeps unknown usage charged across reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "orba-budget-"));
  const file = join(dir, "usage.sqlite");
  const scope = { tenantId: "tenant", userId: "user", agentRunId: "task" };
  const limits = { global: 100, customer: 100, task: 100, iterations: 3 };
  const reserve = (user = scope) =>
    reserveInference(file, limits, user, "openai/gpt-oss-120b", 1, 1);
  try {
    const settle = reserve();
    expect(() => reserve({ ...scope, tenantId: "other" })).toThrow("exhausted");
    settle({ promptTokens: 1, completionTokens: 0 });
    reserve()();
    expect(() => reserve()).toThrow("exhausted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

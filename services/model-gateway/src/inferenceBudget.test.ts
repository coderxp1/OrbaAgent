import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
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

it("fails closed when inference is stopped or limits are missing", () => {
  const limits = { global: 1000, customer: 1000, task: 1000, iterations: 3 };
  const scope = { tenantId: "tenant", userId: "user", agentRunId: "task" };
  vi.stubEnv("ORBA_INFERENCE_STOP", "true");
  try {
    expect(() => reserveInference(":memory:", limits, scope, "openai/gpt-oss-120b", 1, 1))
      .toThrow("stopped");
  } finally {
    vi.unstubAllEnvs();
  }
  expect(() => reserveInference(":memory:", { ...limits, task: NaN }, scope, "openai/gpt-oss-120b", 1, 1))
    .toThrow("configuration unavailable");
});

it("persists actual overruns and refuses new reservations even with headroom", () => {
  const dir = mkdtempSync(join(tmpdir(), "orba-budget-"));
  const file = join(dir, "usage.sqlite");
  const scope = { tenantId: "tenant", userId: "user", agentRunId: "task" };
  const limits = { global: 10000, customer: 10000, task: 10000, iterations: 3 };
  const reserve = () => reserveInference(file, limits, scope, "openai/gpt-oss-120b", 1, 1);
  try {
    reserve()({ promptTokens: 2, completionTokens: 1 });
    expect(reserve).toThrow("provider usage exceeded");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

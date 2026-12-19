import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  delegationTaskHash,
  findDelegation,
  finishDelegation,
  startDelegation,
} from "./delegation-store.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orba-delegations-"));
  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", join(dir, "state.db"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const BASE = {
  tenantId: "tenant-1",
  userId: "user-1",
  conversationId: "session_1796752253768",
  parentRunId: "run_abc",
  callerProfile: "max",
  targetProfile: "image",
  task: "Photograph a coffee shop hero image",
  createdAt: Date.now(),
};

it("journals a delegation lifecycle and finds it for duplicate prevention", () => {
  const taskHash = delegationTaskHash(BASE.task);
  expect(startDelegation({ ...BASE, id: "deleg_1", taskHash })).toBe(true);
  const running = findDelegation({
    conversationId: BASE.conversationId,
    parentRunId: BASE.parentRunId,
    targetProfile: "image",
    taskHash,
  });
  expect(running?.status).toBe("running");
  expect(finishDelegation("deleg_1", {
    status: "completed",
    resultText: "Produced 3 photographs.",
    assets: ["assets/generated/hero.png"],
    toolCalls: 4,
    images: 3,
    durationMs: 42_000,
  })).toBe(true);
  const done = findDelegation({
    conversationId: BASE.conversationId,
    parentRunId: BASE.parentRunId,
    targetProfile: "image",
    taskHash,
  });
  expect(done?.status).toBe("completed");
  expect(done?.assets).toEqual(["assets/generated/hero.png"]);
  expect(done?.images).toBe(3);
  expect(done?.durationMs).toBe(42_000);
});

it("scopes duplicates to the parent run, target and task text", () => {
  const taskHash = delegationTaskHash(BASE.task);
  startDelegation({ ...BASE, id: "deleg_1", taskHash });
  const lookup = { conversationId: BASE.conversationId, targetProfile: "image", taskHash };
  expect(findDelegation({ ...lookup, parentRunId: "run_other" })).toBeNull();
  expect(findDelegation({ ...lookup, parentRunId: BASE.parentRunId, targetProfile: "pro" })).toBeNull();
  expect(findDelegation({
    ...lookup,
    parentRunId: BASE.parentRunId,
    taskHash: delegationTaskHash("A different task entirely"),
  })).toBeNull();
  // Whitespace differences do not defeat the hash.
  expect(delegationTaskHash("  Photograph   a coffee shop hero image ")).toBe(taskHash);
});

it("treats a stale running record as no record (the process died with it)", () => {
  const taskHash = delegationTaskHash(BASE.task);
  startDelegation({ ...BASE, id: "deleg_old", taskHash, createdAt: Date.now() - 900_000 });
  expect(findDelegation({
    conversationId: BASE.conversationId,
    parentRunId: BASE.parentRunId,
    targetProfile: "image",
    taskHash,
  })).toBeNull();
});

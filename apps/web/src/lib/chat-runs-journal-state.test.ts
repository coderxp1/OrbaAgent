import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getChatRunStore,
  reportChatRunJournalStateAtStartup,
  resolveChatRunStore,
} from "./chat-runs";

/**
 * Run-journal tri-state (security register GUARD-JOURNAL-DEGRADE,
 * verdict CHANGE). The pre-verdict getChatRunStore() returned
 * `undefined` for BOTH "no journal configured" and "journal
 * configured but broken", swallowing the construction error — so
 * the chat route skipped admission silently and the mandated
 * duplicate-submission control could be off for a whole incident
 * with no signal. These tests pin the distinction: unconfigured
 * stays a legitimate unguarded mode (announced at startup),
 * configured-but-broken surfaces its error to the caller, and
 * the legacy accessor never fails silently.
 */

const dirs: string[] = [];
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orba-chat-runs-journal-state-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function unconfigureJournal(): void {
  vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", "");
  vi.stubEnv("ORBA_PROJECT_DB_FILE", "");
}

describe("resolveChatRunStore tri-state", () => {
  it("deliberately unconfigured: no journal file in env resolves as unconfigured, not broken", () => {
    unconfigureJournal();
    expect(resolveChatRunStore()).toEqual({ state: "unconfigured" });
    expect(getChatRunStore()).toBeUndefined();
  });

  it("ready: a configured, constructible journal resolves with the shared store", () => {
    const file = join(tmpDir(), "runs.sqlite");
    vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", file);
    const resolution = resolveChatRunStore();
    expect(resolution.state).toBe("ready");
    if (resolution.state !== "ready") throw new Error("unreachable");
    expect(getChatRunStore()).toBe(resolution.store);
  });

  it("configured but broken: construction error propagates to the caller, never a silent undefined", () => {
    // A directory cannot be opened as a SQLite file: construction
    // fails deterministically, like disk-full / corruption /
    // permission failures do in production.
    const dir = tmpDir();
    vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", dir);
    const resolution = resolveChatRunStore();
    expect(resolution.state).toBe("unavailable");
    if (resolution.state !== "unavailable") throw new Error("unreachable");
    expect(resolution.error).toBeInstanceOf(Error);
  });

  it("configured but broken: the legacy accessor still degrades for readers, but logs the failure at error level", () => {
    const dir = tmpDir();
    vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", dir);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(getChatRunStore()).toBeUndefined();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain("run journal unavailable");
  });

  it("configured but broken is not cached: a repaired journal recovers on the next resolution", () => {
    const dir = tmpDir();
    const brokenPath = join(dir, "missing-parent", "runs.sqlite");
    vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", brokenPath);
    expect(resolveChatRunStore().state).toBe("unavailable");
    vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", join(dir, "runs.sqlite"));
    expect(resolveChatRunStore().state).toBe("ready");
  });
});

describe("reportChatRunJournalStateAtStartup", () => {
  it("unconfigured: announced at error level so the disabled guard is never silent", () => {
    unconfigureJournal();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(reportChatRunJournalStateAtStartup()).toBe("unconfigured");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain("NOT CONFIGURED");
  });

  it("unavailable: announced at error level with the fail-closed consequence", () => {
    vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", tmpDir());
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(reportChatRunJournalStateAtStartup()).toBe("unavailable");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain("UNAVAILABLE");
  });

  it("ready: no error-level noise", () => {
    vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", join(tmpDir(), "runs.sqlite"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(reportChatRunJournalStateAtStartup()).toBe("ready");
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkLangdockVideoStatusAgent,
  langdockVideoStatusAgentName,
  langdockVideoStatusAgentPinnedId,
} from "./langdock-video-preflight";

// The preflight reads the workspace key from its protected file; give it a
// syntactically valid fixture key with the required 0400 permissions. The
// Langdock calls themselves are injected fakes — no network happens here.
function setupKeyFile() {
  const directory = mkdtempSync(join(tmpdir(), "orba-langdock-preflight-"));
  const keyFile = join(directory, "key.txt");
  writeFileSync(keyFile, "synthetic-workspace-key");
  chmodSync(keyFile, 0o400);
  vi.stubEnv("ORBA_LANGDOCK_VIDEO_PILOT_KEY_FILE", keyFile);
  return directory;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("checkLangdockVideoStatusAgent", () => {
  it("confirms the pinned status agent is discoverable and enabled", async () => {
    const directory = setupKeyFile();
    try {
      const verify = vi.fn(async () => {});
      const agent = await checkLangdockVideoStatusAgent({
        listAgents: async () => [
          { id: "someone-else", name: "Other", upstreamEnabled: true },
          {
            id: langdockVideoStatusAgentPinnedId,
            name: langdockVideoStatusAgentName,
            upstreamEnabled: true,
          },
        ],
        verify,
      });
      expect(agent.id).toBe(langdockVideoStatusAgentPinnedId);
      expect(verify).toHaveBeenCalledExactlyOnceWith(
        langdockVideoStatusAgentPinnedId,
        langdockVideoStatusAgentName,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fails when the pinned agent is not discoverable through the credential", async () => {
    const directory = setupKeyFile();
    try {
      await expect(
        checkLangdockVideoStatusAgent({
          listAgents: async () => [{ id: "someone-else", name: "Other", upstreamEnabled: true }],
          verify: async () => {},
        }),
      ).rejects.toThrow("unavailable");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fails when the pinned agent is disabled", async () => {
    const directory = setupKeyFile();
    try {
      await expect(
        checkLangdockVideoStatusAgent({
          listAgents: async () => [
            {
              id: langdockVideoStatusAgentPinnedId,
              name: langdockVideoStatusAgentName,
              upstreamEnabled: false,
            },
          ],
          verify: async () => {},
        }),
      ).rejects.toThrow("unavailable");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

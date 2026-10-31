import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { McpHub, toolDigest } from "./hub.js";
import { HubStore, HubVault } from "./store.js";

// Explicit opt-in; public repository name only. No credentials, writes, or paid generation.
// Provider documents this endpoint as free/no-auth: https://docs.devin.ai/work-with-devin/deepwiki-mcp
it.skipIf(process.env.ORBA_HUB_LIVE !== "1")(
  "live public MCP discovery and approved read-only invocation",
  async () => {
    const endpoint = "https://mcp.deepwiki.com/mcp";
    const dir = mkdtempSync(join(tmpdir(), "orba-hub-live-"));
    const store = new HubStore(join(dir, "hub.sqlite"), randomBytes(32));
    try {
      const hub = new McpHub(store, new HubVault(store), [endpoint]);
      const p = { tenantId: "acceptance", userId: "operator", administrator: true };
      const id = hub.create(p, {
        endpoint,
        scope: "personal",
        users: [],
        agents: ["acceptance-agent"],
      });
      const tools = await hub.discover(p, id);
      console.log(JSON.stringify({ provider: "DeepWiki", actualTools: tools.map((t) => t.name) }));
      const tool = tools.find((t) => t.name === "read_wiki_structure");
      expect(tool).toBeDefined();
      hub.approve(p, id, tool!.name, toolDigest(tool!), "non-billable");
      const result = await hub.invoke(
        { ...p, agentId: "acceptance-agent", agentRunId: "acceptance-run" },
        id,
        tool!.name,
        { repoName: "OpenHands/OpenHands" },
      );
      expect(result.result.isError).not.toBe(true);
      expect(result.result.content.length).toBeGreaterThan(0);
      console.log(
        JSON.stringify({
          provider: "DeepWiki",
          invoked: tool!.name,
          executionId: result.executionId,
          historyStatus: hub.history(p, id)[0].status,
          contentBlocks: result.result.content.length,
          outputCharacters: JSON.stringify(result.result).length,
        }),
      );
      await hub.setState(p, id, "disconnected");
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  90000,
);

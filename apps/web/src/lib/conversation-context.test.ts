import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@orbaagent/shared";
import { deriveConversationContext, integrationForTool } from "./conversation-context";

const msg = (partial: Partial<ChatMessage>): ChatMessage => ({
  role: "assistant",
  content: "",
  ...partial,
});

describe("integrationForTool", () => {
  it("maps namespaced bridge tools to the Orba Execution Engine", () => {
    expect(integrationForTool("mcp_orba_execution_engine_project_run_command")).toBe("Orba Execution Engine");
    expect(integrationForTool("project_read_file")).toBe("Orba Execution Engine");
  });
  it("maps web and media tools, and ignores meta tools", () => {
    expect(integrationForTool("open_url")).toBe("Web");
    expect(integrationForTool("image_generation")).toBe("Image generation");
    expect(integrationForTool("tool_search_tool")).toBeUndefined();
    expect(integrationForTool("bash")).toBeUndefined();
    expect(integrationForTool("reasoning")).toBeUndefined();
  });
});

describe("deriveConversationContext", () => {
  it("aggregates only evidenced agents, skills, integrations, images and files", () => {
    const context = deriveConversationContext([
      msg({
        agentLabel: "Orba Max · Elite Execution Agent",
        activatedSkills: "Hallmark design system",
        content: "Done. ![cafe interior](https://cdn.example.com/cafe.png?sig=1)",
        toolCalls: [
          { id: "1", name: "mcp_orba_execution_engine_project_run_command", arguments: {} },
          { id: "2", name: "open_url", arguments: {} },
          { id: "3", name: "tool_search_tool", arguments: {} },
        ],
        fileChanges: [
          { changeId: "c1", agentRunId: "r1", workspaceId: "w", path: "index.html", filename: "index.html", status: "created", additions: 10, deletions: 0, reviewStatus: "pending" },
        ],
      }),
      msg({
        agentLabel: "Orba Max · Elite Execution Agent",
        content: "Again ![cafe interior](https://cdn.example.com/cafe.png?sig=1)",
        toolCalls: [{ id: "4", name: "open_url", arguments: {} }],
      }),
      msg({ role: "user", content: "thanks" }),
    ]);
    expect(context.agents).toEqual([{ label: "Orba Max · Elite Execution Agent", turns: 2 }]);
    expect(context.skills).toEqual(["Hallmark design system"]);
    expect(context.integrations).toEqual([
      { name: "Orba Execution Engine", calls: 1 },
      { name: "Web", calls: 2 },
    ]);
    expect(context.images).toEqual([{ name: "cafe interior", url: "https://cdn.example.com/cafe.png?sig=1" }]);
    expect(context.files).toEqual([{ path: "index.html", status: "created" }]);
  });

  it("an ordinary chat yields an empty context", () => {
    const context = deriveConversationContext([
      msg({ role: "user", content: "hi" }),
      msg({ content: "Hello! How can I help?" }),
    ]);
    expect(context.agents).toEqual([]);
    expect(context.skills).toEqual([]);
    expect(context.integrations).toEqual([]);
    expect(context.images).toEqual([]);
    expect(context.files).toEqual([]);
  });
});

import { expect, it } from "vitest";
import { buildCreateBody, compareAgentConfigs } from "./langdock-duplication.js";

const SOURCE = {
  id: "c1cf2b9e-cad7-4092-aef8-7dfd9110e719",
  name: "Visual Image Creator",
  description: "Creates polished images from briefs.",
  instruction: "You are a visual specialist.",
  emojiIcon: "🎨",
  model: "auto",
  temperature: 0.6,
  conversationStarters: ["Make a hero image"],
  inputType: "PROMPT",
  inputFields: [
    { slug: "brief", type: "TEXT", label: "Brief", description: null, required: false, order: 0, options: [] },
  ],
  webSearchEnabled: true,
  imageGenerationEnabled: true,
  extendedThinking: false,
  actions: [{ actionId: "act-1", requiresConfirmation: false }],
  attachments: ["att-1"],
  knowledgeFolderIds: ["folder-1"],
  skillIds: ["skill-1", "skill-2", "skill-3", "skill-4", "skill-5"],
  subAgents: [],
  workflowIds: [],
  owner: { id: "other-identity", name: "Paul Hartmann", email: "other@example.com" },
};

it("maps the Get configuration onto the Create body (migration-guide mapping)", () => {
  const body = buildCreateBody(SOURCE, "Visual Image Creator (Copy)", "paul-user-id") as Record<string, unknown>;
  expect(body.name).toBe("Visual Image Creator (Copy)");
  expect(body.emoji).toBe("🎨");
  expect(body.creativity).toBe(0.6);
  expect(body.webSearch).toBe(true);
  expect(body.imageGeneration).toBe(true);
  expect(body.extendedThinking).toBe(false);
  expect(body.skillIds).toEqual(SOURCE.skillIds);
  expect(body.actions).toEqual([{ actionId: "act-1", requiresConfirmation: false }]);
  expect(body.access).toEqual({ users: [{ id: "paul-user-id", role: "editor" }] });
  const fields = body.inputFields as Array<Record<string, unknown>>;
  expect(fields[0]).not.toHaveProperty("description");
  expect(body).not.toHaveProperty("temperature");
  expect(body).not.toHaveProperty("webSearchEnabled");
});

it("comparison matches a faithful copy and exposes a dropped skill", () => {
  const faithful = { ...SOURCE, id: "copy-id", name: "Visual Image Creator (Copy)" };
  const good = compareAgentConfigs(SOURCE, faithful);
  expect(good.instruction.match).toBe(true);
  expect(good.instruction.source?.length).toBe(SOURCE.instruction.length);
  expect(good.skillIds).toEqual({ sourceCount: 5, copyCount: 5, match: true });
  expect(good.model.match).toBe(true);

  const dropped = { ...faithful, skillIds: SOURCE.skillIds.slice(0, 4) };
  const bad = compareAgentConfigs(SOURCE, dropped);
  expect(bad.skillIds.match).toBe(false);
  expect(bad.skillIds.copyCount).toBe(4);
});

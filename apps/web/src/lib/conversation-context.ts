/**
 * Derivation for the contextual conversation panel (paul, 2026-12-08):
 * every entry comes from THIS conversation's own record — the agents
 * the server attested per turn, the skills the runtime reported as
 * activated, the external integrations the runs' tool calls actually
 * exercised, and the artifacts the turns produced (generated images
 * in the transcript, file changes). Nothing is listed on potential:
 * a section with no evidence does not exist.
 */
import { normalizeToolName, type ChatMessage } from "@orbaagent/shared";

export interface ContextAgent { label: string; turns: number }
export interface ContextIntegration { name: string; calls: number }
export interface ContextImage { name: string; url: string }
export interface ContextFile { path: string; status: string }

export interface ConversationContext {
  agents: ContextAgent[];
  skills: string[];
  integrations: ContextIntegration[];
  images: ContextImage[];
  files: ContextFile[];
}

const BRIDGE_TOOLS = new Set([
  "project_run_command",
  "project_read_file",
  "project_patch_file",
  "project_list_files",
  "list_projects",
]);
const WEB_TOOLS = new Set(["open_url", "fetch_url", "read_url", "web_search", "search_web"]);

/** The external integration a tool call exercised, if any. */
export function integrationForTool(rawName: string): string | undefined {
  const name = normalizeToolName(rawName);
  if (BRIDGE_TOOLS.has(name)) return "Orba Execution Engine";
  if (WEB_TOOLS.has(name)) return "Web";
  if (name.includes("heygen")) return "HeyGen";
  if (name.includes("github")) return "GitHub";
  if (name === "image_generation") return "Image generation";
  return undefined;
}

const IMAGE_PATTERN = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;

export function deriveConversationContext(messages: readonly ChatMessage[]): ConversationContext {
  const agents = new Map<string, number>();
  const skills: string[] = [];
  const integrations = new Map<string, number>();
  const images: ContextImage[] = [];
  const seenImageUrls = new Set<string>();
  const files = new Map<string, string>();

  for (const message of messages) {
    if (message.role === "assistant") {
      if (message.agentLabel) agents.set(message.agentLabel, (agents.get(message.agentLabel) ?? 0) + 1);
      if (message.activatedSkills && !skills.includes(message.activatedSkills)) skills.push(message.activatedSkills);
      for (const change of message.fileChanges ?? []) {
        if (!files.has(change.path)) files.set(change.path, change.status);
      }
    }
    for (const call of message.toolCalls ?? []) {
      const integration = integrationForTool(call.name);
      if (integration) integrations.set(integration, (integrations.get(integration) ?? 0) + 1);
    }
    if (typeof message.content === "string") {
      for (const match of message.content.matchAll(IMAGE_PATTERN)) {
        const url = match[2]!;
        if (seenImageUrls.has(url)) continue;
        seenImageUrls.add(url);
        const fallback = url.split("/").pop()?.split("?")[0] ?? "Generated image";
        images.push({ name: match[1]?.trim() || fallback, url });
      }
    }
  }

  return {
    agents: [...agents.entries()].map(([label, turns]) => ({ label, turns })),
    skills,
    integrations: [...integrations.entries()].map(([name, calls]) => ({ name, calls })),
    images,
    files: [...files.entries()].map(([path, status]) => ({ path, status })),
  };
}

export function contextHasContent(context: ConversationContext, versionCount: number): boolean {
  // Agent attribution alone does not summon the panel: a plain
  // question-and-answer turn is still a turn an agent answered,
  // and paul's rule is that ordinary conversation stays clean.
  // The Agents section appears once the panel exists for produced
  // artifacts, exercised integrations or activated skills.
  return (
    context.skills.length > 0 ||
    context.integrations.length > 0 ||
    context.images.length > 0 ||
    context.files.length > 0 ||
    versionCount > 0
  );
}

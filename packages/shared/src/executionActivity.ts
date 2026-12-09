import type { ToolCall, ToolMetadata } from "./index.js";

type Activity = NonNullable<ToolCall["activity"]>;
type Category = Activity["category"];

const names: Record<string, Category> = {
  task_plan: "planning", task_step: "planning",
  artifact_list: "inspect", capabilities_inspect: "inspect", list_directory: "inspect", list_files: "inspect",
  artifact_read: "read", private_workspace_read_text: "read", project_read_file: "read", read_file: "read",
  project_list_files: "inspect", project_patch_file: "edit",
  private_workspace_create_text: "create", write_file: "create", edit_file: "edit",
  project_validate: "test", lint_typecheck: "test", test_runner: "test",
  project_visual_review: "preview", project_import_font: "design",
  project_publish: "artifact", artifact_create: "artifact",
  media_image_generate: "image", project_generate_image: "image", media_video_generate: "video", project_generate_video: "video",
  github_acceptance_read: "inspect", github_acceptance_write: "edit", read_connected_app: "connected",
  delegate_task: "connected",
};

const KNOWN_TOOL_NAMES = [
  "project_run_command", "project_read_file", "project_list_files", "project_patch_file",
  "project_write_file", "project_validate", "project_visual_review", "project_publish",
  "project_generate_image", "project_generate_video", "project_import_font",
  "delegate_task",
];

/** Providers may namespace tool names in their streams (an
 *  integration prefix, a "__" separator, a display slug). Reduce a
 *  raw stream name to the canonical tool name when one is embedded,
 *  so categorization and labels work regardless of the prefix. */
export function normalizeToolName(name: string): string {
  for (const known of KNOWN_TOOL_NAMES) if (name.includes(known)) return known;
  const segments = name.split(/(?:__|\/|\.)/).filter(Boolean);
  return segments.at(-1) ?? name;
}

function commandCategory(argv: unknown): Category {
  if (!Array.isArray(argv) || typeof argv[0] !== "string") return "operations";
  const executable = argv[0].split("/").at(-1);
  const action = argv[1] === "run" ? argv[2] : argv[1];
  if (["ls","pwd","find","mkdir"].includes(executable ?? "")) return "inspect";
  if (["cat","head","tail"].includes(executable ?? "")) return "read";
  if (["sha256sum","grep","test"].includes(executable ?? "")) return "test";
  if (["npm","pnpm","yarn","bun"].includes(executable ?? "")) {
    if (action === "build") return "build";
    if (["test","lint","typecheck"].includes(action)) return "test";
    if (action === "install" || action === "ci") return "install";
  }
  return "operations";
}

export function executionActivity(call: ToolCall, metadata?: ToolMetadata, existingProject = false): Activity {
  const name = normalizeToolName(call.name);
  if (name === "project_write_file") {
    const path = call.arguments.path;
    if (typeof path === "string" && /\.(css|scss|less)$/i.test(path)) return {category:"design"};
    if (typeof path === "string" && /\.html?$/i.test(path)) return {category:existingProject?"edit":"create",subject:"website"};
    return {category:existingProject?"edit":"create"};
  }
  if (name.includes("tool_search")) return {category:"inspect"};
  const known = Object.hasOwn(names,name) ? names[name] : undefined;
  if (known) return {category:known};
  if (name === "project_run_command" || name === "execute_shell") return {category:commandCategory(call.arguments.argv)};
  if (/^(?:web_search|web_fetch|research_|search_web)/.test(name)) return {category:"research"};
  if (name.includes("open_url") || name.includes("fetch_url") || name.includes("read_url")) return {category:"research"};
  if (/image/.test(name)) return {category:"image"};
  if (/video/.test(name)) return {category:"video"};
  if (/^(?:document_|slides_|pdf_)/.test(name)) return {category:"document"};
  if (/^(?:spreadsheet_|data_|chart_)/.test(name)) return {category:"data"};
  if (metadata?.provider === "connector" || metadata?.provider === "mcp") return {category:"connected"};
  if (metadata?.category === "filesystem") return {category:metadata.riskTier === "TIER_0_READ" ? "read" : "edit"};
  return {category:"operations"};
}

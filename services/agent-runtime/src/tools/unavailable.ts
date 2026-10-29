import type { ToolExecutionResult } from "@orbaagent/shared";

export function unavailableTool(
  name: string,
  args: Record<string, unknown>,
  reason: string,
): ToolExecutionResult {
  return {
    toolCallId: String(args._toolCallId || `tc_${name}`),
    name,
    success: false,
    output: "",
    error: reason,
    metadata: { status: "UNAVAILABLE" },
  };
}

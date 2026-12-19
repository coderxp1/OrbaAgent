import { createWorkspaceText, readWorkspaceText, type ITool } from "@orbaagent/agent-runtime";
import type { CallerIdentity, ToolDefinition } from "@orbaagent/shared";

/** Operator-owned staging grant. The requester and model can only select a leaf filename. */
export function privateWorkspaceTools(
  identity: Pick<CallerIdentity, "authenticated" | "tenantId" | "userId">,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform = process.platform,
): ITool[] {
  const root = env.ORBA_PRIVATE_WORKSPACE_ROOT;
  if (platform !== "linux" || !identity.authenticated || !root?.startsWith("/") ||
      !env.ORBA_PRIVATE_WORKSPACE_TENANT || !env.ORBA_PRIVATE_WORKSPACE_USER ||
      identity.tenantId !== env.ORBA_PRIVATE_WORKSPACE_TENANT ||
      identity.userId !== env.ORBA_PRIVATE_WORKSPACE_USER) {
    return [];
  }
  const { tenantId, userId } = identity;
  return [false, true].map((create) => {
    const name = create ? "private_workspace_create_text" : "private_workspace_read_text";
    const description = create
      ? "Create a new UTF-8 text file in the user's dedicated private workspace. Existing files are preserved."
      : "Read a UTF-8 text file in the user's dedicated private workspace to verify its contents.";
    const definition: ToolDefinition = {
      name,
      description,
      parameters: {
        type: "object",
        properties: {
          filename: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$" },
          ...(create ? { content: { type: "string", maxLength: 65536 } } : {}),
        },
        required: create ? ["filename", "content"] : ["filename"],
        additionalProperties: false,
      },
    };
    return {
      definition,
      metadata: {
        name, description, category: "filesystem", provider: "native",
        riskTier: create ? "TIER_1_WRITE" : "TIER_0_READ",
        keywords: ["file", "workspace", create ? "create" : "read"],
        parameters: definition.parameters,
      },
      async execute(args, context) {
        const base = { name, toolCallId: String(args._toolCallId ?? "") };
        if (context.tenantId !== tenantId || context.userId !== userId) {
          return { ...base, success: false, output: "", error: "Private workspace access denied." };
        }
        try {
          const filename = String(args.filename);
          if (create) {
            await createWorkspaceText(root, filename, String(args.content));
            return { ...base, success: true, output: "Created " + filename };
          }
          return { ...base, success: true, output: await readWorkspaceText(root, filename) };
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          const message = code === "EEXIST" ? "File already exists. Read it to verify its contents."
            : code === "ENOENT" ? "Private workspace or file does not exist."
            : "Private workspace operation rejected.";
          return { ...base, success: false, output: "", error: message };
        }
      },
    };
  });
}

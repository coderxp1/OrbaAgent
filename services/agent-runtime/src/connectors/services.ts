import type { ToolDefinition, ToolExecutionResult, ToolMetadata } from "@orbaagent/shared";
import { SecretManager } from "../secrets.js";
import type { ITool, ToolExecutionContext } from "../tools/base.js";
import { unavailableTool } from "../tools/unavailable.js";

export class GitHubServiceTool implements ITool {
  public readonly definition: ToolDefinition = {
    name: "github_service",
    description:
      "Interact with GitHub API (create_pull_request, list_issues, add_comment, create_branch, get_file_contents, create_or_update_file) via connected GitHub OAuth / PAT credentials.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "create_pull_request",
            "list_issues",
            "add_comment",
            "create_branch",
            "get_file_contents",
            "create_or_update_file",
          ],
          description: "GitHub action to perform.",
        },
        repo: {
          type: "string",
          description: "Target repository in 'owner/repo' format.",
        },
        title: {
          type: "string",
          description: "Title for Pull Request or Issue.",
        },
        body: {
          type: "string",
          description: "Description or comment body content.",
        },
        head: {
          type: "string",
          description: "Branch name containing your changes (for PR creation).",
        },
        base: {
          type: "string",
          description: "Branch name you want to merge into (default 'main').",
        },
        issueNumber: {
          type: "number",
          description: "Target issue or PR number.",
        },
      },
      required: ["action", "repo"],
    },
  };

  public readonly metadata: ToolMetadata = {
    name: "github_service",
    description: "Manage GitHub repositories, pull requests, issues, and branches",
    category: "github",
    provider: "connector",
    riskTier: "TIER_3_EXTERNAL",
    requiresApproval: true,
    keywords: ["github", "pr", "pull_request", "issue", "branch", "repo", "commit"],
    parameters: this.definition.parameters,
    version: "1.0.0",
    isCore: false,
  };

  public async execute(
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const fail = (message: string) => unavailableTool(this.definition.name, args, message);
    const action = String(args.action || "");
    if (
      ["create_pull_request", "add_comment", "create_branch", "create_or_update_file"].includes(
        action,
      )
    ) {
      return fail("APPROVAL_UNAVAILABLE: GitHub writes require server-verified approval");
    }
    if (action !== "list_issues")
      return fail("UNSUPPORTED_ACTION: this GitHub action is not implemented");
    const repo = typeof args.repo === "string" ? args.repo : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repo))
      return fail("INVALID_REPOSITORY");
    const token = context.githubToken;
    if (!token) return fail("CONNECTION_REQUIRED: request-scoped GitHub credential required");
    const secrets = SecretManager.getInstance();
    secrets.registerSecret(token, "GITHUB_TOKEN");
    try {
      const response = await fetch(`https://api.github.com/repos/${repo}/issues?per_page=100`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) return fail(`GITHUB_HTTP_ERROR: ${response.status}`);
      const issues: unknown = await response.json();
      if (!Array.isArray(issues)) return fail("INVALID_PROVIDER_RESPONSE");
      return {
        toolCallId: String(args._toolCallId || "tc_github_service"),
        name: this.definition.name,
        success: true,
        output: secrets.redact(JSON.stringify(issues)),
        metadata: { pageSize: 100, mayHaveMore: issues.length === 100 },
      };
    } catch {
      return fail("GITHUB_REQUEST_FAILED: request failed or timed out");
    }
  }
}

export class SlackServiceTool implements ITool {
  public readonly definition: ToolDefinition = {
    name: "slack_service",
    description: "Post messages, create threads, and list channels in Slack workspaces.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["post_message", "list_channels", "add_reaction"],
          description: "Slack action to perform.",
        },
        channel: {
          type: "string",
          description: "Slack channel ID or name (e.g. '#deployments' or 'C01234567').",
        },
        message: {
          type: "string",
          description: "Message text content.",
        },
        threadTs: {
          type: "string",
          description: "Optional parent message timestamp for thread replies.",
        },
      },
      required: ["action"],
    },
  };

  public readonly metadata: ToolMetadata = {
    name: "slack_service",
    description: "Send messages and notifications to Slack channels",
    category: "communication",
    provider: "connector",
    riskTier: "TIER_3_EXTERNAL",
    keywords: ["slack", "message", "channel", "notify", "chat", "alert"],
    parameters: this.definition.parameters,
    version: "1.0.0",
    isCore: false,
  };

  public async execute(
    args: Record<string, unknown>,
    _context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    return unavailableTool(
      this.definition.name,
      args,
      "NOT_IMPLEMENTED: connector execution is unavailable",
    );
  }
}

export class NotionServiceTool implements ITool {
  public readonly definition: ToolDefinition = {
    name: "notion_service",
    description: "Search, read, and create pages or database items in Notion.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["search", "get_page", "create_page"],
          description: "Notion action to perform.",
        },
        query: {
          type: "string",
          description: "Search query for pages or databases.",
        },
        title: {
          type: "string",
          description: "Title for new page.",
        },
        content: {
          type: "string",
          description: "Page markdown or text body.",
        },
      },
      required: ["action"],
    },
  };

  public readonly metadata: ToolMetadata = {
    name: "notion_service",
    description: "Manage documents and databases in Notion",
    category: "documents",
    provider: "connector",
    riskTier: "TIER_2_EXEC",
    keywords: ["notion", "wiki", "docs", "page", "database", "notes"],
    parameters: this.definition.parameters,
    version: "1.0.0",
    isCore: false,
  };

  public async execute(
    args: Record<string, unknown>,
    _context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    return unavailableTool(
      this.definition.name,
      args,
      "NOT_IMPLEMENTED: connector execution is unavailable",
    );
  }
}

export class GoogleWorkspaceServiceTool implements ITool {
  public readonly definition: ToolDefinition = {
    name: "google_workspace_service",
    description: "Search Drive, read Google Docs, and inspect Calendar in Google Workspace.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["search_drive", "read_doc", "list_events"],
          description: "Google Workspace action.",
        },
        query: {
          type: "string",
          description: "Search keyword or file name.",
        },
      },
      required: ["action"],
    },
  };

  public readonly metadata: ToolMetadata = {
    name: "google_workspace_service",
    description: "Access Google Drive, Docs, and Calendar",
    category: "documents",
    provider: "connector",
    riskTier: "TIER_0_READ",
    keywords: ["google", "drive", "docs", "workspace", "gmail", "calendar"],
    parameters: this.definition.parameters,
    version: "1.0.0",
    isCore: false,
  };

  public async execute(
    args: Record<string, unknown>,
    _context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    return unavailableTool(
      this.definition.name,
      args,
      "NOT_IMPLEMENTED: connector execution is unavailable",
    );
  }
}

export class Microsoft365ServiceTool implements ITool {
  public readonly definition: ToolDefinition = {
    name: "microsoft_365_service",
    description: "Access Microsoft Teams, SharePoint, and Outlook via Microsoft Graph.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["send_teams_message", "list_sharepoint_files"],
          description: "Microsoft 365 action.",
        },
        channel: {
          type: "string",
          description: "Teams channel name or ID.",
        },
        message: {
          type: "string",
          description: "Message content.",
        },
      },
      required: ["action"],
    },
  };

  public readonly metadata: ToolMetadata = {
    name: "microsoft_365_service",
    description: "Interact with Microsoft 365 Teams, SharePoint, and Outlook",
    category: "communication",
    provider: "connector",
    riskTier: "TIER_3_EXTERNAL",
    keywords: ["microsoft", "teams", "outlook", "sharepoint", "office365", "m365"],
    parameters: this.definition.parameters,
    version: "1.0.0",
    isCore: false,
  };

  public async execute(
    args: Record<string, unknown>,
    _context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    return unavailableTool(
      this.definition.name,
      args,
      "NOT_IMPLEMENTED: connector execution is unavailable",
    );
  }
}

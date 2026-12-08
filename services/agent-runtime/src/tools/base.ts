import type {
  Entitlements,
  ToolDefinition,
  ToolExecutionResult,
  ToolMetadata,
} from "@orbaagent/shared";

export interface ToolExecutionContext {
  workspaceDir: string;
  tenantId: string;
  userId: string;
  agentRunId: string;
  /** Conversation the run belongs to; plan/evidence ownership is scoped to it (not to the per-message run id). */
  conversationId?: string;
  /** Server-resolved subscription entitlements of the caller (absent for credential-only callers). */
  entitlements?: Entitlements;
  githubToken?: string;
  env?: Record<string, string>;
  traceId?: string;
  /**
   * Run cancellation signal (client disconnect or explicit cancellation).
   * Tools performing long work should stop early when it aborts; the
   * orchestrator also checks it before every dispatch.
   */
  signal?: AbortSignal;
  isPreApproved?: boolean;
  readOnly?: boolean;
  attachments?: Array<{
    artifactId: string;
    name?: string;
    type?: string;
    size?: number;
    relPath?: string;
  }>;
}

export interface ITool {
  readonly definition: ToolDefinition;
  readonly metadata?: ToolMetadata;
  execute(
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult>;
}

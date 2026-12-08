import {
  type AuditEvent,
  type ToolExecutionResult,
  ToolExecutionResultSchema,
  type ToolMetadata,
  ToolMetadataSchema,
  denyFeature,
  featureForToolCall,
  hasFeature,
} from "@orbaagent/shared";
import { stripUnknownArguments, validateToolArguments } from "./argumentValidation.js";
import { ChangeReviewManager } from "./changes.js";
import { type PermissionDecision, PermissionEngine } from "./permissions.js";
import type { ToolRegistry } from "./registry.js";
import { SecretManager } from "./secrets.js";
import { TaskPlanManager } from "./taskPlan.js";
import { appendToolAuthorization } from "./toolAuthorizationAudit.js";
import type { ToolExecutionContext } from "./tools/base.js";
import { ProcessManager } from "./tools/processManager.js";

export interface ToolRouterOptions {
  registry: ToolRegistry;
  permissionEngine?: PermissionEngine;
  secretManager?: SecretManager;
}

export class ToolRouter {
  private readonly registry: ToolRegistry;
  private readonly permissionEngine: PermissionEngine;
  private readonly secretManager: SecretManager;

  constructor(options: ToolRouterOptions) {
    this.registry = options.registry;
    this.permissionEngine = options.permissionEngine || PermissionEngine.getInstance();
    this.secretManager = options.secretManager || SecretManager.getInstance();
  }

  public getPermissionEngine(): PermissionEngine {
    return this.permissionEngine;
  }

  public getSecretManager(): SecretManager {
    return this.secretManager;
  }

  public async routeAndExecute(
    toolCallId: string,
    name: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<{ result: ToolExecutionResult; auditEvent?: AuditEvent }> {
    const startTime = Date.now();
    const tool = this.registry.getTool(name);

    if (!tool) {
      return {
        result: {
          toolCallId,
          name,
          success: false,
          output: "",
          error: `Tool '${name}' is not registered in the Agent Capability Registry.`,
          executionTimeMs: Date.now() - startTime,
        },
      };
    }

    // Subscription entitlement gate. The entitlement snapshot is resolved on the
    // server from the caller's account and stamped into the execution context;
    // a context without a snapshot belongs to a credential-only caller
    // (API key / single-tenant deployment) and keeps the legacy behaviour.
    const requiredFeature = featureForToolCall(name, args);
    if (
      requiredFeature &&
      context.entitlements &&
      !hasFeature(context.entitlements, requiredFeature)
    ) {
      const denial = denyFeature(context.entitlements, requiredFeature);
      return {
        result: {
          toolCallId,
          name,
          success: false,
          output: "",
          error: denial.message,
          metadata: { status: "ENTITLEMENT_REQUIRED", ...denial },
          executionTimeMs: Date.now() - startTime,
        },
      };
    }

    const parsedMetadata = ToolMetadataSchema.safeParse(tool.metadata);
    const metadata: ToolMetadata = parsedMetadata.success
      ? parsedMetadata.data
      : {
          name,
          description: "Untrusted tool metadata",
          category: "system",
          provider: "native",
          riskTier: "TIER_4_DESTRUCTIVE",
          keywords: [],
          parameters: {},
          requiresApproval: true,
        };
    const effectiveArgs = stripUnknownArguments(tool.definition.parameters, args);
    const validationError =
      !parsedMetadata.success || metadata.name !== name || tool.definition.name !== name
        ? "Tool metadata is missing or invalid"
        : validateToolArguments(tool.definition.parameters, effectiveArgs);

    // If GITHUB_TOKEN or secret passed in context, register in SecretManager
    if (context.githubToken) {
      this.secretManager.registerSecret(context.githubToken, "GITHUB_TOKEN");
    }

    // Pass managed PIDs into process check
    const managedPids = ProcessManager.getInstance().getManagedPids();
    const argsWithInternal = { ...(effectiveArgs as Record<string, unknown>), _managedPids: managedPids };

    // Evaluate permissions
    const decision: PermissionDecision = this.permissionEngine.evaluate({
      toolName: name,
      category: metadata.category,
      riskTier: metadata.riskTier,
      args: argsWithInternal,
      context,
      requiresApproval: metadata.requiresApproval,
      isPreApproved: context.isPreApproved,
      validationError: validationError || undefined,
    });

    const auditFile = process.env.ORBA_TOOL_AUTHORIZATION_AUDIT_FILE;
    const record = (status: Parameters<typeof appendToolAuthorization>[3]) => {
      if (!auditFile) return true;
      try {
        appendToolAuthorization(auditFile, decision.auditEvent, context.workspaceDir, status);
        return true;
      } catch {
        console.error("[ToolRouter] Authorization audit unavailable");
        return false;
      }
    };

    if (!decision.allowed) {
      record("denied");
      return {
        result: {
          toolCallId,
          name,
          success: false,
          output: "",
          error: `Permission Denied (${decision.riskTier}): ${decision.reason || "Unauthorized action"}`,
          executionTimeMs: Date.now() - startTime,
          metadata: {
            permissionDenied: true,
            riskTier: decision.riskTier,
            reason: decision.reason,
          },
        },
        auditEvent: decision.auditEvent,
      };
    }

    if (
      !ChangeReviewManager.getInstance().registerRun(
        context.agentRunId,
        context.tenantId,
        context.userId,
        context.workspaceDir,
      )
    ) {
      decision.auditEvent.approved = false;
      decision.auditEvent.success = false;
      decision.auditEvent.reason = "RUN_SCOPE_CONFLICT";
      record("denied");
      return {
        result: { toolCallId, name, success: false, output: "", error: "RUN_SCOPE_CONFLICT" },
        auditEvent: decision.auditEvent,
      };
    }

    if (!record("authorized")) {
      decision.auditEvent.approved = false;
      decision.auditEvent.success = false;
      decision.auditEvent.reason = "AUTHORIZATION_AUDIT_UNAVAILABLE";
      return {
        result: { toolCallId, name, success: false, output: "", error: "AUTHORIZATION_AUDIT_UNAVAILABLE" },
        auditEvent: decision.auditEvent,
      };
    }

    // Auto-activate tool in registry if not yet active
    this.registry.activateTools([name]);

    try {
      const fullArgs = { ...(effectiveArgs as Record<string, unknown>), _toolCallId: toolCallId };
      const rawResult = await tool.execute(fullArgs, context);
      const checked = ToolExecutionResultSchema.safeParse(rawResult);
      if (!checked.success || rawResult.name !== name || rawResult.toolCallId !== toolCallId) {
        throw new Error("Tool returned an invalid execution result");
      }
      if (
        rawResult.success &&
        (rawResult.metadata?.simulated === true ||
          rawResult.metadata?.mock === true ||
          Boolean(rawResult.error))
      ) {
        throw new Error("Simulated execution cannot be reported as successful");
      }

      // Redact sensitive secrets from output and error
      const output = this.secretManager.redact(rawResult.output || "");
      const error = rawResult.error ? this.secretManager.redact(rawResult.error) : undefined;

      const finalResult: ToolExecutionResult = {
        ...rawResult,
        output,
        error,
        metadata: rawResult.metadata
          ? this.secretManager.redactObject(rawResult.metadata)
          : undefined,
        executionTimeMs: rawResult.executionTimeMs ?? Date.now() - startTime,
      };

      TaskPlanManager.getInstance().recordExecution(
        context,
        toolCallId,
        name,
        args,
        finalResult,
        metadata.riskTier,
      );
      decision.auditEvent.success = finalResult.success;
      decision.auditEvent.executionTimeMs = finalResult.executionTimeMs;
      decision.auditEvent.reason = finalResult.error;
      record(finalResult.success ? "succeeded" : "failed");
      return {
        result: finalResult,
        auditEvent: decision.auditEvent,
      };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const redactedError = this.secretManager.redact(errMsg);
      TaskPlanManager.getInstance().recordExecution(
        context,
        toolCallId,
        name,
        args,
        { toolCallId, name, success: false, output: "" },
        metadata.riskTier,
      );
      decision.auditEvent.success = false;
      decision.auditEvent.reason = redactedError;
      record("failed");
      decision.auditEvent.executionTimeMs = Date.now() - startTime;

      return {
        result: {
          toolCallId,
          name,
          success: false,
          output: "",
          error: `Execution error in '${name}': ${redactedError}`,
          executionTimeMs: Date.now() - startTime,
        },
        auditEvent: decision.auditEvent,
      };
    }
  }
}

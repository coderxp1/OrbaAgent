import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AuditEvent, PermissionTier, ToolCategory } from "@orbaagent/shared";
import { SecretManager } from "./secrets.js";
import type { ToolExecutionContext } from "./tools/base.js";

export interface PermissionEvaluationRequest {
  toolName: string;
  category?: ToolCategory;
  riskTier: PermissionTier;
  args: Record<string, unknown>;
  context: ToolExecutionContext;
  requiresApproval?: boolean;
  isPreApproved?: boolean;
  validationError?: string;
}

export interface PermissionDecision {
  allowed: boolean;
  riskTier: PermissionTier;
  reason?: string;
  auditEvent: AuditEvent;
}

export class PermissionEngine {
  private static instance: PermissionEngine;
  private readonly auditLog: AuditEvent[] = [];
  private readonly secretManager: SecretManager;

  constructor(secretManager?: SecretManager) {
    this.secretManager = secretManager || SecretManager.getInstance();
  }

  public static getInstance(): PermissionEngine {
    if (!PermissionEngine.instance) {
      PermissionEngine.instance = new PermissionEngine();
    }
    return PermissionEngine.instance;
  }

  /**
   * Validates whether a file/directory path is strictly within the allowed workspaceDir.
   * Throws or returns false if traversal escapes the workspace.
   */
  public isPathWithinWorkspace(
    targetPath: string,
    workspaceDir: string,
    allowRoot = false,
  ): boolean {
    if (!targetPath || !workspaceDir) return false;
    const resolvedTarget = path.resolve(workspaceDir, targetPath);
    const resolvedWorkspace = path.resolve(workspaceDir);

    if (resolvedTarget === resolvedWorkspace) {
      return allowRoot;
    }

    // Must start with resolved workspace path
    return resolvedTarget.startsWith(resolvedWorkspace + path.sep);
  }

  public evaluate(request: PermissionEvaluationRequest): PermissionDecision {
    const { toolName, category, riskTier, args, context, requiresApproval, validationError } =
      request;
    const startTime = Date.now();
    const secretManager = this.secretManager;

    // A caller/model boolean is not a durable, server-verified approval.
    const isPreApproved = false;
    let allowed = !validationError;
    let denialReason: string | undefined = validationError;
    if (allowed && context.readOnly && riskTier !== "TIER_0_READ") {
      allowed = false;
      denialReason = "Read-only mode blocks this operation.";
    }

    // 1. Filesystem boundary checks for any filesystem-related arguments
    const pathKeys = ["path", "filePath", "targetPath", "sourcePath", "destinationPath"];
    for (const key of pathKeys) {
      if (!allowed) break;
      const val = args[key];
      if (typeof val === "string" && val.length > 0) {
        // Disallow root for destructive deletion operations
        const isDeleteAction =
          toolName === "filesystem_delete" ||
          (toolName === "execute_git" && args.action === "clean") ||
          (toolName === "package_manager" && args.action === "remove");
        const allowRoot = !isDeleteAction;
        if (!this.isPathWithinWorkspace(val, context.workspaceDir, allowRoot)) {
          allowed = false;
          denialReason = `Path '${val}' resolves outside the allowed workspace boundaries or attempts root manipulation.`;
          break;
        }
      }
    }

    // 2. Git force push prevention
    if (allowed && (toolName === "execute_git" || toolName === "git_push" || toolName === "git")) {
      const extraArgs = String(args.extraArgs || "");
      const cmdArgs = Array.isArray(args.args) ? args.args.map(String) : [];
      const op = String(args.operation || args.action || "");
      const isForce =
        extraArgs.includes("--force") ||
        extraArgs.includes("-f") ||
        extraArgs.includes("--force-with-lease") ||
        cmdArgs.some((a) => a === "--force" || a === "-f" || a === "--force-with-lease") ||
        op === "push_force";
      if (isForce && !isPreApproved) {
        allowed = false;
        denialReason = "Unverified force push ('git push --force') is prohibited.";
      }
    }

    // 3. Process kill restriction: Cannot kill host PIDs or system PIDs
    if (
      allowed &&
      (toolName === "process_manager" || toolName === "process_kill" || toolName === "process")
    ) {
      const action = String(args.action || args.operation || "");
      if (action === "kill" || toolName === "process_kill") {
        const rawId = String(args.processId || args.pid || "");
        const numPid = Number(rawId);
        const managedPids = (args._managedPids as Set<number> | undefined) || new Set<number>();
        // If it's a numeric PID and not in managedPids, or not a known managed process id
        const isManaged =
          (!Number.isNaN(numPid) && managedPids.has(numPid)) || rawId.startsWith("p_");
        if (!isManaged) {
          allowed = false;
          denialReason = `Target PID '${rawId}' is not an Orba-managed process. Terminating external or host processes is strictly forbidden.`;
        }
      }
    }

    // 4. Browser safety checks
    if (allowed && toolName === "browser_action") {
      const url = String(args.url || "");
      if (url.startsWith("file://")) {
        let filePath = url;
        try {
          filePath = fileURLToPath(url);
        } catch {
          filePath = url.replace(/^file:\/\/\/?/, "");
        }
        if (!this.isPathWithinWorkspace(filePath, context.workspaceDir)) {
          allowed = false;
          denialReason = `Browser cannot access local path outside workspace scope: '${url}'.`;
        }
      }
      if (args.action === "upload" && args.filePath) {
        if (!this.isPathWithinWorkspace(String(args.filePath), context.workspaceDir)) {
          allowed = false;
          denialReason = `Browser upload denied: file '${args.filePath}' is outside workspace scope.`;
        }
      }
    }

    // 5. Package manager policy checks
    if (allowed && toolName === "package_manager") {
      const extraArgs = String(args.extraArgs || "");
      if (extraArgs.includes("-g") || extraArgs.includes("--global")) {
        allowed = false;
        denialReason = "Global package installation ('-g' / '--global') is strictly prohibited.";
      }
      const action = String(args.action || "");
      if (allowed && (action === "install" || action === "remove") && !isPreApproved) {
        allowed = false;
        denialReason = `Package ${action} requires explicit user approval.`;
      }
    }

    // 6. Test runner file boundary check
    if (allowed && toolName === "test_runner" && args.file) {
      if (!this.isPathWithinWorkspace(String(args.file), context.workspaceDir)) {
        allowed = false;
        denialReason = `Test file '${args.file}' resolves outside the allowed workspace boundary.`;
      }
    }

    // 7. Container sandbox & volume boundary checks
    if (allowed && toolName === "container_action") {
      const extraArgs = String(args.extraArgs || "");
      const blockedPatterns = [
        /--privileged/i,
        /--pid\s*=\s*host/i,
        /--ipc\s*=\s*host/i,
        /--net\s*=\s*host/i,
        /--network\s*=\s*host/i,
        /-v\s+\/:\//i,
        /-v\s+[A-Za-z]:\\/i,
      ];
      for (const pattern of blockedPatterns) {
        if (pattern.test(extraArgs)) {
          allowed = false;
          denialReason = `Container flag '${extraArgs}' is blocked by sandbox security policy.`;
          break;
        }
      }

      if (allowed && Array.isArray(args.volumes)) {
        for (const v of args.volumes as string[]) {
          let hostPath = "";
          const winMatch = String(v).match(/^([a-zA-Z]:[^:]+):(.*)$/);
          if (winMatch) {
            hostPath = winMatch[1].trim();
          } else {
            hostPath = String(v).split(":")[0]?.trim() || "";
          }
          if (hostPath && !this.isPathWithinWorkspace(hostPath, context.workspaceDir, true)) {
            allowed = false;
            denialReason = `Container volume mount '${hostPath}' resolves outside workspace boundary.`;
            break;
          }
        }
      }
    }

    // 8. Database query safety & path checks
    if (allowed && toolName === "database_action") {
      const dbPath = String(args.databasePath || "");
      if (
        dbPath &&
        dbPath !== ":memory:" &&
        !this.isPathWithinWorkspace(dbPath, context.workspaceDir)
      ) {
        allowed = false;
        denialReason = `SQLite database path '${dbPath}' resolves outside workspace boundary.`;
      }
      if (allowed && args.migrationPath) {
        if (!this.isPathWithinWorkspace(String(args.migrationPath), context.workspaceDir)) {
          allowed = false;
          denialReason = `Database migration path '${args.migrationPath}' resolves outside workspace boundary.`;
        }
      }
      if (allowed && args.backupPath) {
        if (!this.isPathWithinWorkspace(String(args.backupPath), context.workspaceDir)) {
          allowed = false;
          denialReason = `Database backup path '${args.backupPath}' resolves outside workspace boundary.`;
        }
      }
      if (allowed && args.action === "query" && args.query) {
        const q = String(args.query).trim().toUpperCase();
        const isDestructive =
          q.startsWith("DROP TABLE") ||
          q.startsWith("DROP DATABASE") ||
          q.startsWith("TRUNCATE") ||
          (q.startsWith("DELETE FROM") && !q.includes("WHERE"));
        if (isDestructive && !isPreApproved) {
          allowed = false;
          denialReason = `Destructive database query requires explicit pre-approval: '${String(args.query).slice(0, 40)}...'`;
        }
      }
    }

    // Confirmation-required actions remain unavailable until an approval store
    // can bind an approval to principal, action, arguments, expiry and one use.
    const remoteGitWrite =
      toolName === "execute_git" &&
      ["push", "merge", "rebase", "pull"].includes(String(args.action));
    if (
      allowed &&
      (requiresApproval ||
        riskTier === "TIER_4_DESTRUCTIVE" ||
        remoteGitWrite ||
        (toolName === "database_action" && args.action === "migrate"))
    ) {
      allowed = false;
      denialReason = "APPROVAL_UNAVAILABLE: server-verified approval is not implemented";
    }

    // Prepare redacted arguments for audit log
    const redactedArgs = secretManager.redactObject({ ...args });
    // Remove internal routing flags from audit log
    (redactedArgs as Record<string, unknown>)._managedPids = undefined;
    (redactedArgs as Record<string, unknown>)._toolCallId = undefined;

    const auditEvent: AuditEvent = {
      id: `audit_${randomUUID()}`,
      timestamp: new Date().toISOString(),
      traceId: (context as any)?.traceId || `trace_${randomUUID().slice(0, 8)}`,
      tenantId: context.tenantId || "default-tenant",
      userId: context.userId || "default-user",
      agentRunId: context.agentRunId || "default-run",
      toolName,
      category,
      riskTier,
      action: toolName,
      approved: allowed,
      reason: denialReason,
      redactedArgs: redactedArgs as Record<string, unknown>,
      success: allowed ? undefined : false,
      executionTimeMs: Date.now() - startTime,
    };

    this.auditLog.push(auditEvent);

    return {
      allowed,
      riskTier,
      reason: denialReason,
      auditEvent,
    };
  }

  public getAuditLog(): AuditEvent[] {
    return [...this.auditLog];
  }

  public clearAuditLog(): void {
    this.auditLog.length = 0;
  }
}

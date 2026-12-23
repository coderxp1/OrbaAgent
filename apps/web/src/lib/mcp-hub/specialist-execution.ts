import type { ITool } from "@orbaagent/agent-runtime";
import type { CallerIdentity, ToolDefinition } from "@orbaagent/shared";
import { artifactsForRun, recordAssetCheckpoint } from "../project-worker-state";
import { getWebHubRuntime } from "./runtime";
import { langdockSpecialistAgents, specialistExecutionEnabled } from "./specialist-config";
import { installSpecialistAsset } from "./specialist-assets";

/**
 * General Langdock specialist execution for project work, beside (and not
 * extending) the byte-identical-prompt benchmark hook in
 * form-fold-specialist.ts. When ORBA_LANGDOCK_SPECIALIST_EXECUTION=on and
 * the caller is the configured specialist owner, a run may delegate project
 * construction to a named configured engineering agent through the agent
 * API. The specialist returns a validated structured delivery; Orba then
 * applies it through this run's own managed-project tools, so the existing
 * gates (capability checks, server-side reference validation, snapshot-bound
 * publish, browser review) apply unchanged. Specialist assets are
 * downloaded, verified and installed under assets/ before files are
 * written, and file references of the form assets/<asset name> are rewritten
 * to the installed path. Undelivered photography is reported as
 * undelivered; nothing is ever substituted for it.
 */
export function specialistExecutionTools(input: {
  identity: CallerIdentity;
  conversation: string;
  run: string;
  signal: AbortSignal;
  /** This run's managed project_write_file tool: specialist files are applied through it. */
  writeFile: ITool;
  dbPath: string;
  photographyRequired: boolean;
  sshConfig?: string;
  /** Orba Intelligence budget for this request: caps specialist invocations. */
  budget?: { maxSpecialistCalls: number };
}): ITool[] {
  if (!specialistExecutionEnabled() || !input.identity.authenticated) return [];
  let runtime: ReturnType<typeof getWebHubRuntime>;
  try {
    runtime = getWebHubRuntime();
  } catch {
    return [];
  }
  const execution = runtime.specialistExecution;
  if (!execution) return [];
  const principal = runtime.principal(input.identity.tenantId, input.identity.userId);
  let roles: string[];
  try {
    // roles() authorizes: anyone but the configured owner gets no tools.
    roles = execution.roles(principal);
  } catch {
    return [];
  }
  const configured = langdockSpecialistAgents();
  const scope = {
    tenant: input.identity.tenantId,
    owner: input.identity.userId,
    conversation: input.conversation,
    run: input.run,
  };
  const importScope = {
    tenant: input.identity.tenantId,
    owner: input.identity.userId,
    conversation: input.conversation,
  };

  let specialistCalls = 0;
  function makeTool(
    definition: ToolDefinition,
    execute: ITool["execute"],
  ): ITool {
    return {
      definition,
      metadata: { ...definition, category: "mcp", provider: "mcp", riskTier: "TIER_1_WRITE", keywords: ["specialist", "project"] },
      execute: async (args, context) => {
        if (input.budget && specialistCalls >= input.budget.maxSpecialistCalls) {
          return failure(
            definition.name,
            args as Record<string, unknown>,
            `INTELLIGENCE_BUDGET_EXCEEDED: this conversation's Orba profile allows at most ${input.budget.maxSpecialistCalls} specialist invocation(s) per request. Raise the profile (Orba Pro / Orba Max) for multi-specialist work.`,
          );
        }
        specialistCalls += 1;
        return execute(args, context);
      },
    };
  }

  function authorized(args: Record<string, unknown>, context: Parameters<ITool["execute"]>[1]) {
    return context.tenantId === input.identity.tenantId &&
      context.userId === input.identity.userId &&
      context.agentRunId === input.run &&
      typeof args._toolCallId === "string";
  }

  function traceId(args: Record<string, unknown>): string {
    return `${input.run}:${String(args._toolCallId)}`.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 128);
  }

  function failure(name: string, args: Record<string, unknown>, error: string, output = "") {
    return { name, toolCallId: String(args._toolCallId ?? ""), success: false, output, error };
  }

  async function installAssets(
    assets: Array<{ name: string; sourceUrl: string }>,
  ): Promise<{ installed: Map<string, string>; results: Array<Record<string, unknown>> }> {
    const installed = new Map<string, string>();
    const results: Array<Record<string, unknown>> = [];
    let dispatch = artifactsForRun(input.dbPath, scope);
    for (const asset of assets) {
      if (!dispatch) {
        results.push({ name: asset.name, status: "undelivered", reason: "No project workspace exists yet; create a project file before requesting specialist assets." });
        continue;
      }
      try {
        const result = await installSpecialistAsset(
          asset.sourceUrl, importScope, dispatch, input.signal, input.sshConfig);
        // Each install rotates the worker checkpoint to its transfer
        // id; record and chain it so the next asset installs against
        // the fresh state instead of failing on a deleted checkpoint.
        recordAssetCheckpoint(input.dbPath, scope, dispatch.project, result.checkpoint);
        dispatch = { project: dispatch.project, id: result.checkpoint };
        installed.set(asset.name, result.path);
        results.push({ name: asset.name, status: "installed", path: result.path, sha256: result.sha256 });
      } catch (error) {
        results.push({
          name: asset.name, status: "rejected",
          reason: error instanceof Error ? error.message : "The asset could not be verified and installed.",
        });
      }
    }
    return { installed, results };
  }

  // Models name specialists naturally ("Full-Stack Developer",
  // "fullstack", "FullStack Developer"); match forgivingly against
  // role keys and display names instead of rejecting the call.
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const matchRole = (value: string, roles: string[]): string | undefined => {
    const wanted = normalize(value);
    if (!wanted) return undefined;
    return roles.find((role) =>
      normalize(role) === wanted || normalize(configured[role]?.name ?? "") === wanted);
  };

  const tools: ITool[] = [];
  const buildRoles = roles.filter((role) => configured[role] && !configured[role].assetsOnly);
  if (buildRoles.length) {
    const definition: ToolDefinition = {
      name: "project_specialist_build",
      description:
        "Delegate construction of this project to a configured Langdock engineering specialist (" +
        buildRoles.map((role) => `${role}: ${configured[role]!.name}`).join("; ") +
        "). The specialist returns complete project files and photography as a structured delivery; Orba installs verified photography under assets/ and writes the files into this project. Afterwards use project_validate, project_visual_review and project_publish as usual: all normal gates apply to specialist work.",
      parameters: {
        type: "object",
        properties: {
          agent: { type: "string", description: "Specialist role: " + buildRoles.join(", ") },
          task: { type: "string", description: "Complete task brief for the specialist, including the deliverable, design standard and required photography." },
        },
        required: ["agent", "task"],
        additionalProperties: false,
      },
    };
    tools.push(makeTool(definition, async (args, context) => {
      const name = definition.name;
      if (!authorized(args, context)) return failure(name, args, "Specialist access denied.");
      const role = matchRole(typeof args.agent === "string" ? args.agent : "", buildRoles);
      if (!role || typeof args.task !== "string" || !args.task.trim()) {
        console.warn(`[Specialist] build request rejected: agent=${JSON.stringify(args.agent)} roles=${buildRoles.join(",")}`);
        return failure(name, args, "Specialist request is invalid. Name the specialist by role: " + buildRoles.join(", ") + ".");
      }
      let outcome;
      try {
        outcome = await execution.deliver(principal, {
          role, traceId: traceId(args), task: args.task, signal: input.signal,
        });
      } catch (error) {
        console.warn(`[Specialist] photography delivery failed: ${error instanceof Error ? error.message : String(error)}`);
        return failure(name, args,
          error instanceof Error ? error.message : "Specialist execution unavailable.");
      }
      const { delivery } = outcome;
      const { installed, results: assetResults } = await installAssets(delivery.assets);
      const applied: string[] = [];
      const failed: Array<{ path: string; error: string }> = [];
      for (const file of delivery.files) {
        let content = file.content;
        for (const [assetName, installedPath] of installed)
          content = content.split(`assets/${assetName}`).join(installedPath);
        const write = await input.writeFile.execute(
          { path: file.path, content, _toolCallId: `${String(args._toolCallId)}:${file.path}` }, context);
        if (write.success) applied.push(file.path);
        else failed.push({ path: file.path, error: write.error ?? "The file could not be written." });
      }
      const report = {
        specialist: role, specialistRunId: outcome.runId, summary: delivery.summary,
        notes: delivery.notes, filesApplied: applied, filesFailed: failed, assets: assetResults,
      };
      const output = JSON.stringify(report);
      if (failed.length)
        return failure(name, args,
          `The specialist delivery could not be fully applied: ${failed.map((f) => f.path).join(", ")}.`, output);
      if (input.photographyRequired && installed.size === 0)
        return failure(name, args,
          delivery.assets.length
            ? "Photography undelivered: none of the specialist's photography assets could be verified and installed. No placeholder was substituted."
            : "Photography undelivered: the specialist returned no photography assets. No placeholder was substituted.",
          output);
      return {
        name, toolCallId: String(args._toolCallId ?? ""), success: true, output,
        metadata: { provider: "langdock", specialistId: outcome.agentId, specialistRunId: outcome.runId },
      };
    }));
  }

  if (roles.includes("visual") && configured.visual) {
    const definition: ToolDefinition = {
      name: "project_specialist_photography",
      description:
        "Request original photography from the configured Langdock Visual Image Creator. Request ONE photograph per call (the provider answers slowly; a single photograph per call completes reliably) and make separate calls for additional photographs. Orba downloads, verifies and installs each photograph under assets/ and returns the installed project paths to reference in project files. Undelivered photography is reported, never substituted.",
      parameters: {
        type: "object",
        properties: {
          brief: { type: "string", description: "Photography brief: subjects, setting, composition, orientation and how many photographs." },
        },
        required: ["brief"],
        additionalProperties: false,
      },
    };
    tools.push(makeTool(definition, async (args, context) => {
      const name = definition.name;
      if (!authorized(args, context)) return failure(name, args, "Specialist access denied.");
      if (typeof args.brief !== "string" || !args.brief.trim())
        return failure(name, args, "Photography request is invalid.");
      let outcome;
      try {
        outcome = await execution.deliver(principal, {
          role: "visual", traceId: traceId(args), task: args.brief, assetsOnly: true, signal: input.signal,
        });
      } catch (error) {
        console.warn(`[Specialist] photography delivery failed: ${error instanceof Error ? error.message : String(error)}`);
        return failure(name, args,
          error instanceof Error ? error.message : "Specialist execution unavailable.");
      }
      const { installed, results: assetResults } = await installAssets(outcome.delivery.assets);
      const output = JSON.stringify({
        specialist: "visual", specialistRunId: outcome.runId, summary: outcome.delivery.summary,
        notes: outcome.delivery.notes, assets: assetResults,
      });
      if (!installed.size)
        return failure(name, args,
          "Photography undelivered: the Visual Image Creator returned no installable photography. No placeholder was substituted.",
          output);
      return {
        name, toolCallId: String(args._toolCallId ?? ""), success: true, output,
        metadata: { provider: "langdock", specialistId: outcome.agentId, specialistRunId: outcome.runId },
      };
    }));
  }
  return tools;
}

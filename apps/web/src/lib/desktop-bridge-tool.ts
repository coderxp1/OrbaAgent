import {
  createDesktopBridgeTask,
  type CreateBridgeTaskResult,
} from "@/lib/desktop-bridge";
import type { BridgeTaskStep } from "@/lib/desktop-bridge-store";
import type { ITool } from "@orbaagent/agent-runtime";
import type { CallerIdentity } from "@orbaagent/shared";

/**
 * The `desktop_bridge` chat tool — the run path onto the
 * Desktop computer-use bridge (core engine slice 5,
 * /api/desktop/bridge/*). Assembled in the chat route
 * alongside `publish_connected_app`: authenticated, never in
 * read-only mode.
 *
 * The tool CREATES a bridge task and nothing more. Creation
 * is a capability-router decision (createDesktopBridgeTask
 * routes the operation through the rung-5 Desktop reporter):
 * a router denial, a task-scoped deny grant, or a caller
 * ceiling that does not cover a step means NO task exists,
 * and the tool reports that outcome verbatim. When a task is
 * created it is delivered to the user's registered desktop
 * over the bridge channel and executed there under the
 * device's own local policy — so a created task is reported
 * as created and queued for the device, never as performed.
 * Creation is idempotent per caller key: a retry with the
 * same key returns the existing task instead of creating a
 * second one.
 *
 * The creation function is injected in tests; production
 * resolves the real service. No import of this module can
 * create a task.
 */

export interface DesktopBridgeToolDeps {
  createTask?: typeof createDesktopBridgeTask;
}

export interface DesktopBridgeToolContext {
  conversationId: string;
  runId?: string;
  /** One of the five profile ids; the router is shared by all. */
  profile: string;
}

function parseSteps(input: unknown): BridgeTaskStep[] | undefined {
  if (!Array.isArray(input) || input.length === 0 || input.length > 100) return undefined;
  const steps: BridgeTaskStep[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const { verb, args, idempotencyKey } = raw as Record<string, unknown>;
    if (typeof verb !== "string" || !verb) return undefined;
    if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args)))
      return undefined;
    if (idempotencyKey !== undefined && typeof idempotencyKey !== "string") return undefined;
    steps.push({
      verb,
      ...(args !== undefined ? { args: args as Record<string, unknown> } : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    });
  }
  return steps;
}

export function desktopBridgeTool(
  p: CallerIdentity,
  context: DesktopBridgeToolContext,
  deps: DesktopBridgeToolDeps = {},
): ITool {
  const createTask = deps.createTask ?? createDesktopBridgeTask;
  const definition = {
    name: "desktop_bridge",
    description:
      "Create a task for the user's own Orba Desktop app to carry out on their computer (for example observing a window, reading a local file through the bridge, or running a permitted terminal step). Creation is authorized by the platform: if the request is denied, no desktop is registered, or the desktop is not connected, NO task is created and the result says so — report that outcome and stop. A created task is queued for delivery to the desktop; it is not done until the desktop reports its step results, so never claim the actions have happened. Steps are named bridge verbs with arguments; keep the task's scope as narrow as the request allows.",
    parameters: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "A short user-readable summary of what the desktop task will do.",
        },
        steps: {
          type: "array",
          description: "The bridge steps to perform, in order. Each step names one bridge verb.",
          items: {
            type: "object",
            properties: {
              verb: { type: "string" },
              args: { type: "object" },
              idempotencyKey: { type: "string" },
            },
            required: ["verb"],
          },
        },
        deviceId: {
          type: "string",
          description: "Optional. The registered desktop device to target; omit to use the account's connected desktop.",
        },
        idempotencyKey: {
          type: "string",
          description: "Optional. A retry with the same key returns the existing task instead of creating a second.",
        },
      },
      required: ["summary", "steps"],
    },
  };
  return {
    definition,
    metadata: {
      ...definition,
      category: "system",
      provider: "native",
      riskTier: "TIER_2_EXEC",
      isCore: true,
      keywords: ["desktop", "computer", "bridge", "local", "device"],
    },
    async execute(args, toolContext) {
      const base = {
        name: definition.name,
        toolCallId: String(args._toolCallId || definition.name),
      };
      const fail = (output: string) => ({ ...base, success: false, output });
      try {
        if (toolContext.tenantId !== p.tenantId || toolContext.userId !== p.userId)
          return fail("The desktop bridge is not available for this run.");
        if (toolContext.readOnly)
          return fail("Desktop tasks are not available in read-only mode.");
        const summary = typeof args.summary === "string" ? args.summary.trim() : "";
        if (!summary) return fail("A desktop task needs a summary of what it will do.");
        const steps = parseSteps(args.steps);
        if (!steps)
          return fail("A desktop task needs between 1 and 100 steps, each naming a bridge verb.");
        if (args.deviceId !== undefined && typeof args.deviceId !== "string")
          return fail("deviceId must be a string when given.");
        if (args.idempotencyKey !== undefined && typeof args.idempotencyKey !== "string")
          return fail("idempotencyKey must be a string when given.");

        const result: CreateBridgeTaskResult = await createTask({
          identity: { tenantId: p.tenantId, userId: p.userId },
          ...(typeof args.deviceId === "string" ? { deviceId: args.deviceId } : {}),
          conversationId: context.conversationId,
          ...(context.runId ? { runId: context.runId } : {}),
          profile: context.profile,
          summary,
          steps,
          ...(typeof args.idempotencyKey === "string"
            ? { idempotencyKey: args.idempotencyKey }
            : {}),
        });
        if (!result.created) {
          return fail(
            `No desktop task was created (${result.outcome}): ${result.reason}`,
          );
        }
        return {
          ...base,
          success: true,
          output: JSON.stringify({
            status: result.duplicate ? "already_created" : "created",
            taskId: result.task.taskId,
            note: result.duplicate
              ? "A task with this idempotency key already exists; no second task was created. It is queued for the desktop — its actions have not necessarily happened."
              : "The task was created and is queued for delivery to the user's desktop. Its actions have not happened yet; the desktop reports each step's result over the bridge channel.",
          }),
        };
      } catch {
        return fail("The desktop bridge could not create the task.");
      }
    },
  };
}

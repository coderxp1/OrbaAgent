import { randomUUID } from "node:crypto";
import {
  delegationTaskHash,
  findDelegation,
  finishDelegation,
  startDelegation,
  type DelegationRecord,
} from "./delegation-store";
import { runLangdockDelegatedTask } from "./langdock-primary";
import { projectWorkerTool } from "./project-worker-tool";

/**
 * Agent-to-agent orchestration (paul, 2026-12-09): the reusable
 * platform capability behind the bridge's delegate_task tool.
 * Any Orba profile can hand a self-contained subtask to a sibling
 * profile — photography to Orba Image, a second engineering pass
 * to Orba Max, research to Orba Pro — and the delegated run
 * executes in the SAME user's workspace for the SAME conversation,
 * under a delegated run token that can never delegate further.
 *
 * Guarantees enforced here, not by prompt wording:
 * - Durable records: every delegation is journaled (delegation-
 *   store) with caller, target, task, outcome, assets and usage.
 * - Duplicate prevention: the same task to the same profile
 *   within one parent run returns the existing record's result.
 * - Bounded execution: one nested run, capped at 480s, with the
 *   target profile's own step limit; no recursion (delegated
 *   tokens are rejected by the tool itself).
 * - Failure recovery: a failed delegation is recorded as failed
 *   and reported truthfully to the caller, which can adapt; a
 *   completed delegation whose result was lost in transit is
 *   recovered by the duplicate-prevention lookup on retry.
 * - Isolation: the nested run executes as the delegating user in
 *   the delegating conversation — no other customer's workspace
 *   or credentials are reachable.
 * - Video: rendered video stays behind the existing authorization
 *   (paul: no new paid renders without approval). Until video
 *   delegation is explicitly enabled, the tool returns the
 *   limitation as its result so the caller states it plainly.
 */

export const DELEGATION_PROFILES = ["light", "pro", "max", "image", "video"] as const;
export type DelegationProfile = (typeof DELEGATION_PROFILES)[number];

export const DELEGATION_PROFILE_LABELS: Record<DelegationProfile, string> = {
  light: "Orba Light",
  pro: "Orba Pro",
  max: "Orba Max",
  image: "Orba Image",
  video: "Orba Video",
};

const NESTED_TIMEOUT_MS = 480_000;
const RESULT_CAP = 6_000;

export interface DelegationOutcome {
  status: "completed" | "failed" | "unavailable" | "already_running" | "duplicate";
  profile: string;
  agent?: string;
  summary?: string;
  assets?: string[];
  toolCalls?: number;
  images?: number;
  durationMs?: number;
  reason?: string;
}

function outcomeFromRecord(record: DelegationRecord, status: DelegationOutcome["status"]): DelegationOutcome {
  return {
    status,
    profile: record.targetProfile,
    summary: record.resultText ?? undefined,
    assets: record.assets,
    toolCalls: record.toolCalls,
    images: record.images,
    durationMs: record.durationMs ?? undefined,
    reason: record.error ?? undefined,
  };
}

/** Ingest one generated image into the conversation workspace,
 *  mirroring the chat route's generation-time ingest: serialized
 *  by the caller, one retry, signed URL escaped for the shell. */
async function ingestDelegatedImage(
  identity: { tenantId: string; userId: string },
  conversationId: string,
  childRunId: string,
  image: { url: string; name?: string },
  ingested: Set<string>,
): Promise<boolean> {
  const rawName = (image.name ?? "generated.png").split("/").pop() ?? "generated.png";
  const safeName = rawName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "generated.png";
  if (ingested.has(safeName)) return true;
  const script = `mkdir -p assets/generated && curl -fsSL --max-time 120 '${image.url.replace(/'/g, "'\\\\''")}' -o 'assets/generated/${safeName}'`;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 5_000));
    if (ingested.has(safeName)) return true;
    try {
      const signal = AbortSignal.timeout(180_000);
      const toolIdentity = { tenantId: identity.tenantId, userId: identity.userId, authenticated: true };
      const tool = projectWorkerTool(
        toolIdentity,
        `${childRunId}_ingest`,
        conversationId,
        signal,
      );
      if (!tool) return false;
      const result = await tool.execute(
        { argv: ["bash", "-lc", script], _toolCallId: randomUUID() },
        { ...toolIdentity, agentRunId: `${childRunId}_ingest`, workspaceDir: "/unused" },
      );
      if (result.success) {
        ingested.add(safeName);
        return true;
      }
      console.warn(`[DELEGATION] image ingest ${safeName} failed (attempt ${attempt + 1})`);
    } catch {
      console.warn(`[DELEGATION] image ingest ${safeName} failed (attempt ${attempt + 1})`);
    }
  }
  return false;
}

export async function executeDelegation(input: {
  tenantId: string;
  userId: string;
  conversationId: string;
  parentRunId: string;
  callerProfile: string;
  profile: unknown;
  task: unknown;
}): Promise<DelegationOutcome> {
  const profile = typeof input.profile === "string" ? input.profile : "";
  const task = typeof input.task === "string" ? input.task.trim() : "";
  if (!(DELEGATION_PROFILES as readonly string[]).includes(profile))
    return { status: "failed", profile, reason: `Unknown profile "${profile}". Use one of: ${DELEGATION_PROFILES.join(", ")}.` };
  if (task.length < 8 || task.length > 8000)
    return { status: "failed", profile, reason: "The delegation task must be a self-contained brief of 8 to 8000 characters." };
  const target = profile as DelegationProfile;
  const identity = { tenantId: input.tenantId, userId: input.userId };
  const taskHash = delegationTaskHash(task);
  const base = {
    tenantId: input.tenantId,
    userId: input.userId,
    conversationId: input.conversationId,
    parentRunId: input.parentRunId,
    callerProfile: input.callerProfile,
    targetProfile: target,
    taskHash,
    task,
    createdAt: Date.now(),
  };

  // Video gate: rendered video runs only through the existing
  // authorized media path. Delegation to Orba Video is disabled
  // until explicitly enabled for the workspace; the refusal is
  // the result, so the caller reports the limitation plainly
  // instead of improvising a substitute in silence.
  if (target === "video" && process.env.ORBA_DELEGATION_VIDEO_ENABLED !== "true") {
    const id = `deleg_${randomUUID()}`;
    startDelegation({ ...base, id, status: "refused" });
    finishDelegation(id, {
      status: "refused",
      error: "Video rendering through Orba Video is not authorized in this workspace.",
      durationMs: 0,
    });
    console.info(`[DELEGATION] ${id} ${input.callerProfile}->video refused (not authorized) conversation=${input.conversationId}`);
    return {
      status: "unavailable",
      profile: target,
      reason:
        "Video rendering through Orba Video is not available in this workspace: rendered video is not authorized here. " +
        "State this limitation plainly in your summary and name exactly what you deliver instead.",
    };
  }

  const existing = findDelegation({
    conversationId: input.conversationId,
    parentRunId: input.parentRunId,
    targetProfile: target,
    taskHash,
  });
  if (existing) {
    if (existing.status === "completed") {
      console.info(`[DELEGATION] duplicate of ${existing.id} returned (${input.callerProfile}->${target})`);
      return outcomeFromRecord(existing, "duplicate");
    }
    if (existing.status === "running")
      return {
        status: "already_running",
        profile: target,
        reason:
          "This exact delegation is already in progress in this run. Continue with other work; " +
          "do not delegate the same task again.",
      };
    // A failed or refused record does not block a fresh attempt.
  }

  const id = `deleg_${randomUUID()}`;
  startDelegation({ ...base, id });
  const startedAt = Date.now();
  const ingested = new Set<string>();
  const assets: string[] = [];
  let imageCount = 0;
  let ingestChain: Promise<unknown> = Promise.resolve();
  try {
    const { agent, result } = await runLangdockDelegatedTask({
      profile: target,
      task,
      identity,
      conversationId: input.conversationId,
      signal: AbortSignal.timeout(NESTED_TIMEOUT_MS),
      onImage: (image) => {
        imageCount += 1;
        const run = ingestChain.then(async () => {
          const ok = await ingestDelegatedImage(identity, input.conversationId, id, image, ingested);
          if (ok) {
            const rawName = (image.name ?? "generated.png").split("/").pop() ?? "generated.png";
            const safeName = rawName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "generated.png";
            assets.push(`assets/generated/${safeName}`);
          }
        });
        ingestChain = run.then(() => undefined, () => undefined);
      },
    });
    await ingestChain;
    const durationMs = Date.now() - startedAt;
    const summary = (result.text ?? "").slice(0, RESULT_CAP);
    finishDelegation(id, {
      status: "completed",
      resultText: summary,
      assets,
      toolCalls: result.toolCalls?.length ?? 0,
      images: imageCount,
      durationMs,
    });
    console.info(
      `[DELEGATION] ${id} ${input.callerProfile}->${target} completed conversation=${input.conversationId} ` +
      `tools=${result.toolCalls?.length ?? 0} images=${imageCount} assets=${assets.length} durationMs=${durationMs}`,
    );
    return {
      status: "completed",
      profile: target,
      agent: `${DELEGATION_PROFILE_LABELS[target]} · ${agent.agentName}`,
      summary,
      assets,
      toolCalls: result.toolCalls?.length ?? 0,
      images: imageCount,
      durationMs,
    };
  } catch (error) {
    await ingestChain.catch(() => undefined);
    const durationMs = Date.now() - startedAt;
    const code = (error as { code?: unknown })?.code;
    const reason = typeof code === "string" ? code : error instanceof Error ? error.message.slice(0, 200) : "unknown error";
    finishDelegation(id, { status: "failed", assets, images: imageCount, durationMs, error: reason });
    console.warn(`[DELEGATION] ${id} ${input.callerProfile}->${target} failed conversation=${input.conversationId}: ${reason}`);
    return {
      status: "failed",
      profile: target,
      assets,
      images: imageCount,
      durationMs,
      reason: `The delegated ${DELEGATION_PROFILE_LABELS[target]} run failed (${reason}). No summary was produced by it; any assets it saved before failing are listed. Adapt: do the subtask yourself if you can, or report the failure plainly.`,
    };
  }
}

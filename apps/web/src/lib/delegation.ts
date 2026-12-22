import { randomUUID } from "node:crypto";
import {
  type DelegationRecord,
  delegationTaskHash,
  findDelegation,
  finishDelegation,
  getDelegation,
  startDelegation,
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
// A delegated video run renders through HeyGen: starting the
// render and polling it to completion legitimately takes longer
// than any other specialist's work. The first live end-to-end
// attempt (2026-12-09, run 9's delivery verification) was cut by
// the generic 480s cap while the Video agent was still working
// (journal: TRANSPORT_ABORTED), so video gets its own budget.
const NESTED_VIDEO_TIMEOUT_MS = 1_200_000;
const RESULT_CAP = 6_000;

export interface DelegationOutcome {
  status: "completed" | "failed" | "unavailable" | "already_running" | "duplicate" | "cancelled";
  profile: string;
  agent?: string;
  summary?: string;
  assets?: string[];
  toolCalls?: number;
  images?: number;
  durationMs?: number;
  reason?: string;
}

function outcomeFromRecord(
  record: DelegationRecord,
  status: DelegationOutcome["status"],
): DelegationOutcome {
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
      const toolIdentity = {
        tenantId: identity.tenantId,
        userId: identity.userId,
        authenticated: true,
      };
      const tool = projectWorkerTool(toolIdentity, `${childRunId}_ingest`, conversationId, signal);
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

/** Ingest a rendered video file (HeyGen output) into the
 * workspace. The Video agent's tool results carry the render's
 * URL; the platform downloads it into assets/generated/ exactly
 * like delegated images, so the caller's project references a
 * durable local file, never a provider URL. */
async function ingestDelegatedVideoUrl(
  identity: { tenantId: string; userId: string },
  conversationId: string,
  childRunId: string,
  url: string,
  ingested: Set<string>,
): Promise<string | null> {
  const baseName = url.split("?")[0].split("/").pop() ?? "video.mp4";
  const safeName = baseName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "video.mp4";
  if (ingested.has(safeName)) return `assets/generated/${safeName}`;
  const script = `mkdir -p assets/generated && curl -fsSL --max-time 280 '${url.replace(/'/g, "'\\''")}' -o 'assets/generated/${safeName}'`;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 5_000));
    try {
      const signal = AbortSignal.timeout(300_000);
      const toolIdentity = {
        tenantId: identity.tenantId,
        userId: identity.userId,
        authenticated: true,
      };
      const tool = projectWorkerTool(toolIdentity, `${childRunId}_vingest`, conversationId, signal);
      if (!tool) return null;
      const result = await tool.execute(
        { argv: ["bash", "-lc", script], _toolCallId: randomUUID() },
        { ...toolIdentity, agentRunId: `${childRunId}_vingest`, workspaceDir: "/unused" },
      );
      if (result.success) {
        ingested.add(safeName);
        return `assets/generated/${safeName}`;
      }
      console.warn(`[DELEGATION] video ingest ${safeName} failed (attempt ${attempt + 1})`);
    } catch {
      console.warn(`[DELEGATION] video ingest ${safeName} failed (attempt ${attempt + 1})`);
    }
  }
  return null;
}

/** Rendered-video URLs in a delegated run's own words: its final
 * summary plus the bounded tool-result texts the runtime captured. */
export function videoUrlsInRunOutput(texts: Array<string | undefined>): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(
      /https?:\/\/[^\s"'<>\\)]+?\.(?:mp4|webm|mov)(?:\?[^\s"'<>\\)]*)?/gi,
    )) {
      found.add(match[0]);
    }
  }
  return [...found].slice(0, 3);
}

export async function executeDelegation(input: {
  tenantId: string;
  userId: string;
  conversationId: string;
  parentRunId: string;
  callerProfile: string;
  profile: unknown;
  task: unknown;
  /** The parent run's abort signal (Workstream 02: cancellation
   *  propagation). When the user stops the parent run, this signal
   *  aborts and — composed with the nested timeout below — aborts
   *  the delegated run's in-flight Langdock fetch with it. The
   *  journal side is cancelRunningDelegations; the two together
   *  make a stopped parent mean stopped children. */
  signal?: AbortSignal;
}): Promise<DelegationOutcome> {
  const profile = typeof input.profile === "string" ? input.profile : "";
  const task = typeof input.task === "string" ? input.task.trim() : "";
  if (!(DELEGATION_PROFILES as readonly string[]).includes(profile))
    return {
      status: "failed",
      profile,
      reason: `Unknown profile "${profile}". Use one of: ${DELEGATION_PROFILES.join(", ")}.`,
    };
  if (task.length < 8 || task.length > 8000)
    return {
      status: "failed",
      profile,
      reason: "The delegation task must be a self-contained brief of 8 to 8000 characters.",
    };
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

  // Video routing (paul, 2026-12-09): when a user's assignment
  // asks for video — a generated video, a landing page with a
  // video, a commercial video — that work goes to Orba Video,
  // which renders through the HeyGen integration. Delegation to
  // Orba Video is therefore open by default; the user's own video
  // request is the authorization for the render. A workspace can
  // still close it explicitly (ORBA_DELEGATION_VIDEO_DISABLED),
  // in which case the refusal is the result and the caller states
  // the limitation plainly instead of improvising a substitute.
  if (target === "video" && process.env.ORBA_DELEGATION_VIDEO_DISABLED === "true") {
    const id = `deleg_${randomUUID()}`;
    startDelegation({ ...base, id, status: "refused" });
    finishDelegation(id, {
      status: "refused",
      error: "Video rendering through Orba Video is disabled in this workspace.",
      durationMs: 0,
    });
    console.info(
      `[DELEGATION] ${id} ${input.callerProfile}->video refused (disabled) conversation=${input.conversationId}`,
    );
    return {
      status: "unavailable",
      profile: target,
      reason:
        "Video rendering through Orba Video is disabled in this workspace. " +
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
      console.info(
        `[DELEGATION] duplicate of ${existing.id} returned (${input.callerProfile}->${target})`,
      );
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
  // Cancellation (Workstream 02): the parent run's signal is
  // composed with the nested timeout, so a stop aborts the
  // delegated fetch itself; and when the stop landed first in the
  // journal (cancelRunningDelegations), the finish guard makes
  // the record — not this process's view — the arbiter of the
  // outcome reported to the caller.
  const timeoutMs = target === "video" ? NESTED_VIDEO_TIMEOUT_MS : NESTED_TIMEOUT_MS;
  const runSignal = input.signal
    ? AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  const cancelledOutcome = (durationMs: number): DelegationOutcome => ({
    status: "cancelled",
    profile: target,
    assets,
    images: imageCount,
    durationMs,
    reason:
      "The delegated run was cancelled because the parent run was stopped. " +
      "Any assets it saved before the stop are listed.",
  });
  const finishCancelled = (durationMs: number): DelegationOutcome => {
    finishDelegation(id, {
      status: "cancelled",
      assets,
      images: imageCount,
      durationMs,
      error: "Cancelled: the parent run was stopped.",
    });
    console.info(
      `[DELEGATION] ${id} ${input.callerProfile}->${target} cancelled (parent run stopped) conversation=${input.conversationId}`,
    );
    return cancelledOutcome(durationMs);
  };
  try {
    const { agent, result } = await runLangdockDelegatedTask({
      profile: target,
      task,
      identity,
      conversationId: input.conversationId,
      signal: runSignal,
      onImage: (image) => {
        imageCount += 1;
        const run = ingestChain.then(async () => {
          const ok = await ingestDelegatedImage(
            identity,
            input.conversationId,
            id,
            image,
            ingested,
          );
          if (ok) {
            const rawName = (image.name ?? "generated.png").split("/").pop() ?? "generated.png";
            const safeName =
              rawName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "generated.png";
            assets.push(`assets/generated/${safeName}`);
          }
        });
        ingestChain = run.then(
          () => undefined,
          () => undefined,
        );
      },
    });
    await ingestChain;
    // A delegated video run delivers its render as a provider
    // URL inside its tool results / summary: pull the file into
    // the workspace before reporting completion, so the caller's
    // project gets a durable local asset.
    if (target === "video") {
      const urls = videoUrlsInRunOutput([
        result.text,
        ...(result.toolResults ?? []).map((entry) => entry.text),
      ]);
      for (const url of urls) {
        const saved = await ingestDelegatedVideoUrl(
          identity,
          input.conversationId,
          id,
          url,
          ingested,
        );
        if (saved && !assets.includes(saved)) assets.push(saved);
      }
      if (urls.length > 0)
        console.info(`[DELEGATION] ${id} video urls=${urls.length} ingested=${assets.length}`);
    }
    const durationMs = Date.now() - startedAt;
    // The stop landed while the run was finishing (ingest, video
    // pull): the child reports cancelled, not completed.
    if (input.signal?.aborted) return finishCancelled(durationMs);
    const summary = (result.text ?? "").slice(0, RESULT_CAP);
    const applied = finishDelegation(id, {
      status: "completed",
      resultText: summary,
      assets,
      toolCalls: result.toolCalls?.length ?? 0,
      images: imageCount,
      durationMs,
    });
    // The journal already carries a cancellation for this record
    // (the stop path marked it first): report the journal's
    // verdict, not a completion the record does not show.
    if (!applied && getDelegation(id)?.status === "cancelled") return cancelledOutcome(durationMs);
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
    // An abort of the composed signal because the PARENT stopped
    // is a cancellation, not a failure; a nested-timeout abort
    // (parent signal untouched) keeps the failure path below.
    if (input.signal?.aborted) return finishCancelled(durationMs);
    const code = (error as { code?: unknown })?.code;
    const reason =
      typeof code === "string"
        ? code
        : error instanceof Error
          ? error.message.slice(0, 200)
          : "unknown error";
    const applied = finishDelegation(id, {
      status: "failed",
      assets,
      images: imageCount,
      durationMs,
      error: reason,
    });
    if (!applied && getDelegation(id)?.status === "cancelled") return cancelledOutcome(durationMs);
    console.warn(
      `[DELEGATION] ${id} ${input.callerProfile}->${target} failed conversation=${input.conversationId}: ${reason}`,
    );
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

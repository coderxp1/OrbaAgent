import { randomUUID } from "node:crypto";
import {
  consumeOneShotGrant,
  createPermissionRequest,
  getPermissionRequest,
  getToolPolicy,
  markRequestConsumed,
  permissionSummaryHash,
  type PolicyMode,
} from "./permissions-store";

/**
 * Authorization for bridge tool calls (paul, 2026-12-08 UX
 * standard): sensitive operations ask the user in the
 * conversation — Deny / Allow once / Always allow — and the
 * decision is enforced HERE, before dispatch, not by agent
 * wording. Defaults keep autonomous work flowing: reading and
 * listing are always allowed, file edits inside the workspace are
 * allowed, and commands ask only when they look destructive (or
 * when the user tightened the policy in Settings). Delegation is
 * not gated: it originates from the user's own request in chat —
 * for video, the user's request is itself the render
 * authorization (paul, 2026-12-09).
 *
 * The destructive-command patterns are a heuristic safety net for
 * the permission prompt, not a security boundary — the isolated
 * execution VM is the boundary.
 */

const DESTRUCTIVE_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /(^|\s)sudo(\s|$)/, label: "elevates privileges with sudo" },
  { pattern: /\brm\s+[^|;&]*-[a-z]*r/i, label: "deletes files recursively" },
  { pattern: /\bmkfs(\.|\s)/i, label: "formats a filesystem" },
  { pattern: /\bdd\s+[^|]*\bof=\/dev\//i, label: "writes directly to a device" },
  { pattern: /\b(shutdown|poweroff|reboot)\b/i, label: "changes the machine's power state" },
  { pattern: /\bchmod\s+-[a-z]*R/i, label: "changes permissions recursively" },
  { pattern: /\bchown\s+-[a-z]*R/i, label: "changes ownership recursively" },
  { pattern: /\bgit\s+push\s+[^|]*--force/i, label: "force-pushes git history" },
  { pattern: /\bgit\s+reset\s+--hard/i, label: "discards work with git reset --hard" },
  { pattern: /\b(drop\s+table|drop\s+database|truncate\s+table)\b/i, label: "drops or truncates database data" },
  { pattern: /(curl|wget)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh)\b/i, label: "pipes a download straight into a shell" },
  { pattern: />\s*\/dev\/(sd|nvme|hd)/i, label: "overwrites a raw device" },
];

/**
 * Force-deleting is destructive when it aims at a glob or an
 * absolute path outside the scratch area; a single relative or
 * /tmp file is routine agent housekeeping (a QA script's
 * "rm -f t.txt" once stalled a benchmark run on a permission
 * card, 2026-12-09). Judged on the rm invocation's own operands,
 * not on slashes appearing later in the command line.
 */
function forceDeleteLabel(command: string): string | null {
  const match = /\brm\s+([^|;&]*)/i.exec(command);
  if (!match || !/-[a-z]*f/i.test(match[1])) return null;
  const operands = match[1]
    .replace(/-[a-z]+\b/gi, " ")
    .split(/\s+/)
    .filter(Boolean);
  const risky = operands.some(
    (operand) =>
      operand.includes("*") ||
      (operand.startsWith("/") && !operand.startsWith("/tmp/")),
  );
  return risky ? "force-deletes files" : null;
}

export function destructiveCommandLabel(argv: string[]): string | null {
  const command = argv.join(" ");
  for (const { pattern, label } of DESTRUCTIVE_PATTERNS) {
    if (pattern.test(command)) return label;
  }
  const force = forceDeleteLabel(command);
  if (force) return force;
  return null;
}

export function defaultPolicyMode(tool: string): PolicyMode {
  if (tool === "project_run_command") return "ask_destructive";
  return "allow";
}

export type BridgeAuthorization =
  | { decision: "allow" }
  | { decision: "deny"; reason: string }
  | { decision: "pending"; requestId: string };

const POLL_INTERVAL_MS = 1_500;
export const PERMISSION_WAIT_MS = 90_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Decides whether a bridge tool call may execute. When the call
 * needs the user, a permission request is recorded and this waits
 * (up to waitMs) for the in-conversation decision; on timeout the
 * request stays pending for the card while this run is still
 * alive, and an "Allow once" decided in that window becomes a
 * one-shot grant the agent's next identical call consumes. The
 * card does not outlive the run (cycle 115): when the run closes,
 * its still-pending requests expire (ChatRunStore.finish →
 * expirePendingPermissionRequests) and late clicks are rejected.
 */
export async function authorizeBridgeTool(input: {
  tenantId: string;
  userId: string;
  conversationId: string;
  tool: string;
  summary: string;
  waitMs?: number;
}): Promise<BridgeAuthorization> {
  const identity = { tenantId: input.tenantId, userId: input.userId };
  const stored = getToolPolicy(identity, input.tool);
  const mode: PolicyMode = stored?.mode ?? defaultPolicyMode(input.tool);
  if (mode === "allow") return { decision: "allow" };
  if (mode === "deny")
    return {
      decision: "deny",
      reason: "blocked by the user's permission settings for this tool (Settings → Permissions).",
    };
  const needsAsk =
    mode === "ask" ||
    (mode === "ask_destructive" &&
      input.tool === "project_run_command" &&
      destructiveCommandLabel([input.summary]) !== null);
  if (!needsAsk) return { decision: "allow" };

  const summaryHash = permissionSummaryHash(input.tool, input.summary);
  if (consumeOneShotGrant(identity, input.tool, summaryHash)) return { decision: "allow" };

  const request = createPermissionRequest({
    id: `perm_${randomUUID()}`,
    identity,
    conversationId: input.conversationId,
    tool: input.tool,
    summary: input.summary,
  });
  console.info(
    `[PERMISSIONS] request=${request.id} tool=${input.tool} owner=${input.userId} conversation=${input.conversationId} pending`,
  );
  const deadline = Date.now() + (input.waitMs ?? PERMISSION_WAIT_MS);
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    const current = getPermissionRequest(identity, request.id);
    if (!current || current.status === "pending") continue;
    if (current.status === "expired") {
      // The run that asked has already closed (cycle 115): the
      // card is dead, so the call is refused with the true reason
      // rather than left hanging on a decision that can no longer
      // be taken.
      console.info(`[PERMISSIONS] request=${request.id} expired before a decision -> denied`);
      return {
        decision: "deny",
        reason: "the permission request expired before the user decided, because the run that asked for it had already ended.",
      };
    }
    if (current.status === "allowed") {
      markRequestConsumed(request.id);
      console.info(`[PERMISSIONS] request=${request.id} decision=${current.decision} -> allowed`);
      return { decision: "allow" };
    }
    console.info(`[PERMISSIONS] request=${request.id} decision=${current.decision} -> denied`);
    return {
      decision: "deny",
      reason: "denied by the user in the conversation's permission card.",
    };
  }
  console.info(`[PERMISSIONS] request=${request.id} still pending after the wait; the card remains in the conversation`);
  return { decision: "pending", requestId: request.id };
}

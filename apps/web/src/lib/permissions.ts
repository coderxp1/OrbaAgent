import { randomUUID } from "node:crypto";
import {
  consumeOneShotGrant,
  createPermissionRequest,
  findDispatchedPermissionRequest,
  findJoinablePermissionRequest,
  getPermissionRequest,
  getToolPolicy,
  markRequestConsumed,
  permissionSummaryHash,
  type PermissionPayload,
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

/**
 * Verb-only patterns: these name operations whose danger does
 * not depend on their operands, so a match anywhere in the
 * command text gates the call. The operand-judged operations
 * (recursive delete, recursive chmod/chown) are NOT here — see
 * operandJudgedLabel below.
 */
const DESTRUCTIVE_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /(^|\s)sudo(\s|$)/, label: "elevates privileges with sudo" },
  { pattern: /\bmkfs(\.|\s)/i, label: "formats a filesystem" },
  { pattern: /\bdd\s+[^|]*\bof=\/dev\//i, label: "writes directly to a device" },
  { pattern: /\b(shutdown|poweroff|reboot)\b/i, label: "changes the machine's power state" },
  { pattern: /\bgit\s+push\s+[^|]*--force/i, label: "force-pushes git history" },
  { pattern: /\bgit\s+reset\s+--hard/i, label: "discards work with git reset --hard" },
  { pattern: /\b(drop\s+table|drop\s+database|truncate\s+table)\b/i, label: "drops or truncates database data" },
  { pattern: /(curl|wget)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh)\b/i, label: "pipes a download straight into a shell" },
  { pattern: />\s*\/dev\/(sd|nvme|hd)/i, label: "overwrites a raw device" },
];

/**
 * Workspace-relative scratch heads (cycle 126, R1): directories
 * whose whole purpose is intermediate agent work — the same
 * shapes the worker snapshot treats as scratch (cycle 111:
 * top-level qa/ and .orba-*), plus the agent's .work tree and
 * local tmp dirs. Deleting inside them is housekeeping, not
 * destruction of the deliverable.
 */
const SCRATCH_HEADS = new Set([".work", "qa", "tmp", ".tmp"]);

function isScratchOperand(operand: string): boolean {
  if (operand === "/tmp" || operand.startsWith("/tmp/")) return true;
  if (operand.startsWith("/")) return false;
  const head = operand.split("/")[0];
  return SCRATCH_HEADS.has(head) || head.startsWith(".orba-");
}

/**
 * Judges one operand of a recursive operation. Destructive when
 * it is the workspace root itself, escapes via "..", is a glob
 * reaching outside scratch, or is an absolute path outside /tmp.
 * `allowAnyRelative` encodes the difference between operations
 * that destroy content (rm: a non-scratch relative tree like
 * "dist" or "parts" still asks — the pinned behaviour) and
 * metadata operations (chmod/chown: any in-workspace relative
 * operand is routine; only escapes and system paths ask).
 */
function operandIsDestructive(operand: string, allowAnyRelative: boolean): boolean {
  const clean = operand.replace(/^["']+|["']+$/g, "");
  if (!clean || clean === "." || clean === "./" || clean === "/") return true;
  if (clean.split("/").includes("..")) return true;
  if (/[*?]/.test(clean) && !clean.startsWith("/tmp/")) return true;
  if (isScratchOperand(clean)) return false;
  if (clean.startsWith("/")) return true;
  return !allowAnyRelative;
}

/** The argument tokens of one invocation segment, with flags
 *  separated from operands ("--" ends flag parsing). */
function invocationOperands(segment: string): { flags: string[]; operands: string[] } {
  const tokens = segment.split(/\s+/).filter(Boolean);
  const flags: string[] = [];
  const operands: string[] = [];
  let afterTerminator = false;
  for (const token of tokens) {
    if (!afterTerminator && token === "--") {
      afterTerminator = true;
      continue;
    }
    if (!afterTerminator && token.startsWith("-") && token.length > 1) flags.push(token);
    else operands.push(token);
  }
  return { flags, operands };
}

/**
 * Operand-judged operations (cycle 126, R1). Recursive delete,
 * chmod -R and chown -R used to gate on the verb alone, matched
 * against the whole command text — so any long compound script
 * that cleaned a scratch directory anywhere inside it (a
 * Playwright profile dir, a base64 staging dir under /tmp) raised
 * a card for the entire command. That false-positive class is
 * what expired undecided through the battery (attempts 10, 11,
 * 12, 13) and stranded the Fable Sound assembly. Now each
 * invocation is judged on its own operands, generalizing the
 * judgement forceDeleteLabel has applied to rm -f since
 * 2026-12-09: operands wholly under /tmp or workspace scratch
 * are routine; anything leaving the workspace or destroying
 * non-scratch content still asks. All other patterns stay
 * verb-only (above).
 */
function operandJudgedLabel(command: string): string | null {
  const judged: Array<{
    tool: RegExp;
    recursive: (flags: string[]) => boolean;
    allowAnyRelative: boolean;
    label: string;
  }> = [
    {
      tool: /\brm\s+([^|;&]*)/gi,
      recursive: (flags) => flags.some((f) => /^-[a-z]*r/i.test(f) || f === "--recursive"),
      allowAnyRelative: false,
      label: "deletes files recursively",
    },
    {
      tool: /\bchmod\s+([^|;&]*)/gi,
      recursive: (flags) => flags.some((f) => /^-[a-z]*R/.test(f) || f === "--recursive"),
      allowAnyRelative: true,
      label: "changes permissions recursively",
    },
    {
      tool: /\bchown\s+([^|;&]*)/gi,
      recursive: (flags) => flags.some((f) => /^-[a-z]*R/.test(f) || f === "--recursive"),
      allowAnyRelative: true,
      label: "changes ownership recursively",
    },
  ];
  for (const { tool, recursive, allowAnyRelative, label } of judged) {
    for (const match of command.matchAll(tool)) {
      const { flags, operands } = invocationOperands(match[1]);
      if (!recursive(flags) || operands.length === 0) continue;
      if (operands.some((operand) => operandIsDestructive(operand, allowAnyRelative))) return label;
    }
  }
  return null;
}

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
  if (!match) return null;
  // Tokenized like the operand classifier (cycle 126): the old
  // regex flag-strip also ate "-word" fragments inside operands
  // (".orba-scratch" lost its "-scratch"), corrupting the very
  // paths it was meant to judge.
  const { flags, operands } = invocationOperands(match[1]);
  if (!flags.some((flag) => /-[a-z]*f/i.test(flag))) return null;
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
  const judged = operandJudgedLabel(command);
  if (judged) return judged;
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
 * needs the user, a permission request is recorded — with the
 * full operation payload (cycle 126, R2) — and this waits (up to
 * waitMs) for the in-conversation decision. On timeout the
 * request stays pending: since cycle 126 the card outlives the
 * run (24 h TTL, R3), and an approval given after this run ends
 * is effective — the resumption dispatcher executes the stored
 * payload exactly once and reports the outcome in the
 * conversation (R4). An "Allow once" decided while this run is
 * still alive but after the wait also remains consumable by the
 * agent's next identical call (one-shot grant), with the claim
 * UPDATE arbitrating between the paths so the operation can
 * never execute twice.
 *
 * Cycle 127: a call for an operation that already has a live
 * request in the same conversation JOINS that request instead of
 * creating a duplicate. The live-proof defect: a run raised a
 * request, the web tier restarted, the resumed run re-issued the
 * identical command, and a second pending row appeared for the
 * same operation — two cards for one operation, and approving
 * the duplicate after the original had dispatched would have run
 * the operation again. Joining covers the row still pending and
 * the row decided "allow once" but not yet spent; a row the
 * dispatcher already claimed resolves the call as "pending"
 * (already handled, outcome reported by the dispatcher) without
 * a new row and without executing. Denied and expired rows are
 * never joined.
 */
export async function authorizeBridgeTool(input: {
  tenantId: string;
  userId: string;
  conversationId: string;
  tool: string;
  summary: string;
  /** The full operation, stored on the request row (R2). */
  payload?: PermissionPayload;
  /** The creating run's id, when the caller knows it (R2). */
  runId?: string;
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
  const scope = { conversationId: input.conversationId, tool: input.tool, summaryHash };

  // Cycle 127: join a live request for the identical operation
  // in this conversation (still pending, or decided "allow once"
  // but unspent) instead of creating a duplicate row. The joined
  // call polls the existing row under the same wait semantics
  // and the same claim arbitration as a call that created it, so
  // one decision releases every waiter consistently and the
  // operation still executes exactly once. The existing row's
  // stored payload stays the execution payload (identical by
  // hash).
  const joinable = findJoinablePermissionRequest(identity, scope);
  if (joinable) {
    console.info(
      `[PERMISSIONS] request=${joinable.id} tool=${input.tool} owner=${input.userId} conversation=${input.conversationId} joined by a re-issued identical call`,
    );
    return pollPermissionRequest(identity, joinable.id, input.waitMs ?? PERMISSION_WAIT_MS);
  }

  // The identical operation in this conversation was already
  // approved AND claimed by the resumption dispatcher: it has
  // run (or is running) under that approval and its outcome is
  // reported in the conversation. The call must not execute a
  // second copy and must not raise a duplicate card whose
  // approval would re-run it — it resolves exactly like a poll
  // that lost the claim to the dispatcher: "pending", already
  // handled.
  const dispatched = findDispatchedPermissionRequest(identity, scope);
  if (dispatched) {
    console.info(
      `[PERMISSIONS] request=${dispatched.id} tool=${input.tool} conversation=${input.conversationId} already dispatched (dispatch_status=${dispatched.dispatchStatus}); a re-issued identical call will not execute it again`,
    );
    return { decision: "pending", requestId: dispatched.id };
  }

  if (consumeOneShotGrant(identity, input.tool, summaryHash)) return { decision: "allow" };

  const request = createPermissionRequest({
    id: `perm_${randomUUID()}`,
    identity,
    conversationId: input.conversationId,
    tool: input.tool,
    summary: input.summary,
    payload: input.payload,
    runId: input.runId,
  });
  console.info(
    `[PERMISSIONS] request=${request.id} tool=${input.tool} owner=${input.userId} conversation=${input.conversationId} pending`,
  );
  return pollPermissionRequest(identity, request.id, input.waitMs ?? PERMISSION_WAIT_MS);
}

/**
 * Waits on one permission request's decision (the creating
 * call's wait, and — cycle 127 — a joined re-issued call's wait
 * on the same row). The claim UPDATE is the arbiter against the
 * resumption dispatcher and against any other waiter on the row:
 * exactly one path spends the approval, and a waiter that loses
 * the claim resolves as "pending" (the operation is being
 * handled; its outcome is reported in the conversation).
 */
async function pollPermissionRequest(
  identity: { tenantId: string; userId: string },
  requestId: string,
  waitMs: number,
): Promise<BridgeAuthorization> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    const current = getPermissionRequest(identity, requestId);
    if (!current || current.status === "pending") continue;
    if (current.status === "expired") {
      // The request outlived its 24 h TTL undecided (cycle 126):
      // the card is dead, so the call is refused with the true
      // reason rather than left hanging on a decision that can
      // no longer be taken. Expiry never authorizes anything.
      console.info(`[PERMISSIONS] request=${requestId} expired before a decision -> denied`);
      return {
        decision: "deny",
        reason: "the permission request expired before the user decided.",
      };
    }
    if (current.status === "allowed") {
      // The claim is the arbiter (cycle 126): if the resumption
      // dispatcher already claimed this approval (it executes the
      // stored payload and reports the outcome), this call must
      // not execute a second copy — it resolves as "pending",
      // which tells the agent the operation is being handled.
      if (!markRequestConsumed(requestId)) {
        console.info(`[PERMISSIONS] request=${requestId} already claimed by the resumption dispatcher`);
        return { decision: "pending", requestId };
      }
      console.info(`[PERMISSIONS] request=${requestId} decision=${current.decision} -> allowed`);
      return { decision: "allow" };
    }
    console.info(`[PERMISSIONS] request=${requestId} decision=${current.decision} -> denied`);
    return {
      decision: "deny",
      reason: "denied by the user in the conversation's permission card.",
    };
  }
  console.info(`[PERMISSIONS] request=${requestId} still pending after the wait; the card remains in the conversation`);
  return { decision: "pending", requestId };
}

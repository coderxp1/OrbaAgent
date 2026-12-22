import { createHash, randomUUID } from "node:crypto";
import { getChatRunStore } from "./chat-runs";
import {
  type PermissionPayload,
  type PolicyMode,
  type TaskGrant,
  consumeOneShotGrant,
  createPermissionRequest,
  findDispatchedPermissionRequest,
  findJoinablePermissionRequest,
  getPermissionRequest,
  getTaskGrant,
  getToolPolicy,
  markRequestConsumed,
  permissionSummaryHash,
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
  { pattern: /\bgit\s+push\s+[^|]*--force/i, label: "force-pushes git history" },
  { pattern: /\bgit\s+reset\s+--hard/i, label: "discards work with git reset --hard" },
  {
    pattern: /\b(drop\s+table|drop\s+database|truncate\s+table)\b/i,
    label: "drops or truncates database data",
  },
  {
    pattern: /(curl|wget)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh)\b/i,
    label: "pipes a download straight into a shell",
  },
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
    (operand) => operand.includes("*") || (operand.startsWith("/") && !operand.startsWith("/tmp/")),
  );
  return risky ? "force-deletes files" : null;
}

/**
 * Canonical destructive-core key (cycle 128). Cycle 127 joins a
 * re-issued call only when the command text is byte-identical
 * (summary hash). A live re-proof showed the resumed agent
 * re-issuing the SAME operation with DIFFERENT text — the
 * original ran
 *   sh -c rm -rf retest-drafts; echo exit=$?; ls -la; test -e retest-drafts && echo STILL_EXISTS || echo GONE
 * and the resumed run issued
 *   sh -c rm -rf retest-drafts && ls -la
 * — and two pending cards resulted. The side effect is the same;
 * only the read-only verification segments around it changed.
 *
 * The core key names that shared side effect: the tool plus the
 * sorted, normalized operand set of the command's ONE recursive
 * rm invocation. It is computed only when the command is exactly
 * that shape:
 *  - after unwrapping `sh -c` bodies and splitting the compound
 *    on ;, && and || (quote-aware), EXACTLY ONE segment is a
 *    destructive segment — a segment consisting solely of one
 *    rm invocation carrying a recursive flag (-r/-R/-rf/-fr/…
 *    or --recursive), judged with the same tokenizer the
 *    operand classifier uses;
 *  - EVERY other segment is read-only by the conservative test
 *    below: it matches no verb-only destructive pattern, names
 *    no side-effecting or unclassifiable verb (any other rm,
 *    mv, cp, chmod, chown, dd, tee, kill, mkdir, touch, curl,
 *    an interpreter, a package runner, …), performs no in-place
 *    edit, runs no mutating git/find operation, and redirects
 *    output only to /dev/null or an fd. When in doubt a segment
 *    is NOT read-only and no key is produced.
 * Zero or ≥2 destructive segments, or any non-read-only extra
 * segment, yields null — cycle 127's hash join is then the only
 * join, exactly as before. project_patch_file never has a core
 * key: this cycle covers run_command only.
 */

/** Strips nested `sh -c` / `bash -c` / `zsh -c` / `dash -c`
 *  wrappers (and one layer of whole-body quoting) so the inner
 *  compound is what gets segmented. */
function unwrapShellCommand(command: string): string {
  let body = command.trim();
  for (let depth = 0; depth < 3; depth++) {
    const match = /^(?:[^\s]*\/)?(?:sh|bash|zsh|dash)\s+-c\s+([\s\S]+)$/.exec(body);
    if (!match) break;
    body = match[1].trim();
    if (
      body.length >= 2 &&
      (body[0] === '"' || body[0] === "'") &&
      body[body.length - 1] === body[0]
    ) {
      body = body.slice(1, -1).trim();
    }
  }
  return body;
}

/** Splits a compound command on ;, &&, || and newlines that sit
 *  outside quotes, so a separator inside a quoted string never
 *  invents a segment. A single | is NOT a separator (the
 *  existing classifiers treat a pipe as part of one segment). */
function splitCompoundCommand(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[++i];
      continue;
    }
    if (ch === ";" || ch === "\n") {
      segments.push(current);
      current = "";
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      segments.push(current);
      current = "";
      i++;
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      segments.push(current);
      current = "";
      i++;
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

/**
 * Verbs whose presence anywhere in an extra segment means the
 * segment can have side effects (or executes something
 * unclassifiable), so the segment is not read-only. Deliberately
 * broad: a false "not read-only" verdict only costs a core key
 * (the call falls back to cycle 127 behaviour), while a false
 * "read-only" verdict could join two genuinely different
 * operations onto one approval.
 */
const NON_READ_ONLY_SEGMENT_PATTERNS: RegExp[] = [
  /\brm\b/,
  /\bmv\b/,
  /\bcp\b/,
  /\bchmod\b/,
  /\bchown\b/,
  /\bdd\b/,
  /\btee\b/,
  /\bkill\b/,
  /\bpkill\b/,
  /\bmkdir\b/,
  /\brmdir\b/,
  /\btouch\b/,
  /\bln\b/,
  /\binstall\b/,
  /\btruncate\b/,
  /\bshred\b/,
  /\bmkfifo\b/,
  /\bcurl\b/,
  /\bwget\b/,
  /\bxargs\b/,
  /\btar\b/,
  /\bzip\b/,
  /\bunzip\b/,
  /\bpython3?\b/,
  /\bnode\b/,
  /\bdeno\b/,
  /\bbun\b/,
  /\bperl\b/,
  /\bruby\b/,
  /\bphp\b/,
  /\bbash\b/,
  /\bzsh\b/,
  /\bdash\b/,
  /\bsh\b/,
  /\beval\b/,
  /\bexec\b/,
  /\bsource\b/,
  /\bnpm\b/,
  /\bnpx\b/,
  /\byarn\b/,
  /\bpnpm\b/,
  /\bbunx\b/,
  /\bssh\b/,
  /\bscp\b/,
  /\brsync\b/,
  /\bsudo\b/,
  /\bgit\s+(?:checkout|switch|restore|clean|commit|stash|pull|merge|rebase|reset|push|add|rm|mv|cherry-pick|revert|apply|am)\b/,
  /\bfind\b[^|;&]*\s-(?:delete|exec|execdir|ok|okdir|fprintf)\b/,
  /\b[gm]?awk\b[^|;&]*\binplace\b/,
];

/** True when the segment redirects output to a real file.
 *  Redirection to /dev/null, fd duplication (2>&1) and fd
 *  closure (>&-) are not writes. */
function segmentWritesToFile(segment: string): boolean {
  for (const match of segment.matchAll(/>>?\s*([^\s|;&]+)/g)) {
    const target = match[1];
    if (target.startsWith("&") || target === "-") continue;
    if (target !== "/dev/null") return true;
  }
  for (const match of segment.matchAll(/&>>?\s*([^\s|;&]+)/g)) {
    if (match[1] !== "/dev/null") return true;
  }
  return false;
}

/**
 * The exact read-only rule for extra segments (cycle 128): a
 * segment is read-only only when it matches NO verb-only
 * destructive pattern, names NO side-effecting or unclassifiable
 * verb, performs no in-place sed edit, does not source a file,
 * and writes output only to /dev/null or an fd. Anything else —
 * including anything unparseable — is not read-only.
 */
function segmentIsReadOnly(segment: string): boolean {
  for (const { pattern } of DESTRUCTIVE_PATTERNS) {
    if (pattern.test(segment)) return false;
  }
  for (const pattern of NON_READ_ONLY_SEGMENT_PATTERNS) {
    if (pattern.test(segment)) return false;
  }
  const sed = /\bsed\s+([^|;&]*)/.exec(segment);
  if (
    sed &&
    invocationOperands(sed[1]).flags.some((flag) => flag === "--in-place" || /^-[a-z]*i/.test(flag))
  ) {
    return false;
  }
  if (/^\.\s/.test(segment.trim())) return false;
  if (segmentWritesToFile(segment)) return false;
  return true;
}

/**
 * The operands of a segment that consists SOLELY of one rm
 * invocation with a recursive flag, or null. A segment with
 * anything around the invocation (a pipe, a prefix command, a
 * redirect) is not a clean destructive segment; the read-only
 * test then rejects it too (it names rm), so the command gets
 * no core key.
 */
function recursiveRmSegmentOperands(segment: string): string[] | null {
  const match = /^rm\s+([^|;&]*)$/.exec(segment.trim());
  if (!match) return null;
  const { flags, operands } = invocationOperands(match[1]);
  const recursive = flags.some((f) => /^-[a-z]*r/i.test(f) || f === "--recursive");
  if (!recursive || operands.length === 0) return null;
  // A shell metacharacter inside an "operand" means the segment
  // is not a plain invocation after all (a redirect the splitter
  // left attached, an fd juggling token): not a clean core.
  if (operands.some((operand) => /[><|&]/.test(operand))) return null;
  return operands;
}

/** Operand normalization for the core key: surrounding quotes
 *  off, leading ./ resolved away, trailing slashes stripped. */
function normalizeCoreOperand(operand: string): string {
  let clean = operand.replace(/^["']+|["']+$/g, "");
  while (clean.startsWith("./")) clean = clean.slice(2);
  while (clean.length > 1 && clean.endsWith("/")) clean = clean.slice(0, -1);
  return clean;
}

export function destructiveCoreKey(tool: string, command: string): string | null {
  if (tool !== "project_run_command") return null;
  let coreOperands: string[] | null = null;
  for (const raw of splitCompoundCommand(unwrapShellCommand(command))) {
    const segment = raw.trim();
    if (!segment) continue;
    const operands = recursiveRmSegmentOperands(segment);
    if (operands) {
      if (coreOperands) return null; // a second destructive segment
      coreOperands = operands;
      continue;
    }
    if (!segmentIsReadOnly(segment)) return null;
  }
  if (!coreOperands) return null;
  const normalized = [...new Set(coreOperands.map(normalizeCoreOperand))].sort();
  if (normalized.length === 0 || normalized.some((operand) => operand.length === 0)) return null;
  return `core:${createHash("sha256")
    .update(`${tool}\n${normalized.join("\n")}`)
    .digest("hex")}`;
}

/**
 * Power-state verbs (cycle 150). shutdown/poweroff/reboot used
 * to be verb-only patterns, but a bare \b match cannot tell the
 * power binary in command position from a method call on an
 * object — and the canonical local-server QA recipe an agent
 * writes by heredoc (http.server + Playwright) ends with
 * server.shutdown(), so a routine self-check carded as "changes
 * the machine's power state" (attempt 22 build 4: the card landed
 * on the final completion pass's last verification step, with the
 * tab closed). Each standalone occurrence is now judged on its
 * own syntax, the way cycle 126 taught the classifier to judge
 * recursive deletes on their operands:
 *
 *  - a method call — a receiver immediately before the verb
 *    (server.shutdown(), this.reboot()) — operates on that
 *    object; it cannot power off the machine, and does not gate;
 *  - every other standalone occurrence still gates: command
 *    position (shutdown -h now, sudo reboot, systemctl
 *    poweroff), quoted or wrapped invocations
 *    (os.system("shutdown -h"), subprocess.run(["reboot"])),
 *    script bodies, and paths (./shutdown). A dot anywhere else
 *    in the line does not exempt anything, and neither does a
 *    bare shutdown() with no receiver — when in doubt, the
 *    command asks.
 */
function powerStateLabel(command: string): string | null {
  for (const match of command.matchAll(/\b(shutdown|poweroff|reboot)\b/gi)) {
    if (!isPowerMethodCall(command, match.index, match.index + match[0].length)) {
      return "changes the machine's power state";
    }
  }
  return null;
}

/**
 * True only for method-call syntax: a receiver ending right
 * before the dot (an identifier character, or a call/index close
 * — server…, foo()…, handlers[0]…) and call parentheses right
 * after the verb.
 */
function isPowerMethodCall(command: string, start: number, end: number): boolean {
  if (start < 2 || command[start - 1] !== ".") return false;
  if (!/[\w$)\]]/.test(command[start - 2])) return false;
  return /^\s*\(/.test(command.slice(end));
}

export function destructiveCommandLabel(argv: string[]): string | null {
  const command = argv.join(" ");
  for (const { pattern, label } of DESTRUCTIVE_PATTERNS) {
    if (pattern.test(command)) return label;
  }
  const power = powerStateLabel(command);
  if (power) return power;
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

/**
 * The task grant (core engine F2, CORE-ENGINE-DESIGN.md §2)
 * that applies to this call, or null. A stored grant applies
 * only while its run is still running: the chat-run journal is
 * the single source of truth for the task's lifetime, so a
 * finished run's grants are inert, an interrupted run's grants
 * are inert while it is interrupted, and a resumed run's grants
 * apply again — the task itself resumed. The check is
 * fail-closed: if the run record cannot be read, the grant does
 * not apply and the call follows the ordinary flow (it asks);
 * a liveness failure never becomes a silent allow.
 */
function liveTaskGrant(
  identity: { tenantId: string; userId: string },
  conversationId: string,
  runId: string | undefined,
  tool: string,
): TaskGrant | null {
  if (!runId) return null;
  const grant = getTaskGrant(identity, runId, tool);
  if (!grant) return null;
  try {
    const store = getChatRunStore();
    if (!store) return null;
    const live = store
      .listForConversation(conversationId, identity.tenantId, identity.userId)
      .some((run) => run.runId === runId && run.status === "running");
    return live ? grant : null;
  } catch {
    return null;
  }
}

/**
 * The live task grant for one call, exposed for the capability
 * router (core engine F1): its denied-means-denied filter must
 * apply exactly the F2 semantics — the grant applies only while
 * its run is running, read from the chat-run journal, and a
 * liveness failure never becomes a silent allow (or, here, a
 * silent deny: an unreadable journal makes the grant inert and
 * the ordinary flow decides).
 */
export function liveTaskGrantForTool(
  identity: { tenantId: string; userId: string },
  conversationId: string,
  runId: string | undefined,
  tool: string,
): TaskGrant | null {
  return liveTaskGrant(identity, conversationId, runId, tool);
}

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
 *
 * Cycle 128: when the hash lookup misses, a call whose command
 * has a canonical destructive-core key (see destructiveCoreKey)
 * also joins — or is resolved as already dispatched by — a row
 * in the same conversation carrying the same core key. The
 * resumed agent re-issues the same operation with different
 * read-only segments around the destructive core; the core is
 * the side effect the user is being asked about, so one card
 * covers both texts. The ORIGINAL row's stored payload remains
 * the dispatch payload. One considered consequence: if the
 * in-band poll on the joined row wins the claim, the agent
 * proceeds to run its OWN (second) command text — acceptable
 * because its destructive core is identical to the approved one
 * and every other segment in it is read-only by the conservative
 * classification, so the only side effect is the approved one.
 *
 * Core engine F2: at the decision point (and only there), a
 * live task grant for this run and tool decides without a card:
 * "Allow for this task" releases every later gated call for the
 * tool in the run, "Deny for this task" refuses them. The grant
 * layer sits strictly below the standing policy: a standing
 * deny has already returned before the grant is consulted, and
 * no task grant can override it. Grant lifetime is the run's
 * lifetime, read from the chat-run journal at this moment —
 * see liveTaskGrant and CORE-ENGINE-DESIGN.md §2.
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

  // Core engine F2: the task-grant layer. The standing deny
  // above has already returned, and it is never overridden —
  // a task grant lives strictly below it. The grant is
  // consulted exactly here, at the decision point: operations
  // that never need a decision are untouched by it, in both
  // directions. A live "allow" grant releases this and every
  // later gated call for the tool in this run without a card;
  // a live "deny" grant refuses without re-asking a question
  // the user already answered for this task.
  const taskGrant = liveTaskGrant(identity, input.conversationId, input.runId, input.tool);
  if (taskGrant?.mode === "deny") {
    console.info(
      `[PERMISSIONS] tool=${input.tool} owner=${input.userId} conversation=${input.conversationId} run=${input.runId} denied by the task grant for this run`,
    );
    return {
      decision: "deny",
      reason: "denied for this task by the user's earlier decision in this run (permission card).",
    };
  }
  if (taskGrant?.mode === "allow") {
    console.info(
      `[PERMISSIONS] tool=${input.tool} owner=${input.userId} conversation=${input.conversationId} run=${input.runId} allowed by the task grant for this run`,
    );
    return { decision: "allow" };
  }

  const summaryHash = permissionSummaryHash(input.tool, input.summary);
  const scope = { conversationId: input.conversationId, tool: input.tool, summaryHash };
  // Cycle 128: the canonical destructive-core key for this
  // command, when it has one (run_command only). Computed once:
  // it drives the core-join lookups below and is stored on a
  // newly created row so later variant re-issues can find it.
  const coreKey = destructiveCoreKey(input.tool, input.summary);
  const coreScope = coreKey
    ? { conversationId: input.conversationId, tool: input.tool, coreKey }
    : null;

  // Cycle 127: join a live request for the identical operation
  // in this conversation (still pending, or decided "allow once"
  // but unspent) instead of creating a duplicate row. The joined
  // call polls the existing row under the same wait semantics
  // and the same claim arbitration as a call that created it, so
  // one decision releases every waiter consistently and the
  // operation still executes exactly once. The existing row's
  // stored payload stays the execution payload (identical by
  // hash). Cycle 128: on a hash miss, the same join is attempted
  // by core key — the re-issue's text differs, but its
  // destructive core is the operation the original card asks
  // about, and the original row's payload stays the dispatch
  // payload.
  let joinable = findJoinablePermissionRequest(identity, scope);
  let joinedByCore = false;
  if (!joinable && coreScope) {
    joinable = findJoinablePermissionRequest(identity, coreScope);
    joinedByCore = joinable !== null;
  }
  if (joinable) {
    console.info(
      `[PERMISSIONS] request=${joinable.id} tool=${input.tool} owner=${input.userId} conversation=${input.conversationId} joined by a re-issued ${joinedByCore ? "core-equivalent" : "identical"} call`,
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
  // handled. Cycle 128: the same guard by core key, so a variant
  // re-issue of an already-dispatched operation is also resolved
  // as handled instead of raising a duplicate card.
  let dispatched = findDispatchedPermissionRequest(identity, scope);
  if (!dispatched && coreScope) {
    dispatched = findDispatchedPermissionRequest(identity, coreScope);
  }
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
    coreKey,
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
        console.info(
          `[PERMISSIONS] request=${requestId} already claimed by the resumption dispatcher`,
        );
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
  console.info(
    `[PERMISSIONS] request=${requestId} still pending after the wait; the card remains in the conversation`,
  );
  return { decision: "pending", requestId };
}

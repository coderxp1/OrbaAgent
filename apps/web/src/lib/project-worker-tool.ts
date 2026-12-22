import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ITool } from "@orbaagent/agent-runtime";
import type { CallerIdentity, ToolDefinition } from "@orbaagent/shared";
import {
  executableAvailability,
  projectCommandEndpoint,
  projectCommandRequest,
  projectResultSignatureHeader,
  unavailableExecutableMessage,
  verifyProjectResult,
} from "@orbaagent/shared/project-worker-protocol";

import { startProjectDispatch } from "./project-worker-state";
import { dispatchProjectOverSsh } from "./project-worker-ssh";
import { getWorkerCapabilities, type WorkerCapabilities } from "./project-worker-capabilities";

/**
 * Project worker tools: project_run_command (general execution) and
 * project_patch_file (validated source editing). Both ride the same
 * signed dispatch to the isolated execution worker; the shared gate
 * and transport live here so the two tools can never drift apart in
 * authorization or authentication.
 */

interface WorkerShared {
  tenantId: string;
  userId: string;
  agentRunId: string;
  conversationId: string;
  stateDb: string;
  keyFile: string;
  sshConfig?: string;
  origin?: URL;
  vmDirect: boolean;
  leaseMs: number;
  deadlineMs: number;
  env: Readonly<Record<string, string | undefined>>;
}

function workerShared(
  identity: Pick<CallerIdentity, "tenantId" | "userId" | "authenticated">,
  agentRunId: string,
  conversationId: unknown,
  env: Readonly<Record<string, string | undefined>>,
): WorkerShared | undefined {
  if (
    env.ORBA_PROJECT_WORKER_ENABLED !== "true" ||
    !identity.authenticated ||
    identity.userId !== env.ORBA_PROJECT_WORKER_USER ||
    identity.tenantId !== env.ORBA_PROJECT_WORKER_TENANT ||
    !env.ORBA_PROJECT_WORKER_KEY_FILE ||
    !env.ORBA_PROJECT_WORKER_STATE_DB ||
    (!env.ORBA_PROJECT_WORKER_ORIGIN && !env.ORBA_PROJECT_WORKER_SSH_CONFIG_FILE)
  )
    return undefined;
  if (typeof conversationId !== "string" || !/^session_[0-9]{13}$/.test(conversationId))
    return undefined;
  const sshConfig = env.ORBA_PROJECT_WORKER_SSH_CONFIG_FILE;
  const origin = URL.parse(env.ORBA_PROJECT_WORKER_ORIGIN ?? "");
  if (
    !sshConfig && (!origin ||
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash)
  )
    return undefined;
  // Execution profile: the default sandbox profile is the offline
  // pilot (short leases, no network). The vm-direct profile is the
  // staging engineering environment: commands run as root inside an
  // isolated disposable VM with internet access, so dependencies and
  // system packages can be installed and builds can run to completion.
  const vmDirect = env.ORBA_PROJECT_WORKER_PROFILE === "vm-direct";
  return {
    tenantId: identity.tenantId,
    userId: identity.userId,
    agentRunId,
    conversationId,
    stateDb: env.ORBA_PROJECT_WORKER_STATE_DB,
    keyFile: env.ORBA_PROJECT_WORKER_KEY_FILE,
    sshConfig,
    origin: origin ?? undefined,
    vmDirect,
    leaseMs: vmDirect ? 540_000 : 20_000,
    deadlineMs: vmDirect ? 540_000 : 42_000,
    env,
  };
}

interface WorkerResult {
  code: number | null;
  signal: string | null;
  interrupted?: string;
  stdout: { text: string };
  stderr: { text: string };
}

/**
 * One signed command dispatch to the worker. Throws on transport or
 * authentication failure (outcome unknown); a completed dispatch
 * returns the worker's verified result, whatever its exit code.
 */
async function dispatchWorkerCommand(
  shared: WorkerShared,
  argv: string[],
  signal: AbortSignal,
): Promise<{ result: WorkerResult; requestId: string }> {
  const key = await readFile(shared.keyFile);
  const requestId = randomUUID();
  const dispatch = startProjectDispatch(shared.stateDb, {
    tenant: shared.tenantId, owner: shared.userId, conversation: shared.conversationId, run: shared.agentRunId, request: requestId,
  });
  dispatch.running();
  try {
    // vm-direct only: the deployment's GitHub token (when a token
    // file is configured) rides inside the signed request envelope
    // and is exposed to the command as ORBA_GIT_TOKEN; the worker
    // turns it into git authentication via an askpass helper and
    // never writes it to disk.
    let requestEnv: Record<string, string> | undefined;
    if (shared.vmDirect) {
      requestEnv = { CI: "true" };
      const tokenFile = shared.env.ORBA_PROJECT_WORKER_GIT_TOKEN_FILE;
      if (tokenFile) {
        const token = (await readFile(tokenFile, "utf8")).trim();
        if (token) requestEnv.ORBA_GIT_TOKEN = token;
      }
    }
    const command = projectCommandRequest(key, {
      tenantId: shared.tenantId,
      taskId: dispatch.project,
      requestId,
      expiresAt: Date.now() + shared.leaseMs,
      argv,
      ...(requestEnv ? { env: requestEnv } : {}),
    });
    if (Buffer.byteLength(command.body) > 32 * 1024) throw new Error("Worker request exceeds limit");
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(shared.deadlineMs)]);
    const response = shared.sshConfig
      ? await dispatchProjectOverSsh(shared.sshConfig, command, deadline, "command", shared.deadlineMs)
      : await fetch(new URL(projectCommandEndpoint, shared.origin!), {
          ...command,
          redirect: "error",
          signal: deadline,
        });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Project worker rejected the command");
    }
    const body = await response.text();
    if (!verifyProjectResult(key, body, response.headers.get(projectResultSignatureHeader)))
      throw new Error("Project worker result could not be authenticated");
    const { requestId: received, result } = JSON.parse(body);
    if (
      received !== requestId ||
      !result ||
      (result.code !== null && !Number.isInteger(result.code)) ||
      typeof result.stdout?.text !== "string" ||
      typeof result.stderr?.text !== "string"
    )
      throw new Error("Invalid project worker result");
    const success = result.code === 0 && result.signal === null && result.interrupted === undefined;
    const outcome = success ? "completed" : result.interrupted === "cancelled" ? "cancelled" : "failed";
    try {
      dispatch.finish(outcome, result.code);
    } catch {
      // The row may have been marked 'interrupted' while this
      // command was still executing (the stale-dispatch sweep
      // cannot see the worker). The signed worker result is the
      // truth: reconcile the record to it instead of failing a tool
      // call whose work verifiably happened, and instead of leaving
      // the record permanently diverged from the worker's replay
      // checkpoint, which names exactly this dispatch when its
      // command exited 0 (the divergence wedged delivery review
      // for the Form & Fold project on 2026-12-09).
      if (!dispatch.reconcile(outcome, result.code))
        throw new Error("Invalid worker dispatch transition");
      console.info(`[WORKER] dispatch ${requestId} record reconciled to ${outcome} after a mid-flight interruption mark`);
    }
    return { result: result as WorkerResult, requestId };
  } catch (error) {
    try { dispatch.finish("interrupted"); } catch { /* Leave unresolved work for reconciliation. */ }
    throw error;
  }
}

/**
 * Platform seal dispatch (cycle 134): one trivially succeeding
 * command (`true`) issued by the bridge review through the normal
 * bridge path — same env/identity gate, same signed dispatch,
 * same journal transitions as an agent command — so the worker's
 * replay checkpoint and the store's newest-verified pointer both
 * advance to a fresh dispatch over the workspace exactly as it
 * stands. The review needs this when the checkpoint names a
 * settled-but-not-verified dispatch (the run's final command
 * exited non-zero): that anchor's snapshot passes every content
 * gate but the publication guard can never accept its row, and
 * the newest verified dispatch behind it can never be fetched
 * (the worker serves only the checkpoint). The seal mutates
 * nothing; the review re-fetches and requires byte-identical
 * content before publishing under the seal dispatch.
 *
 * Returns the seal dispatch's id, or null when the bridge path
 * is not configured for this tenant/user (the review then falls
 * back to its honest refusal). Throws on transport failure, like
 * any dispatch; the caller treats that as a failed seal.
 */
export async function dispatchProjectSealCommand(
  args: { tenantId: string; userId: string; conversationId: string; runId: string },
  signal: AbortSignal,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string | null> {
  const shared = workerShared(
    { tenantId: args.tenantId, userId: args.userId, authenticated: true },
    args.runId,
    args.conversationId,
    env,
  );
  if (!shared) return null;
  const { result, requestId } = await dispatchWorkerCommand(shared, ["true"], signal);
  return result.code === 0 && result.signal === null && result.interrupted === undefined
    ? requestId
    : null;
}

function authorized(shared: WorkerShared, context: { userId: string; tenantId: string; agentRunId: string }): boolean {
  return context.userId === shared.userId && context.tenantId === shared.tenantId && context.agentRunId === shared.agentRunId;
}

export function projectWorkerTool(
  identity: Pick<CallerIdentity, "tenantId" | "userId" | "authenticated">,
  agentRunId: string,
  conversationId: unknown,
  signal: AbortSignal,
  env: Readonly<Record<string, string | undefined>> = process.env,
  capabilitySummary?: string,
): ITool | undefined {
  const shared = workerShared(identity, agentRunId, conversationId, env);
  if (!shared) return undefined;
  const { vmDirect } = shared;

  const name = "project_run_command";
  const definition: ToolDefinition = {
    name,
    description:
      (vmDirect
        ? "Run an argument vector in the private project workspace for this task, as root inside the isolated execution VM. Use for development commands, dependency and system package installation, builds and tests. The VM has internet access (git clone, npm/pnpm install and apt-get all work). For GitHub, this deployment is authorized for the repository phartmann80/orba-acceptance-test: clone and push it over SSH (git@github.com:phartmann80/orba-acceptance-test.git) — authentication is preconfigured in the execution environment, and no credential appears in the workspace. Public repositories can also be cloned over HTTPS. Commands may run for up to eight minutes. To EDIT an existing file, prefer project_patch_file: it applies exact-match replacements validated on both sides, instead of shell text manipulation. "
        : "Run an argument vector in the private project workspace for this task. Use for development commands and tests. The sandbox has no network access. ") +
      "Only executables actually installed on the worker can run: a command whose executable is not in the worker's reported inventory is rejected before it runs, with the available executables listed." +
      " Each argv entry is limited to 4096 characters: never write or assemble files through shell heredocs, echo or append chunks — create or replace a whole file with project_write_file and edit part of a file with project_patch_file." +
      (capabilitySummary ? " " + capabilitySummary : ""),
    parameters: {
      type: "object",
      properties: {
        argv: {
          type: "array",
          minItems: 1,
          maxItems: 64,
          items: { type: "string", maxLength: 4096 },
        },
      },
      required: ["argv"],
      additionalProperties: false,
    },
  };
  return {
    definition,
    metadata: {
      name,
      description: definition.description,
      parameters: definition.parameters,
      category: "process",
      provider: "native",
      riskTier: "TIER_2_EXEC",
      keywords: ["command", "project", "test", "build", "workspace"],
    },
    async execute(args, context) {
      const base = { name, toolCallId: String(args._toolCallId ?? ""), output: "" };
      if (!authorized(shared, context))
        return { ...base, success: false, error: "Project task authorization mismatch." };
      if (
        !Array.isArray(args.argv) ||
        !args.argv.length ||
        args.argv.length > 64 ||
        args.argv.some((arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > 4096)
      )
        return { ...base, success: false, error: "Invalid command arguments." };
      // Capability gate: the worker's measured inventory decides what may
      // run. If the inventory cannot be obtained the command is not run at
      // all — failing visibly beats guessing a binary and surfacing a bare
      // not-found error from inside the guest.
      let capabilities;
      try {
        capabilities = await getWorkerCapabilities(env, shared.tenantId, signal);
      } catch {
        return {
          ...base, success: false,
          error: "Project worker capabilities could not be determined, so the command was not run. Retry when the worker is reachable.",
        };
      }
      const executable = (args.argv as string[])[0];
      if (executableAvailability(capabilities.executables, executable) === "unavailable")
        return {
          ...base, success: false,
          error: unavailableExecutableMessage(capabilities.executables, executable),
        };
      try {
        signal.throwIfAborted();
        const { result, requestId } = await dispatchWorkerCommand(shared, args.argv as string[], signal);
        const success =
          result.code === 0 && result.signal === null && result.interrupted === undefined;
        return {
          ...base,
          success,
          output: JSON.stringify(result),
          metadata: { dispatchId: requestId, exitCode: result.code },
          ...(success ? {} : { error: "Project command did not complete successfully." }),
        };
      } catch {
        return {
          ...base,
          success: false,
          error: "This single command call failed in transport, so its outcome could not be confirmed — the command may not have run. Your workspace tools remain attached and available: one failed call does not remove them. Check the workspace state with the tools, then continue the assignment — retry the command or use another workspace tool.",
        };
      }
    },
  };
}

// The worker-side applier for project_patch_file. It re-validates every
// replacement against the live file (each find must occur exactly once)
// and writes only when all of them pass, so a file that changed since
// the web side read it can never be half-patched. The job arrives as
// base64 JSON split across argv entries (each within the protocol's
// per-argument limit) and is reassembled before decoding.
//
// Cycle 131 (Costa Azul re-proof forensics): the job also carries
// the SHA-256 of the exact base content the web side validated
// the replacements against, and the applier refuses (PATCH_MISMATCH,
// nothing written) when the live file's hash differs. Before this,
// the applier validated find-counts against whatever content was
// live when it ran: two patches issued in parallel against the
// same base could both "succeed" — the second applying onto the
// first's result and reporting a hash the web side flagged only
// as a confusing content difference, while the agent, composing
// further writes from its stale copy, clobbered accepted work
// with no error anywhere. A patch now applies onto exactly the
// base it was validated against, or it does not apply at all and
// the caller gets the same retryable mismatch as a stale find.
export const PATCH_APPLIER = [
  "import sys,base64,json,hashlib",
  "job=json.loads(base64.b64decode(''.join(sys.argv[1:])))",
  "p=job['path']",
  "c=open(p,encoding='utf-8').read()",
  "if hashlib.sha256(c.encode()).hexdigest()!=job['base']:",
  "    print('PATCH_MISMATCH');sys.exit(3)",
  "for r in job['replacements']:",
  "    if c.count(r['find'])!=1:",
  "        print('PATCH_MISMATCH');sys.exit(3)",
  "    c=c.replace(r['find'],r['replace'])",
  "open(p,'w',encoding='utf-8').write(c)",
  "print('PATCH_OK '+hashlib.sha256(c.encode()).hexdigest())",
].join("\n");

/**
 * Per-file write locks for the patch tool (cycle 131). The worker
 * serializes individual dispatches, but a patch is TWO dispatches
 * (read the base, then apply) — without a lock held across both,
 * a parallel patch to the same file interleaves between them.
 * The base-hash check above turns that interleave into a visible
 * mismatch; this lock removes it for callers in this process
 * (the MCP endpoint and the chat route both run here), so
 * sequential-in-effect patches to one file compose instead of
 * racing. Keyed by tenant, user, conversation and path: patches
 * to different files, projects or owners never wait on each
 * other. Returns the release function; callers must release in a
 * finally block.
 */
const patchFileLocks = new Map<string, Promise<void>>();
export async function acquirePatchFileLock(key: string): Promise<() => void> {
  const prior = patchFileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prior.then(() => gate);
  patchFileLocks.set(key, tail);
  await prior;
  return () => {
    release();
    if (patchFileLocks.get(key) === tail) patchFileLocks.delete(key);
  };
}

const PATCH_PATH_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._\-/]*$/;

export function projectPatchTool(
  identity: Pick<CallerIdentity, "tenantId" | "userId" | "authenticated">,
  agentRunId: string,
  conversationId: unknown,
  signal: AbortSignal,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ITool | undefined {
  const shared = workerShared(identity, agentRunId, conversationId, env);
  if (!shared) return undefined;

  const name = "project_patch_file";
  const definition: ToolDefinition = {
    name,
    description:
      "Edit an existing file in the project workspace with validated exact-match replacements. Each replacement's 'find' text must occur exactly once in the file; the patch is validated against the live file on the worker and either applies completely or not at all, and the result is verified by content hash. Use this to modify source files instead of sed/awk/apply_patch shell manipulation. Paths are relative to the workspace root. To create a file or replace its whole content, use project_write_file — never a cat heredoc via project_run_command (each command argument is capped at 4096 characters).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", maxLength: 512 },
        replacements: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              find: { type: "string", minLength: 1, maxLength: 8192 },
              replace: { type: "string", maxLength: 16384 },
            },
            required: ["find", "replace"],
            additionalProperties: false,
          },
        },
      },
      required: ["path", "replacements"],
      additionalProperties: false,
    },
  };
  return {
    definition,
    metadata: {
      name,
      description: definition.description,
      parameters: definition.parameters,
      category: "process",
      provider: "native",
      riskTier: "TIER_2_EXEC",
      keywords: ["patch", "edit", "file", "project", "source"],
    },
    async execute(args, context) {
      const base = { name, toolCallId: String(args._toolCallId ?? ""), output: "" };
      if (!authorized(shared, context))
        return { ...base, success: false, error: "Project task authorization mismatch." };
      const path = args.path;
      const replacements = args.replacements as { find: unknown; replace: unknown }[] | undefined;
      if (
        typeof path !== "string" ||
        path.length > 512 ||
        !PATCH_PATH_PATTERN.test(path) ||
        path.split("/").includes("..") ||
        !Array.isArray(replacements) ||
        replacements.length < 1 ||
        replacements.length > 20 ||
        replacements.some(
          (r) =>
            !r ||
            typeof r.find !== "string" ||
            typeof r.replace !== "string" ||
            r.find.length < 1 ||
            r.find.length > 8192 ||
            r.replace.length > 16384,
        )
      )
        return { ...base, success: false, error: "Invalid patch arguments." };
      const pairs = replacements as { find: string; replace: string }[];

      // The applier needs python3 and base64 on the worker; check the
      // measured inventory instead of discovering their absence mid-edit.
      let capabilities;
      try {
        capabilities = await getWorkerCapabilities(env, shared.tenantId, signal);
      } catch {
        return {
          ...base, success: false,
          error: "Project worker capabilities could not be determined, so the patch was not attempted. Retry when the worker is reachable.",
        };
      }
      for (const exe of ["python3", "base64"]) {
        if (executableAvailability(capabilities.executables, exe) === "unavailable")
          return {
            ...base, success: false,
            error: unavailableExecutableMessage(capabilities.executables, exe),
          };
      }

      // Cycle 131: hold the per-file lock across the whole
      // read-validate-apply sequence below, so a parallel patch
      // to the same file in this process cannot interleave
      // between this patch's base read and its apply dispatch.
      const releasePatchLock = await acquirePatchFileLock(
        `${shared.tenantId}\0${shared.userId}\0${shared.conversationId}\0${path}`,
      );
      try {
        signal.throwIfAborted();
        // Read the live file (base64 so any content survives the
        // protocol intact) and simulate the patch before sending it:
        // a find that does not occur exactly once fails here, with
        // nothing written.
        const { result: read } = await dispatchWorkerCommand(shared, ["base64", "-w0", "--", path], signal);
        if (read.code !== 0)
          return {
            ...base, success: false,
            output: JSON.stringify(read),
            metadata: { exitCode: read.code },
            error: `Patch not applied: ${path} could not be read on the worker (exit ${read.code}).`,
          };
        const current = Buffer.from(read.stdout.text.replace(/\s+/g, ""), "base64").toString("utf8");
        if (Buffer.byteLength(current) > 512 * 1024)
          return { ...base, success: false, error: "Patch not applied: the file exceeds the patch tool's 512KB limit. Rewrite it in parts with project_run_command instead." };
        let next = current;
        for (const { find, replace } of pairs) {
          const occurrences = next.split(find).length - 1;
          if (occurrences !== 1)
            return {
              ...base, success: false,
              error: `Patch not applied: the find text occurs ${occurrences} times in ${path} (exactly one occurrence is required). Nothing was written. Re-read the file and use a longer, unique find text. Find begins: ${JSON.stringify(find.slice(0, 80))}`,
            };
          next = next.replace(find, replace);
        }
        const expectedHash = createHash("sha256").update(next).digest("hex");

        // Cycle 131: the applier re-checks this base hash against
        // the live file before writing; a file that moved since
        // the read above refuses the patch instead of absorbing
        // it onto unknown content.
        const baseHash = createHash("sha256").update(current).digest("hex");
        const job = Buffer.from(JSON.stringify({ path, replacements: pairs, base: baseHash }), "utf8").toString("base64");
        const chunks: string[] = [];
        for (let i = 0; i < job.length; i += 3800) chunks.push(job.slice(i, i + 3800));
        const { result: applied } = await dispatchWorkerCommand(shared, ["python3", "-c", PATCH_APPLIER, ...chunks], signal);
        const marker = applied.stdout.text.trim();
        if (applied.code === 0 && marker === `PATCH_OK ${expectedHash}`)
          return {
            ...base,
            success: true,
            output: `Patched ${path}: ${pairs.length} replacement(s) applied and verified by content hash.`,
            metadata: { exitCode: 0 },
          };
        if (marker.startsWith("PATCH_OK"))
          return {
            ...base, success: false,
            output: JSON.stringify(applied),
            metadata: { exitCode: applied.code },
            error: `Patch applied to ${path} but the resulting content differs from the validated version (the file changed while patching). Re-read the file before continuing.`,
          };
        if (applied.code === 3 || marker.includes("PATCH_MISMATCH"))
          return {
            ...base, success: false,
            output: JSON.stringify(applied),
            metadata: { exitCode: applied.code },
            error: `Patch not applied: ${path} changed since it was read, so a find text no longer occurs exactly once. Nothing was written. Re-read the file and retry.`,
          };
        return {
          ...base, success: false,
          output: JSON.stringify(applied),
          metadata: { exitCode: applied.code },
          error: "Patch did not complete successfully.",
        };
      } catch {
        return {
          ...base,
          success: false,
          error: "This single patch call failed in transport, so its outcome could not be confirmed — the patch may not have been applied. Your workspace tools remain attached and available: one failed call does not remove them. Re-read the file with the tools to check its state, then continue the assignment — retry the patch or use another workspace tool.",
        };
      } finally {
        releasePatchLock();
      }
    },
  };
}

// Cycle 144 (battery attempt 17 build 2): the whole-file write
// applier. The build-2 agent had to assemble a stylesheet
// through project_run_command heredoc appends capped at 4 KB
// per argument, tracking its own progress with an @@END@@
// build marker; the pass ended with the marker still in the
// file and no responsive rules written. This applier is the
// patch tool's transport pattern turned to whole files, sized
// by the transport's real envelopes: a command dispatch is
// capped at 64 argv entries of at most 4096 characters AND a
// 32 KB signed request body, so no single dispatch can carry
// a whole file of any useful size. The web tier therefore
// assembles the file on the worker across a few dispatches
// inside ONE tool call: "begin" truncates the temp sibling
// and writes the first base64 group, "append" adds each
// further group, and "finish" verifies the assembled temp's
// size and SHA-256 and only then replaces the target
// atomically — a write either lands byte-exact or the target
// is never touched. The worker itself is unchanged: the
// script travels in argv exactly like PATCH_APPLIER, and the
// temp sibling (<path>.orba-assemble) is removed by the
// finish step, or by a best-effort cleanup dispatch when a
// write fails midway.
export const WRITE_APPLIER = [
  "import sys,base64,hashlib,os",
  "mode=sys.argv[1]",
  "if mode=='finish':",
  "    p,tmp,size,sha=sys.argv[2],sys.argv[3],int(sys.argv[4]),sys.argv[5]",
  "    data=open(tmp,'rb').read()",
  "    if len(data)!=size or hashlib.sha256(data).hexdigest()!=sha:",
  "        print('WRITE_MISMATCH');sys.exit(3)",
  "    d=os.path.dirname(p)",
  "    if d: os.makedirs(d,exist_ok=True)",
  "    os.replace(tmp,p)",
  "    print('WRITE_OK '+sha)",
  "else:",
  "    tmp=sys.argv[2]",
  "    data=base64.b64decode(''.join(sys.argv[3:]))",
  "    d=os.path.dirname(tmp)",
  "    if d: os.makedirs(d,exist_ok=True)",
  "    open(tmp,'wb' if mode=='begin' else 'ab').write(data)",
  "    print('WRITE_PART '+str(len(data)))",
].join("\n");

/** Cycle 144: the whole-file write ceiling, stated in the
 * tool description so the limit is known before a call is
 * composed, not discovered from a refusal. 160 KiB is four
 * times the largest file the battery has produced; larger
 * assets reach the workspace through the media tools, not
 * this one. */
export const WRITE_FILE_MAX_BYTES = 160 * 1024;

/** Base64 characters carried per write dispatch. The signed
 * request body is capped at 32 KB; one dispatch group of
 * 24,000 base64 characters (18 KB of content) plus the
 * applier script and envelope stays inside it with margin,
 * split into argv entries of at most 3800 characters. */
const WRITE_GROUP_BASE64_CHARS = 24_000;

/**
 * Cycle 144: the dispatch plan for one whole-file write — the
 * argv of every dispatch, in order (begin, any appends,
 * finish). Exported for the applier tests, which replay the
 * plan against the real Python applier exactly as the tool
 * dispatches it.
 */
export function planWriteDispatches(path: string, bytes: Buffer): string[][] {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const tmp = `${path}.orba-assemble`;
  const encoded = bytes.toString("base64");
  const groups: string[] = [];
  for (let i = 0; i < encoded.length; i += WRITE_GROUP_BASE64_CHARS)
    groups.push(encoded.slice(i, i + WRITE_GROUP_BASE64_CHARS));
  if (!groups.length) groups.push("");
  const chunked = (group: string): string[] => {
    const chunks: string[] = [];
    for (let i = 0; i < group.length; i += 3800) chunks.push(group.slice(i, i + 3800));
    return chunks;
  };
  const plan: string[][] = groups.map((group, index) => [
    "python3", "-c", WRITE_APPLIER, index === 0 ? "begin" : "append", tmp, ...chunked(group),
  ]);
  plan.push(["python3", "-c", WRITE_APPLIER, "finish", path, tmp, String(bytes.length), sha256]);
  return plan;
}

export function projectWriteTool(
  identity: Pick<CallerIdentity, "tenantId" | "userId" | "authenticated">,
  agentRunId: string,
  conversationId: unknown,
  signal: AbortSignal,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ITool | undefined {
  const shared = workerShared(identity, agentRunId, conversationId, env);
  if (!shared) return undefined;

  const name = "project_write_file";
  const definition: ToolDefinition = {
    name,
    description:
      "Create a file in the project workspace, or replace a file's whole content, in ONE operation: pass the complete file content and it is written byte-exact and verified by content hash. This is the way to write whole files — project_run_command arguments are capped at 4096 characters each, so never assemble a file from shell heredoc appends or echo chunks (that is how files end up truncated or carrying leftover build markers). Content limit is 160 KiB per file. To change part of an existing file, use project_patch_file instead. Paths are relative to the workspace root.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", maxLength: 512 },
        content: { type: "string", maxLength: WRITE_FILE_MAX_BYTES },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  };
  return {
    definition,
    metadata: {
      name,
      description: definition.description,
      parameters: definition.parameters,
      category: "process",
      provider: "native",
      riskTier: "TIER_2_EXEC",
      keywords: ["write", "create", "file", "project", "source"],
    },
    async execute(args, context) {
      const base = { name, toolCallId: String(args._toolCallId ?? ""), output: "" };
      if (!authorized(shared, context))
        return { ...base, success: false, error: "Project task authorization mismatch." };
      const path = args.path;
      const content = args.content;
      if (
        typeof path !== "string" ||
        path.length > 512 ||
        !PATCH_PATH_PATTERN.test(path) ||
        path.split("/").includes("..") ||
        typeof content !== "string" ||
        Buffer.byteLength(content, "utf8") > WRITE_FILE_MAX_BYTES
      )
        return {
          ...base, success: false,
          error: `Invalid write arguments: path must be a workspace-relative path and content a complete file of at most ${WRITE_FILE_MAX_BYTES} bytes.`,
        };

      // The applier needs python3 and base64 on the worker; check the
      // measured inventory instead of discovering their absence mid-write.
      let capabilities: WorkerCapabilities;
      try {
        capabilities = await getWorkerCapabilities(env, shared.tenantId, signal);
      } catch {
        return {
          ...base, success: false,
          error: "Project worker capabilities could not be determined, so the write was not attempted. Retry when the worker is reachable.",
        };
      }
      for (const exe of ["python3", "base64"]) {
        if (executableAvailability(capabilities.executables, exe) === "unavailable")
          return {
            ...base, success: false,
            error: unavailableExecutableMessage(capabilities.executables, exe),
          };
      }

      // Writes serialize against patches to the same file (and
      // each other) under the patch tool's per-file lock: a write
      // is a whole-file replace, and interleaving one with a
      // patch's read-apply sequence would recreate the race the
      // lock exists to remove.
      const releasePatchLock = await acquirePatchFileLock(
        `${shared.tenantId}\0${shared.userId}\0${shared.conversationId}\0${path}`,
      );
      try {
        signal.throwIfAborted();
        const bytes = Buffer.from(content, "utf8");
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const tmp = `${path}.orba-assemble`;
        // The assembly dispatches run in order under the
        // per-file lock; the target is touched only by the
        // final dispatch, after the assembled temp verifies.
        // Any failure leaves the target untouched, and the
        // temp sibling is removed best-effort so a failed
        // write leaves no scratch behind.
        const cleanupTemp = async () => {
          try {
            await dispatchWorkerCommand(shared, ["rm", "-f", "--", tmp], signal);
          } catch { /* best effort: a stranded temp is inert scratch */ }
        };
        let lastResult: WorkerResult | null = null;
        for (const argv of planWriteDispatches(path, bytes)) {
          const { result } = await dispatchWorkerCommand(shared, argv, signal);
          lastResult = result;
          if (result.code !== 0) {
            const marker = result.stdout.text.trim();
            await cleanupTemp();
            if (result.code === 3 || marker.includes("WRITE_MISMATCH"))
              return {
                ...base, success: false,
                output: JSON.stringify(result),
                metadata: { exitCode: result.code },
                error: `Write not applied: the content for ${path} failed verification during assembly (size or hash mismatch). Nothing was written to ${path}. Retry the write.`,
              };
            return {
              ...base, success: false,
              output: JSON.stringify(result),
              metadata: { exitCode: result.code },
              error: "Write did not complete successfully.",
            };
          }
        }
        const marker = lastResult?.stdout.text.trim() ?? "";
        if (marker === `WRITE_OK ${sha256}`)
          return {
            ...base,
            success: true,
            output: `Wrote ${path}: ${bytes.length} bytes written in one operation and verified by content hash.`,
            metadata: { exitCode: 0 },
          };
        await cleanupTemp();
        return {
          ...base, success: false,
          output: lastResult ? JSON.stringify(lastResult) : "",
          metadata: { exitCode: lastResult?.code ?? null },
          error: `Write to ${path} finished without the verified completion marker. Re-read the file to check its state before retrying.`,
        };
      } catch {
        return {
          ...base,
          success: false,
          error: "This single write call failed in transport, so its outcome could not be confirmed — the file may not have been written. Your workspace tools remain attached and available: one failed call does not remove them. Re-read the file with the tools to check its state, then continue the assignment — retry the write or use another workspace tool.",
        };
      } finally {
        releasePatchLock();
      }
    },
  };
}

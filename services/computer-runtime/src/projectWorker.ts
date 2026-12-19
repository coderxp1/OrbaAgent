import { renderProjectOverSocket } from "./projectReviewClient.js";
import { receiveProjectAsset, receiveProjectVideoAsset } from "./projectAsset.js";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import {receiveImport} from "./projectImport.js";
import { ProjectSnapshotError, readProjectSnapshot } from "./projectSnapshot.js";
import { runProjectCommand } from "./projectCommand.js";
import { runProjectCommandVm } from "./projectCommandVm.js";

import {
  type ProjectCommandRequest as CommandRequest,
  executableAvailability,
  projectCapabilitiesEndpoint,
  projectCheckpointEndpoint,
  projectCommandEndpoint as endpoint,
  projectCommandSignature as signature,
  projectResultSignature,
  projectResultSignatureHeader,
  unavailableExecutableMessage,
} from "@orbaagent/shared/project-worker-protocol";
import {
  projectWorkerCapabilities,
  type ProjectWorkerCapabilities,
} from "./projectCapabilities.js";

const id = /^[a-zA-Z0-9_-]{1,128}$/;
const snapshotEndpoint = "/v1/project-snapshot";
/** Checkpoint contents are dispatch ids the worker itself wrote:
 * command request ids (validated against the id shape when the
 * command was accepted) or asset-install transfer ids (36-char
 * hyphenated hex, a subset of the same shape). Anything else in
 * the file is corruption, not a checkpoint. */
const checkpointValue = id;

/** The checkpoint query carries scope + lease only, no argv. */
function parseScopeRequest(body: Buffer):
  { tenantId: string; taskId: string; requestId: string; expiresAt: number } | undefined {
  let value: { tenantId?: unknown; taskId?: unknown; requestId?: unknown; expiresAt?: unknown };
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    return;
  }
  if (
    !value ||
    [value.tenantId, value.taskId, value.requestId].some(
      (field) => typeof field !== "string" || !id.test(field),
    ) ||
    !Number.isSafeInteger(value.expiresAt)
  )
    return;
  return value as { tenantId: string; taskId: string; requestId: string; expiresAt: number };
}
const maxBody = 32 * 1024;
const maxTtl = 30_000;
// vm-direct profile: long engineering commands (installs, builds) need
// leases that match the web side's profile timeout.
const maxTtlVm = 900_000;

function parseCommand(body: Buffer): CommandRequest | undefined {
  let value: CommandRequest;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    return;
  }
  if (
    !value ||
    [value.tenantId, value.taskId, value.requestId].some(
      (field) => typeof field !== "string" || !id.test(field),
    ) ||
    !Number.isSafeInteger(value.expiresAt) ||
    !Array.isArray(value.argv) ||
    !value.argv.length ||
    value.argv.length > 64 ||
    value.argv.some((arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > 4096) ||
    (value.env !== undefined &&
      (typeof value.env !== "object" || value.env === null || Array.isArray(value.env) ||
        Object.keys(value.env).length > 16 ||
        Object.entries(value.env).some(
          ([name, v]) => !/^[A-Z][A-Z0-9_]{0,63}$/.test(name) ||
            typeof v !== "string" || v.length > 2048 || v.includes("\0"),
        )))
  )
    return;
  return value;
}

export function projectWorkspace(root: string, tenantId: string, taskId: string) {
  const scope = createHash("sha256")
    .update(JSON.stringify([tenantId, taskId]))
    .digest("hex");
  return join(root, scope);
}

/** Run behind a private authenticated TLS transport. The model never handles the signing key. */
export function createProjectWorker(options: {
  key: Buffer;
  workspaceRoot: string;
  replayRoot: string;
  /** sandbox (default): offline bwrap pilot. vm-direct: root-in-VM
   *  engineering profile for the isolated staging guest. */
  profile?: "sandbox" | "vm-direct";
  execute?: typeof runProjectCommand;
  discoverCapabilities?: () => Promise<ProjectWorkerCapabilities>;
}) {
  if (options.key.length < 32) throw new Error("Worker signing key requires at least 32 bytes");
  const vmDirect = options.profile === "vm-direct";
  const execute = options.execute ?? (vmDirect ? runProjectCommandVm : runProjectCommand);
  const ttlCeiling = vmDirect ? maxTtlVm : maxTtl;
  const discoverCapabilities = options.discoverCapabilities ?? projectWorkerCapabilities;
  let active = false;
  // vm-direct commands may run for minutes (installs, builds): the
  // HTTP request must outlive the longest command budget. The sandbox
  // profile keeps the tight pilot timeout.
  return createServer({ headersTimeout: 5000, requestTimeout: vmDirect ? 960_000 : 10_000 }, async (req, res) => {
    const reply = (status: number, payload: object) => {
      if (!res.destroyed)
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
    };
    const importing = req.url === "/v1/project-import";
    const snapshot = req.url === snapshotEndpoint;
    const capabilitiesRequest = req.url === projectCapabilitiesEndpoint;
    const checkpointRequest = req.url === projectCheckpointEndpoint;
    if (req.method !== "POST" || (!importing && !snapshot && !capabilitiesRequest && !checkpointRequest && req.url !== endpoint)) {
      reply(404, { error: "unknown_endpoint" });
      return;
    }
    const match = /^OrbaWorker ([0-9a-f]{64})$/.exec(req.headers.authorization ?? "");
    if (!match) {
      reply(401, { error: "unauthenticated" });
      return;
    }
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > (importing ? 1450000 : maxBody)) {
          req.destroy();
          return;
        }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const expected = snapshot || importing || capabilitiesRequest || checkpointRequest
        ? createHmac("sha256", options.key).update("POST " + req.url + "\n").update(body).digest()
        : signature(options.key, body);
      if (!timingSafeEqual(Buffer.from(match[1], "hex"), expected)) {
        reply(401, { error: "unauthenticated" });
        return;
      }
      const command = checkpointRequest ? undefined : parseCommand(body);
      const scopeRequest = checkpointRequest ? parseScopeRequest(body) : undefined;
      const request = checkpointRequest ? scopeRequest : command;
      const dispatchId: unknown = snapshot && command ? JSON.parse(body.toString()).dispatchId : undefined;
      if (snapshot && (typeof dispatchId !== "string" || !id.test(dispatchId))) {
        reply(400, { error: "invalid_snapshot_scope" });
        return;
      }
      if (!request) {
        reply(400, { error: "invalid_command" });
        return;
      }
      const ttl = request.expiresAt - Date.now();
      if (ttl <= 0 || ttl > ttlCeiling) {
        reply(403, { error: "expired_or_invalid_lease" });
        return;
      }
      if (active) {
        reply(429, { error: "worker_busy" });
        return;
      }
      active = true;
      try {
        const workspace = projectWorkspace(options.workspaceRoot, request.tenantId, request.taskId);
        const claim = createHash("sha256")
          .update(JSON.stringify([request.tenantId, request.taskId, request.requestId]))
          .digest("hex");
        try {
          await mkdir(join(options.replayRoot, claim), { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          reply(409, { error: "request_already_claimed" });
          return;
        }
        abort.signal.throwIfAborted();
        const checkpoint = join(options.replayRoot, "latest-" + createHash("sha256").update(workspace).digest("hex"));
        let responseBody: string;
        if (capabilitiesRequest) {
          // Read-only inventory report. A failed discovery throws and the
          // request fails visibly; the web side must never guess instead.
          const capabilities = await discoverCapabilities();
          responseBody = JSON.stringify({ requestId: request.requestId, tenantId: request.tenantId,
            taskId: request.taskId, capabilities });
        } else if (checkpointRequest) {
          // Read-only checkpoint report: the dispatch a snapshot
          // request must name right now (the last SETTLED command's
          // request id, or an asset install's transfer id), or null
          // when no settled state exists — a command that was
          // interrupted, was killed, or is still running leaves no
          // checkpoint, and the honest answer is "none". Settled
          // means the process ran to completion, whatever its exit
          // code: the checkpoint attests quiescence and provenance
          // (the workspace is exactly the cumulative result of the
          // dispatches up to and including this one, and nothing is
          // in flight), never quality — whether the settled work is
          // publishable is the review gate's judgement on the
          // snapshot bytes, not the exit code of the agent's last
          // shell probe (cycle 123: run_783fc333's final verification
          // compound ended in `which convert rsvg-convert`, exit 1
          // because the probed tools are absent, and the exit-0 rule
          // destroyed the checkpoint of a complete, correct site in
          // both the build pass and the repair pass). The web tier
          // anchors its delivery review on this value instead of
          // guessing from its own dispatch records, whose states
          // can diverge from the worker's verified outcomes.
          const current = await readFile(checkpoint, "utf8").catch(() => undefined);
          const currentDispatch = current && checkpointValue.test(current.trim())
            ? current.trim()
            : null;
          responseBody = JSON.stringify({ requestId: request.requestId, tenantId: request.tenantId,
            taskId: request.taskId, dispatchId: currentDispatch });
        } else if (importing) {
          const payload = JSON.parse(body.toString());
          const result = payload.action === "asset"
            ? payload.kind === "video"
              ? await receiveProjectVideoAsset(workspace,checkpoint,payload,abort.signal)
              : await receiveProjectAsset(workspace,checkpoint,payload,abort.signal)
            : await receiveImport(options.replayRoot,workspace,body,abort.signal);
          responseBody = JSON.stringify({requestId:request.requestId,tenantId:request.tenantId,taskId:request.taskId,result});
        } else if (snapshot) {
          if (await readFile(checkpoint, "utf8").catch(() => undefined) !== dispatchId) {
            reply(409, { error: "snapshot_dispatch_is_not_current" });
            return;
          }
          let files: Awaited<ReturnType<typeof readProjectSnapshot>>;
          try {
            files = await readProjectSnapshot(workspace, abort.signal);
          } catch (error) {
            // A snapshot refusal carries its concrete reason back
            // to the web tier as a structured body (cycle 111): the
            // catch-all 503 below is for genuine worker failures,
            // and collapsing a size refusal into it is what hid
            // the build-4 delivery failure behind "Snapshot
            // unavailable for this dispatch".
            if (error instanceof ProjectSnapshotError) {
              reply(error.status, { ...error.body });
              return;
            }
            throw error;
          }
          const argv = command?.argv ?? [];
          const review = argv.length === 1 && argv[0] === "review";
          let captures;
          if (review) {
            const entry = files.map(file => file.path).filter(path => /(^|\/)index\.html$/i.test(path))
              .sort((a,b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0];
            if (!entry || !/^[a-zA-Z0-9._/-]+$/.test(entry)) throw new Error("Static preview entry unavailable");
            captures = await renderProjectOverSocket(workspace,entry,abort.signal);
          }
          responseBody = JSON.stringify({ requestId: request.requestId, tenantId: request.tenantId,
            taskId: request.taskId, dispatchId, files, captures });
        } else if (command) {
          // Reject executables the worker does not have before anything
          // runs, with the real inventory as the alternative list. The
          // checkpoint is left untouched: nothing executed, so the last
          // verified state remains the current one.
          const capabilities = await discoverCapabilities();
          if (executableAvailability(capabilities.executables, command.argv[0]) === "unavailable") {
            responseBody = JSON.stringify({ requestId: command.requestId, result: {
              code: 127, signal: null,
              stdout: { text: "", truncated: false },
              stderr: { text: unavailableExecutableMessage(capabilities.executables, command.argv[0]), truncated: false },
            }});
          } else {
            await rm(checkpoint, { force: true });
            if (process.platform === "linux") {
              const checkpointDirectory = await open(options.replayRoot, "r");
              try { await checkpointDirectory.sync(); }
              finally { await checkpointDirectory.close(); }
            }
            await mkdir(workspace, { mode: 0o700, recursive: true });
            const result = await execute(workspace, command.argv, abort.signal, {
              env: command.env,
              deadlineMs: command.expiresAt - Date.now(),
            });
            // Settled (ran to completion, not signal-killed, not
            // interrupted) is what makes this dispatch the
            // checkpoint — NOT its exit code. The checkpoint was
            // deleted before execution, so a dispatch that never
            // settles leaves "none" behind: no snapshot can ever be
            // taken of a state a killed or interrupted command may
            // have half-written. A settled dispatch's state is
            // complete in itself, publishable or not; the review
            // gate judges the bytes (cycle 123).
            if (result.signal === null && !result.interrupted)
              await writeFile(checkpoint, command.requestId, { flag: "wx", mode: 0o600, flush: true });
            responseBody = JSON.stringify({ requestId: command.requestId, result });
          }
        } else {
          reply(400, { error: "invalid_command" });
          return;
        }
        if (!res.destroyed) res.writeHead(200, {
          "content-type": "application/json",
          [projectResultSignatureHeader]: (snapshot || importing || capabilitiesRequest || checkpointRequest
            ? createHmac("sha256", options.key).update("RESULT " + req.url + "\n").update(responseBody).digest()
            : projectResultSignature(options.key, responseBody)).toString("hex"),
        }).end(responseBody);
      } finally {
        active = false;
      }
    } catch {
      reply(503, { error: "worker_execution_unavailable" });
    }
  });
}

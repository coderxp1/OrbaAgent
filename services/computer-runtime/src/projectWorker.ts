import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { runProjectCommand } from "./projectCommand.js";

import {
  type ProjectCommandRequest as CommandRequest,
  projectCommandEndpoint as endpoint,
  projectCommandSignature as signature,
  projectResultSignature,
  projectResultSignatureHeader,
} from "@orbaagent/shared/project-worker-protocol";

const id = /^[a-zA-Z0-9_-]{1,128}$/;
const maxBody = 32 * 1024;
const maxTtl = 30_000;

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
    value.argv.some((arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > 4096)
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
  execute?: typeof runProjectCommand;
}) {
  if (options.key.length < 32) throw new Error("Worker signing key requires at least 32 bytes");
  const execute = options.execute ?? runProjectCommand;
  let active = false;
  return createServer({ headersTimeout: 5000, requestTimeout: 10000 }, async (req, res) => {
    const reply = (status: number, payload: object) => {
      if (!res.destroyed)
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
    };
    if (req.method !== "POST" || req.url !== endpoint) {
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
        if (size > maxBody) {
          req.destroy();
          return;
        }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      if (!timingSafeEqual(Buffer.from(match[1], "hex"), signature(options.key, body))) {
        reply(401, { error: "unauthenticated" });
        return;
      }
      const command = parseCommand(body);
      if (!command) {
        reply(400, { error: "invalid_command" });
        return;
      }
      const ttl = command.expiresAt - Date.now();
      if (ttl <= 0 || ttl > maxTtl) {
        reply(403, { error: "expired_or_invalid_lease" });
        return;
      }
      if (active) {
        reply(429, { error: "worker_busy" });
        return;
      }
      active = true;
      try {
        const workspace = projectWorkspace(options.workspaceRoot, command.tenantId, command.taskId);
        const claim = createHash("sha256")
          .update(JSON.stringify([command.tenantId, command.taskId, command.requestId]))
          .digest("hex");
        try {
          await mkdir(join(options.replayRoot, claim), { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          reply(409, { error: "request_already_claimed" });
          return;
        }
        abort.signal.throwIfAborted();
        await mkdir(workspace, { mode: 0o700, recursive: true });
        const result = await execute(workspace, command.argv, abort.signal);
        const responseBody = JSON.stringify({ requestId: command.requestId, result });
        if (!res.destroyed) res.writeHead(200, {
          "content-type": "application/json",
          [projectResultSignatureHeader]: projectResultSignature(options.key, responseBody).toString("hex"),
        }).end(responseBody);
      } finally {
        active = false;
      }
    } catch {
      reply(503, { error: "worker_execution_unavailable" });
    }
  });
}

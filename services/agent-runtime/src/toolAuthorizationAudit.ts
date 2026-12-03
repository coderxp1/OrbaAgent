import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { AuditEvent } from "@orbaagent/shared";

export function appendToolAuthorization(
  file: string,
  event: AuditEvent,
  workspaceDir: string,
  status: "authorized" | "denied" | "succeeded" | "failed",
): void {
  if (!isAbsolute(file) || !process.getuid || !constants.O_NOFOLLOW)
    throw new Error("Authorization audit requires a private absolute file on a supported host");
  const resource = createHash("sha256")
    .update(JSON.stringify([event.tenantId, workspaceDir]))
    .digest("hex");
  const record = JSON.stringify({
    decisionId: event.id,
    timestamp: new Date().toISOString(),
    tenantId: event.tenantId,
    userId: event.userId,
    runId: event.agentRunId,
    toolName: event.toolName,
    riskTier: event.riskTier,
    resource,
    status,
  });
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT |
    constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077))
      throw new Error("Authorization audit file must be owned by the runtime and private");
    const line = Buffer.from(record + "\n");
    if (writeSync(fd, line) !== line.length) throw new Error("Incomplete authorization audit write");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

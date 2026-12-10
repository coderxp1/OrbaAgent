import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { projectResultSignatureHeader } from "@orbaagent/shared/project-worker-protocol";

/**
 * The snapshot reply carries the whole workspace as base64 JSON:
 * the shared 128 MiB file budget (projectSnapshotMaxBytes) encodes
 * to ~171 MB, so the relay buffer must cover it — at 25 MB every
 * project past ~18 MB of files failed its delivery review with an
 * opaque transport error (benchmark run 9, 2026-12-09), and at
 * 96 MB the 128 MiB budget would have been unreachable for the
 * same reason (cycle 111). Exported so the ceiling chain — worker
 * budget, this buffer, the relay envelope — is pinned by tests:
 * no link may sit below the encoded budget, or a legal workspace
 * becomes unpublishable behind "Private worker transport failed".
 */
export const projectSnapshotTransportMaxBufferBytes = 192 * 1024 * 1024;

/**
 * A snapshot transfer is not a command round-trip: the worker must
 * read, hash and base64-encode up to the full 128 MiB budget, and
 * the reply then crosses an SSH relay and a VM host-forward. The
 * 42 s default below is sized for command/checkpoint replies and
 * killed legal snapshots mid-transfer (battery attempt 10 build 1,
 * 2026-12-10: a 104 MB snapshot reply from a complete,
 * checkpoint-verified workspace died on the transport ceilings
 * while every other link in the chain already allowed it, and no
 * version was ever published). Five minutes bounds a full-budget
 * transfer with wide margin while staying finite; callers with
 * their own tighter signal (the chat route's per-review timeout)
 * still abort earlier through `signal`.
 */
export const projectSnapshotTransportTimeoutMs = 300_000;

const defaultTransportTimeoutMs = 42_000;

export function dispatchProjectOverSsh(
  configFile: string,
  command: { headers: { authorization: string }; body: string },
  signal: AbortSignal,
  operation: "command" | "snapshot" | "import" | "capabilities" | "checkpoint" = "command",
  timeoutMs?: number,
): Promise<Response> {
  if (!isAbsolute(configFile)) throw new Error("Worker SSH configuration path must be absolute");
  const effectiveTimeoutMs =
    timeoutMs ?? (operation === "snapshot" ? projectSnapshotTransportTimeoutMs : defaultTransportTimeoutMs);
  return new Promise((resolve, reject) => {
    const child = execFile("/usr/bin/ssh", [
      "-F", configFile, "-T",
      "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
      "-o", "IdentitiesOnly=yes", "-o", "ClearAllForwardings=yes",
      "-o", "ConnectTimeout=5", "orba-worker-dispatch",
      ...(operation === "command" ? [] : [operation]),
    ], { signal, timeout: effectiveTimeoutMs, killSignal: "SIGKILL", maxBuffer: (operation === "snapshot" ? projectSnapshotTransportMaxBufferBytes : 1 * 1024 * 1024) },
    (error, stdout) => {
      if (error) {
        // Name the overflow when that is what killed the child.
        reject(new Error(
          (error as NodeJS.ErrnoException).code === "ERR_MAX_BUFFER_SIZE"
            ? "Snapshot exceeded the transport size limit"
            : "Private worker transport failed",
        ));
        return;
      }
      try {
        const { status, signature, body } = JSON.parse(stdout);
        if (!Number.isInteger(status) || status < 200 || status > 599 ||
            typeof body !== "string" || (signature !== null && typeof signature !== "string"))
          throw new Error("Invalid relay envelope");
        resolve(new Response(body, {
          status, headers: signature ? { [projectResultSignatureHeader]: signature } : undefined,
        }));
      } catch {
        reject(new Error("Private worker response was invalid"));
      }
    });
    if (!child.stdin) {
      child.kill();
      reject(new Error("Private worker transport input unavailable"));
      return;
    }
    child.stdin.on("error", () => child.kill());
    child.stdin.end(command.headers.authorization.slice("OrbaWorker ".length) + "\n" + command.body);
  });
}

import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { projectResultSignatureHeader } from "@orbaagent/shared/project-worker-protocol";

export function dispatchProjectOverSsh(
  configFile: string,
  command: { headers: { authorization: string }; body: string },
  signal: AbortSignal,
  operation: "command" | "snapshot" | "import" | "capabilities" | "checkpoint" = "command",
  timeoutMs = 42_000,
): Promise<Response> {
  if (!isAbsolute(configFile)) throw new Error("Worker SSH configuration path must be absolute");
  return new Promise((resolve, reject) => {
    const child = execFile("/usr/bin/ssh", [
      "-F", configFile, "-T",
      "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
      "-o", "IdentitiesOnly=yes", "-o", "ClearAllForwardings=yes",
      "-o", "ConnectTimeout=5", "orba-worker-dispatch",
      ...(operation === "command" ? [] : [operation]),
    ], { signal, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: (operation === "snapshot" ? 192 : 1) * 1024 * 1024 },
    (error, stdout) => {
      if (error) {
        // A snapshot carries the whole workspace as base64 JSON:
        // the shared 128 MiB file budget (projectSnapshotMaxBytes)
        // encodes to ~171 MB, so the relay buffer must cover it —
        // at 25 MB every project past ~18 MB of files failed its
        // delivery review with an opaque transport error (benchmark
        // run 9, 2026-12-09), and at 96 MB the 128 MiB budget would
        // have been unreachable for the same reason (cycle 111).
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

// Activation probe for the project worker dispatch path.
//
// Runs INSIDE the web container during deployment activation and proves
// the complete signed dispatch works end to end before the deployment
// is accepted: it asks the worker for its measured capabilities and
// runs one harmless command through the exact SSH transport and signed
// envelope the application uses, verifying both result signatures.
// Any failure exits non-zero; the deployment gateway treats that as an
// activation failure and rolls back. No secret material is printed.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  projectCapabilitiesEndpoint,
  projectCommandRequest,
  projectResultSignatureHeader,
  projectWorkerSignature,
  verifyProjectResult,
  verifyProjectWorkerResult,
} from "/app/packages/shared/dist/lib/project-worker-protocol.js";

const keyFile = process.env.ORBA_PROJECT_WORKER_KEY_FILE;
const sshConfig = process.env.ORBA_PROJECT_WORKER_SSH_CONFIG_FILE;
const tenantId = process.env.ORBA_PROJECT_WORKER_TENANT;
if (!keyFile || !sshConfig || !tenantId) {
  console.error("WORKER_DISPATCH_PROBE_FAILED: worker environment is not configured");
  process.exit(1);
}
const key = await readFile(keyFile);
if (key.length < 32) {
  console.error("WORKER_DISPATCH_PROBE_FAILED: signing key is too short");
  process.exit(1);
}

function dispatch(operation, authorization, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = execFile("/usr/bin/ssh", [
      "-F", sshConfig, "-T",
      "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
      "-o", "IdentitiesOnly=yes", "-o", "ClearAllForwardings=yes",
      "-o", "ConnectTimeout=5", "orba-worker-dispatch",
      ...(operation === "command" ? [] : [operation]),
    ], { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 25 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        // Surface ssh's own diagnostic (connection refused, timeout,
        // host-key or auth failure) so an activation failure is
        // actionable; it never contains key material.
        const detail = String(stderr ?? "").trim().split("\n").filter(Boolean).slice(-2).join(" | ").slice(0, 300);
        return reject(new Error("ssh dispatch failed" + (detail ? ": " + detail : "")));
      }
      try {
        const envelope = JSON.parse(stdout);
        if (!Number.isInteger(envelope.status) || typeof envelope.body !== "string")
          return reject(new Error("invalid relay envelope"));
        resolve(new Response(envelope.body, {
          status: envelope.status,
          headers: envelope.signature ? { [projectResultSignatureHeader]: envelope.signature } : undefined,
        }));
      } catch {
        reject(new Error("invalid relay envelope"));
      }
    });
    child.stdin.on("error", () => child.kill());
    child.stdin.end(authorization.slice("OrbaWorker ".length) + "\n" + body);
  });
}

// Connectivity map (diagnostics): which dispatch endpoints can this
// container actually reach? Printed before the real dispatch so an
// activation failure shows the network facts, not just a timeout.
{
  const { connect } = await import("node:net");
  const { networkInterfaces } = await import("node:os");
  const { readFileSync } = await import("node:fs");
  const ifaces = Object.entries(networkInterfaces())
    .flatMap(([name, addrs]) => (addrs ?? []).filter((a) => a.family === "IPv4" && !a.internal)
      .map((a) => `${name}=${a.address}/${a.cidr?.split("/")[1] ?? "?"}`));
  let gateway = "";
  try {
    for (const line of readFileSync("/proc/net/route", "utf8").split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields[1] === "00000000" && fields[2]) {
        const hex = fields[2];
        gateway = [6, 4, 2, 0].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(".");
      }
    }
  } catch { /* route table unreadable; the interface list still helps */ }
  console.log("container interfaces: " + (ifaces.join(" ") || "none") + (gateway ? ` default-gateway=${gateway}` : ""));
  // Port matrix: the dispatch port on the gateways, plus the host's
  // root-owned sshd (port 22) as the discriminator between a blanket
  // bridge-to-host block and a block specific to the engineering
  // account's own listeners.
  const targets = [
    ["172.19.0.1", 18081], ["172.22.0.1", 18081], ["85.215.156.241", 18081],
    ["172.19.0.1", 22], ["172.22.0.1", 22], ["85.215.156.241", 22],
    ...(gateway ? [[gateway, 18081], [gateway, 22]] : []),
  ];
  const seen = new Set();
  const results = await Promise.all(targets.filter(([h, p]) => {
    const key = `${h}:${p}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(([host, port]) => new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok) => { socket.destroy(); resolve(`${host}:${port}=${ok ? "reachable" : "unreachable"}`); };
    socket.setTimeout(3000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  })));
  console.log("dispatch endpoint connectivity: " + results.join(" "));
}

try {
  // 1) Capabilities: the worker's measured executable inventory.
  const capRequestId = randomUUID();
  const capBody = JSON.stringify({
    tenantId, taskId: "capabilities", requestId: capRequestId,
    expiresAt: Date.now() + 20_000, argv: ["capabilities"],
  });
  const capAuth = "OrbaWorker " + projectWorkerSignature(key, projectCapabilitiesEndpoint, capBody).toString("hex");
  const capResponse = await dispatch("capabilities", capAuth, capBody, 42_000);
  if (!capResponse.ok) throw new Error("capabilities request rejected");
  const capText = await capResponse.text();
  if (!verifyProjectWorkerResult(key, projectCapabilitiesEndpoint, capText, capResponse.headers.get(projectResultSignatureHeader)))
    throw new Error("capabilities result signature invalid");
  const capabilities = JSON.parse(capText).capabilities;
  const executables = capabilities?.executables ?? [];
  console.log(`worker capabilities verified: ${executables.length} executables; node=${capabilities?.versions?.node ?? "?"} git=${capabilities?.versions?.git ?? "?"}`);

  // 2) One harmless signed command through the full path.
  const requestId = randomUUID();
  const command = projectCommandRequest(key, {
    tenantId,
    taskId: "activation-probe",
    requestId,
    expiresAt: Date.now() + 20_000,
    argv: ["/bin/echo", "orba-dispatch-probe"],
  });
  const response = await dispatch("command", command.headers.authorization, command.body, 42_000);
  if (!response.ok) throw new Error("command request rejected");
  const text = await response.text();
  if (!verifyProjectResult(key, text, response.headers.get(projectResultSignatureHeader)))
    throw new Error("command result signature invalid");
  const parsed = JSON.parse(text);
  if (parsed.requestId !== requestId || parsed.result?.code !== 0 ||
      !parsed.result?.stdout?.text?.includes("orba-dispatch-probe"))
    throw new Error("command result did not match the probe");
  console.log("WORKER_DISPATCH_OK");
} catch (error) {
  console.error("WORKER_DISPATCH_PROBE_FAILED:", error instanceof Error ? error.message : "unknown");
  process.exit(1);
}

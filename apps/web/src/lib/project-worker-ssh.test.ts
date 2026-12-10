import { execFile } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  projectResultSignatureHeader,
  projectSnapshotMaxBytes,
} from "@orbaagent/shared/project-worker-protocol";
import {
  dispatchProjectOverSsh,
  projectSnapshotTransportMaxBufferBytes,
  projectSnapshotTransportTimeoutMs,
} from "./project-worker-ssh";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

type ExecCallback = (
  error: (Error & { code?: string }) | null,
  stdout: string,
  stderr: string,
) => void;

interface CapturedCall {
  args: string[];
  options: { timeout?: number; maxBuffer?: number };
}

const captured: CapturedCall[] = [];
let respond: (callback: ExecCallback) => void = (callback) =>
  callback(null, JSON.stringify({ status: 200, signature: null, body: "{}" }), "");

const execFileMock = vi.mocked(execFile);

beforeEach(() => {
  captured.length = 0;
  respond = (callback) =>
    callback(null, JSON.stringify({ status: 200, signature: null, body: "{}" }), "");
  execFileMock.mockReset();
  const impl = (
    _file: string,
    args: string[],
    options: CapturedCall["options"],
    callback: ExecCallback,
  ) => {
    captured.push({ args, options });
    respond(callback);
    return { stdin: { on: vi.fn(), end: vi.fn() }, kill: vi.fn() };
  };
  execFileMock.mockImplementation(impl as unknown as typeof execFile);
});

const command = {
  headers: { authorization: "OrbaWorker " + "a".repeat(64) },
  body: "{}",
};
const signal = () => new AbortController().signal;

describe("dispatchProjectOverSsh transport ceilings", () => {
  it("gives a snapshot dispatch the snapshot timeout and buffer, not the command defaults", async () => {
    const response = await dispatchProjectOverSsh("/tmp/orba-ssh-config", command, signal(), "snapshot");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("{}");
    expect(captured).toHaveLength(1);
    expect(captured[0].options.timeout).toBe(projectSnapshotTransportTimeoutMs);
    expect(captured[0].options.maxBuffer).toBe(projectSnapshotTransportMaxBufferBytes);
    expect(captured[0].args.at(-1)).toBe("snapshot");
  });

  it("keeps the 42s default and 1 MB buffer for command dispatches", async () => {
    await dispatchProjectOverSsh("/tmp/orba-ssh-config", command, signal());
    expect(captured[0].options.timeout).toBe(42_000);
    expect(captured[0].options.maxBuffer).toBe(1024 * 1024);
    expect(captured[0].args.at(-1)).toBe("orba-worker-dispatch");
  });

  it("keeps the 42s default for checkpoint dispatches", async () => {
    await dispatchProjectOverSsh("/tmp/orba-ssh-config", command, signal(), "checkpoint");
    expect(captured[0].options.timeout).toBe(42_000);
    expect(captured[0].options.maxBuffer).toBe(1024 * 1024);
    expect(captured[0].args.at(-1)).toBe("checkpoint");
  });

  it("respects an explicit timeout over the operation default", async () => {
    await dispatchProjectOverSsh("/tmp/orba-ssh-config", command, signal(), "command", 540_000);
    expect(captured[0].options.timeout).toBe(540_000);
    await dispatchProjectOverSsh("/tmp/orba-ssh-config", command, signal(), "snapshot", 5_000);
    expect(captured[1].options.timeout).toBe(5_000);
  });

  it("keeps the snapshot buffer above the encoded snapshot budget", () => {
    // The worker may legally return any workspace up to
    // projectSnapshotMaxBytes of files; base64 inflates that by
    // 4/3 and the relay envelope adds per-file JSON overhead and
    // escaping on top. A buffer below that figure makes a legal
    // workspace unpublishable (attempt 10 build 1, 2026-12-10).
    const encodedBudget = Math.ceil((projectSnapshotMaxBytes * 4) / 3);
    expect(projectSnapshotTransportMaxBufferBytes).toBeGreaterThanOrEqual(encodedBudget + 1024 * 1024);
  });

  it("sizes the snapshot timeout for transfers, not command round-trips", () => {
    // At minimum it must not undercut the chat route's own 120 s
    // per-review signal, which is the tightest caller-side bound.
    expect(projectSnapshotTransportTimeoutMs).toBeGreaterThanOrEqual(120_000);
  });

  it("rejects a dead transport with the generic transport error", async () => {
    respond = (callback) => callback(new Error("ssh exited with 255"), "", "");
    await expect(
      dispatchProjectOverSsh("/tmp/orba-ssh-config", command, signal(), "snapshot"),
    ).rejects.toThrow("Private worker transport failed");
  });

  it("names a buffer overflow instead of collapsing it into the transport error", async () => {
    respond = (callback) =>
      callback(Object.assign(new Error("stdout maxBuffer exceeded"), { code: "ERR_MAX_BUFFER_SIZE" }), "", "");
    await expect(
      dispatchProjectOverSsh("/tmp/orba-ssh-config", command, signal(), "snapshot"),
    ).rejects.toThrow("Snapshot exceeded the transport size limit");
  });

  it("rejects a malformed relay envelope", async () => {
    respond = (callback) => callback(null, "not-json", "");
    await expect(
      dispatchProjectOverSsh("/tmp/orba-ssh-config", command, signal(), "snapshot"),
    ).rejects.toThrow("Private worker response was invalid");
  });

  it("surfaces a signed envelope's status, body and result signature", async () => {
    respond = (callback) =>
      callback(null, JSON.stringify({ status: 429, signature: "ab12cd", body: "busy" }), "");
    const response = await dispatchProjectOverSsh("/tmp/orba-ssh-config", command, signal(), "checkpoint");
    expect(response.status).toBe(429);
    expect(response.headers.get(projectResultSignatureHeader)).toBe("ab12cd");
    expect(await response.text()).toBe("busy");
  });
});

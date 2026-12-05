import { projectCommandRequest } from "@orbaagent/shared/project-worker-protocol";
import { createHmac, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createProjectWorker, projectWorkspace } from "./projectWorker.js";

it("authenticates scoped requests and rejects replays after worker restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "orba-worker-"));
  const replayRoot = join(root, "replay");
  await mkdir(replayRoot);
  const key = randomBytes(32);
  const execute = vi.fn(async () => ({
    code: 0,
    signal: null,
    interrupted: undefined,
    stdout: { text: "verified", truncated: false },
    stderr: { text: "", truncated: false },
  }));
  const command = {
    tenantId: "tenant-a",
    taskId: "job",
    requestId: "id-1",
    expiresAt: Date.now() + 25000,
    argv: ["printf", "verified"],
  };
  const signed = projectCommandRequest(key, command);
  async function withWorker(run: (url: string) => Promise<void>) {
    const server = createProjectWorker({ key, workspaceRoot: root, replayRoot, execute });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await run(
        "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1/project-command",
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }

  try {
    await withWorker(async (url) => {
      const tampered = { ...signed, body: JSON.stringify({ ...command, tenantId: "tenant-b" }) };
      expect((await fetch(url, tampered)).status).toBe(401);
      const expired = projectCommandRequest(key, { ...command, expiresAt: Date.now() - 10 });
      expect((await fetch(url, expired)).status).toBe(403);
      const response = await fetch(url, signed);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ requestId: "id-1", result: { code: 0 } });
      await writeFile(join(projectWorkspace(root, "tenant-a", "job"), "index.html"), "<h1>Actual file</h1>");
      const snapshotBody = JSON.stringify({ ...command, requestId: "snapshot-1", dispatchId: "id-1" });
      const endpoint = "/v1/project-snapshot";
      const signedSnapshot = createHmac("sha256", key).update("POST " + endpoint + "\n").update(snapshotBody).digest("hex");
      const snapshot = await fetch(new URL(endpoint, url), {
        method: "POST", body: snapshotBody, headers: { authorization: "OrbaWorker " + signedSnapshot },
      });
      expect(snapshot.status).toBe(200);
      const rawSnapshot = await snapshot.text();
      expect(snapshot.headers.get("x-orba-worker-result")).toBe(
        createHmac("sha256", key).update("RESULT " + endpoint + "\n").update(rawSnapshot).digest("hex"),
      );
      expect(JSON.parse(rawSnapshot)).toMatchObject({ dispatchId: "id-1", files: [{
        path: "index.html", base64: Buffer.from("<h1>Actual file</h1>").toString("base64"),
      }] });
    });
    await withWorker(async (url) => {
      expect((await fetch(url, signed)).status).toBe(409);
    });
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      projectWorkspace(root, "tenant-a", "job"),
      command.argv,
      expect.any(AbortSignal),
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

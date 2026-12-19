import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { FakeInstallation, KEY, MP4 } from "@orbaagent/agent-runtime/durable-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
import { GET as artifactGet } from "../artifacts/[workspace]/[bundle]/[...relPath]/route";
import { POST as approve } from "./[projectId]/approvals/[approvalId]/route";
import { GET as detail } from "./[projectId]/route";
import { POST as sync } from "./[projectId]/sync/route";
import { POST as createVideo } from "./video/route";

const hash = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const owner = { tenantId: "tenant-a", userId: "alice" };
let root: string;
let fake: FakeInstallation;
const json = (url: string, key: string, body: unknown) =>
  new Request(`https://orbaagent.dev${url}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const get = (url: string, key: string) =>
  new Request(`https://orbaagent.dev${url}`, { headers: { authorization: `Bearer ${key}` } });
const params = <T extends object>(value: T) => ({ params: Promise.resolve(value) });

beforeEach(async () => {
  fake = new FakeInstallation();
  await fake.start();
  root = await mkdtemp(join(tmpdir(), "orba-video-api-"));
  const file = join(root, "projects.sqlite");
  SqliteProjectStore.createIsolated(file, { scope: owner, authorize: () => true }).close();
  const rights = join(root, "rights");
  const footage = Buffer.from("owned synthetic footage");
  const audio = Buffer.from("owned synthetic audio");
  await mkdir(join(rights, "footage"), { recursive: true });
  await mkdir(join(rights, "narration"), { recursive: true });
  await writeFile(join(rights, "footage", "synthetic-01.mp4"), footage);
  await writeFile(join(rights, "narration", "owned.wav"), audio);
  await writeFile(
    join(rights, "RIGHTS.json"),
    JSON.stringify({
      version: 1,
      footage: [
        {
          file: "synthetic-01.mp4",
          sha256: hash(footage),
          license: "owned",
          source: "test",
          rightsHolder: "Orba",
        },
      ],
      narration: [
        { voiceName: "no-voice", provider: "moneyprinterturbo-builtin", rights: "silent" },
        { audioFile: "owned.wav", sha256: hash(audio), provider: "owner", rights: "owned" },
      ],
      fonts: [{ fileName: "BeVietnamPro-Bold.ttf", license: "OFL-1.1", source: "installed" }],
    }),
  );
  await writeFile(join(root, "mpt.key"), `${KEY}\n`, { mode: 0o600 });
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
  vi.stubEnv("ORBA_PROJECT_DB_FILE", file);
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv("ORBA_UPLOAD_DIR", join(root, "uploads"));
  vi.stubEnv("ORBA_MPT_BASE_URL", fake.baseUrl);
  vi.stubEnv("ORBA_MPT_API_KEY_FILE", join(root, "mpt.key"));
  vi.stubEnv("ORBA_MPT_RIGHTS_ROOT", rights);
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({
      [hash("alice")]: owner,
      [hash("bob")]: { tenantId: "tenant-a", userId: "bob" },
      [hash("other")]: { tenantId: "tenant-b", userId: "alice" },
    }),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fake.stop();
  await rm(root, { recursive: true, force: true });
});

describe("user-facing video flow over the real HTTP handlers", () => {
  const body = {
    subject: "Autumn market opening",
    script: "A short, rights-cleared verification script for the autumn market opening.",
  };
  it("request -> approve -> sync -> verified artifact, isolated per owner", async () => {
    const created = await createVideo(json("/api/projects/video", "alice", body));
    expect(created.status).toBe(201);
    const { projectId, approvalId, approvalVersion } = await created.json();
    expect(fake.requests).toHaveLength(0);

    let view = await (
      await detail(get(`/api/projects/${projectId}`, "alice"), params({ projectId }))
    ).json();
    expect(view.approvals[0]).toMatchObject({
      status: "pending",
      tool: "moneyprinterturbo",
      version: 1,
    });
    expect(view.jobs).toEqual([]);

    // Other users (same tenant, other tenant) see nothing and cannot act.
    for (const key of ["bob", "other"]) {
      expect(
        (await detail(get(`/api/projects/${projectId}`, key), params({ projectId }))).status,
      ).toBe(404);
      const denied = await approve(
        json(`/api/projects/${projectId}/approvals/${approvalId}`, key, {
          decision: "approved",
          expectedVersion: 1,
        }),
        params({ projectId, approvalId }),
      );
      expect(denied.status).toBe(404);
      expect(
        (await sync(json(`/api/projects/${projectId}/sync`, key, {}), params({ projectId })))
          .status,
      ).toBe(404);
    }
    expect(fake.requests).toHaveLength(0);

    const decided = await approve(
      json(`/api/projects/${projectId}/approvals/${approvalId}`, "alice", {
        decision: "approved",
        expectedVersion: approvalVersion,
      }),
      params({ projectId, approvalId }),
    );
    expect(decided.status).toBe(200);
    expect((await decided.json()).dispatch.outcome).toBe("submitted");
    expect(fake.requests.filter((r) => r.url === "/api/v1/videos")).toHaveLength(1);

    fake.state = 1;
    const synced = await sync(
      json(`/api/projects/${projectId}/sync`, "alice", {}),
      params({ projectId }),
    );
    expect(synced.status).toBe(200);
    view = await synced.json();
    expect(view.jobs[0]).toMatchObject({
      status: "submitted",
      action: "ingested",
      detail: "verified",
    });
    expect(view.tasks[0].status).toBe("completed");
    expect(view.artifacts[0]).toMatchObject({
      status: "verified",
      mediaType: "video/mp4",
      sha256: hash(MP4),
    });
    const url: string = view.artifacts[0].url;
    expect(url.startsWith("/api/artifacts/tenant-a/")).toBe(true);

    // Retrieval goes through the normal artifact route: owner 200, everyone else 404.
    const [, , , workspace, bundle, ...relPath] = url.split("/").map(decodeURIComponent);
    const owned = await artifactGet(get(url, "alice"), params({ workspace, bundle, relPath }));
    expect(owned.status).toBe(200);
    expect(owned.headers.get("content-type")).toContain("video/mp4");
    expect(hash(Buffer.from(await owned.arrayBuffer()))).toBe(hash(MP4));
    // Same-tenant non-owner: 404 (no verified artifact in their scope). Foreign tenant: 403.
    expect(
      (await artifactGet(get(url, "bob"), params({ workspace, bundle, relPath }))).status,
    ).toBe(404);
    expect(
      (await artifactGet(get(url, "other"), params({ workspace, bundle, relPath }))).status,
    ).toBe(403);
    // Sync again: no second download, no second submission.
    const downloads = fake.requests.filter((r) => r.url.endsWith("/final-1.mp4")).length;
    await sync(json(`/api/projects/${projectId}/sync`, "alice", {}), params({ projectId }));
    expect(fake.requests.filter((r) => r.url.endsWith("/final-1.mp4"))).toHaveLength(downloads);
    expect(fake.requests.filter((r) => r.url === "/api/v1/videos")).toHaveLength(1);
  });

  it("rejects anonymous, malformed and unconfigured requests before touching the provider", async () => {
    expect(
      (
        await createVideo(
          new Request("https://orbaagent.dev/api/projects/video", { method: "POST", body: "{}" }),
        )
      ).status,
    ).toBe(401);
    expect((await createVideo(json("/api/projects/video", "alice", { subject: "x" }))).status).toBe(
      400,
    );
    expect(
      (await createVideo(json("/api/projects/video", "alice", { ...body, subject: "bad [tag]" })))
        .status,
    ).toBe(400);
    const raw = new Request("https://orbaagent.dev/api/projects/video", {
      method: "POST",
      headers: { authorization: "Bearer alice" },
      body: "not json",
    });
    expect((await createVideo(raw)).status).toBe(400);
    vi.stubEnv("ORBA_MPT_API_KEY_FILE", "");
    const off = await createVideo(json("/api/projects/video", "alice", body));
    expect(off.status).toBe(503);
    expect((await off.json()).code).toBe("VIDEO_UNAVAILABLE");
    expect(fake.requests).toHaveLength(0);
  });
});

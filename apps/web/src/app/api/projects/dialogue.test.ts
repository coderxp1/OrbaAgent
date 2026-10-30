import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import {
  FakeOrbaVoice,
  PROFILE_A,
  PROFILE_B,
  VOICE_KEY,
} from "@orbaagent/agent-runtime/durable-voice-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
import { GET as artifactGet } from "../artifacts/[workspace]/[bundle]/[...relPath]/route";
import { POST as approve } from "./[projectId]/approvals/[approvalId]/route";
import { GET as detail } from "./[projectId]/route";
import { POST as sync } from "./[projectId]/sync/route";
import { POST as createDialogue } from "./dialogue/route";

const hash = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const owner = { tenantId: "tenant-a", userId: "alice" };
let root: string;
let fake: FakeOrbaVoice;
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
  fake = new FakeOrbaVoice();
  await fake.start();
  root = await mkdtemp(join(tmpdir(), "orba-voice-api-"));
  const file = join(root, "projects.sqlite");
  SqliteProjectStore.createIsolated(file, { scope: owner, authorize: () => true }).close();
  const rights = join(root, "rights");
  await mkdir(rights, { recursive: true });
  await writeFile(
    join(rights, "RIGHTS.json"),
    JSON.stringify({
      version: 1,
      footage: [],
      narration: [],
      fonts: [],
      voices: [
        {
          voiceId: "billionaire",
          provider: "orba-voice",
          engine: "kokoro",
          presetVoiceId: "am_michael",
          profileId: PROFILE_A,
          license: "Apache-2.0",
          model: "hexgrad/Kokoro-82M",
          modelRevision: "f3ff3571791e",
          rights: "Synthetic preset voice; no real person cloned.",
        },
        {
          voiceId: "maid",
          provider: "orba-voice",
          engine: "kokoro",
          presetVoiceId: "bf_emma",
          profileId: PROFILE_B,
          license: "Apache-2.0",
          model: "hexgrad/Kokoro-82M",
          modelRevision: "f3ff3571791e",
          rights: "Synthetic preset voice; no real person cloned.",
        },
      ],
    }),
  );
  await writeFile(join(root, "voice.key"), `${VOICE_KEY}\n`, { mode: 0o600 });
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
  vi.stubEnv("ORBA_PROJECT_DB_FILE", file);
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv("ORBA_UPLOAD_DIR", join(root, "uploads"));
  vi.stubEnv("ORBA_VOICE_BASE_URL", fake.baseUrl);
  vi.stubEnv("ORBA_VOICE_API_KEY_FILE", join(root, "voice.key"));
  vi.stubEnv("ORBA_MPT_RIGHTS_ROOT", rights);
  // Video deliberately NOT configured: voice must work on its own and video must stay 503.
  vi.stubEnv("ORBA_MPT_BASE_URL", "");
  vi.stubEnv("ORBA_MPT_API_KEY_FILE", "");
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

describe("user-facing dialogue flow over the real HTTP handlers", () => {
  const body = {
    title: "The Billionaire and the Maid - scene 1",
    lines: [
      { speaker: "billionaire", text: "You are late. Again." },
      { speaker: "maid", text: "The traffic, sir. It will not happen a third time." },
    ],
    pauseMs: 300,
  };
  it("request -> approve (synthesise + verify) -> owner-only audio/wav artifact", async () => {
    const created = await createDialogue(json("/api/projects/dialogue", "alice", body));
    expect(created.status).toBe(201);
    const { projectId, approvalId, approvalVersion } = await created.json();
    expect(projectId).toMatch(/^dialogue-/);
    expect(fake.requests).toHaveLength(0);

    let view = await (
      await detail(get(`/api/projects/${projectId}`, "alice"), params({ projectId }))
    ).json();
    expect(view.approvals[0]).toMatchObject({ status: "pending", tool: "orba-voice", version: 1 });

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
    const outcome = await decided.json();
    expect(outcome.dispatch.outcome).toBe("submitted");
    expect(outcome.finalize).toMatchObject({ verified: true });
    expect(fake.requests.filter((r) => r.method === "POST")).toHaveLength(2);
    expect(fake.requests.every((r) => r.authorized)).toBe(true);

    const synced = await sync(
      json(`/api/projects/${projectId}/sync`, "alice", {}),
      params({ projectId }),
    );
    expect(synced.status).toBe(200);
    view = await synced.json();
    expect(view.jobs[0]).toMatchObject({
      status: "submitted",
      action: "finalized",
      detail: "verified",
    });
    expect(view.tasks[0].status).toBe("completed");
    expect(view.artifacts).toHaveLength(1);
    expect(view.artifacts[0]).toMatchObject({ status: "verified", mediaType: "audio/wav" });
    const url: string = view.artifacts[0].url;
    expect(url.startsWith("/api/artifacts/tenant-a/")).toBe(true);
    expect(url.endsWith("/dialogue.wav")).toBe(true);

    const [, , , workspace, bundle, ...relPath] = url.split("/").map(decodeURIComponent);
    const owned = await artifactGet(get(url, "alice"), params({ workspace, bundle, relPath }));
    expect(owned.status).toBe(200);
    expect(owned.headers.get("content-type")).toContain("audio/wav");
    const bytes = Buffer.from(await owned.arrayBuffer());
    expect(hash(bytes)).toBe(view.artifacts[0].sha256);
    expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
    expect(
      (await artifactGet(get(url, "bob"), params({ workspace, bundle, relPath }))).status,
    ).toBe(404);
    expect(
      (await artifactGet(get(url, "other"), params({ workspace, bundle, relPath }))).status,
    ).toBe(403);
    // The per-line files and the timeline sidecar are not verified artifacts: not served.
    for (const side of ["line-01.wav", "dialogue.json", "generations.json"]) {
      const res = await artifactGet(
        get(`/api/artifacts/${workspace}/${bundle}/${side}`, "alice"),
        params({ workspace, bundle, relPath: [side] }),
      );
      expect(res.status).toBe(404);
    }
    // Sync again: no further provider traffic.
    const count = fake.requests.length;
    await sync(json(`/api/projects/${projectId}/sync`, "alice", {}), params({ projectId }));
    expect(fake.requests.length).toBe(count);
  });

  it("rejects anonymous, malformed and unconfigured requests before touching the provider", async () => {
    expect((await createDialogue(json("/api/projects/dialogue", "nobody", body))).status).toBe(401);
    expect(
      (
        await createDialogue(
          json("/api/projects/dialogue", "alice", {
            ...body,
            lines: [{ speaker: "narrator", text: "hello" }],
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await createDialogue(json("/api/projects/dialogue", "alice", { title: "x" }))).status,
    ).toBe(400);
    vi.stubEnv("ORBA_VOICE_BASE_URL", "");
    const off = await createDialogue(json("/api/projects/dialogue", "alice", body));
    expect(off.status).toBe(503);
    expect((await off.json()).code).toBe("VOICE_UNAVAILABLE");
    expect(fake.requests).toHaveLength(0);
  });

  it("a rejected approval and a provider failure both leave no artifact and never resubmit", async () => {
    const first = await (
      await createDialogue(json("/api/projects/dialogue", "alice", body))
    ).json();
    const rejected = await approve(
      json(`/api/projects/${first.projectId}/approvals/${first.approvalId}`, "alice", {
        decision: "rejected",
        expectedVersion: 1,
      }),
      params({ projectId: first.projectId, approvalId: first.approvalId }),
    );
    expect(rejected.status).toBe(200);
    expect(await rejected.json()).toEqual({ decision: "rejected" });
    expect(fake.requests).toHaveLength(0);

    fake.failLineIndex = 1;
    const second = await (
      await createDialogue(json("/api/projects/dialogue", "alice", body))
    ).json();
    const decided = await approve(
      json(`/api/projects/${second.projectId}/approvals/${second.approvalId}`, "alice", {
        decision: "approved",
        expectedVersion: 1,
      }),
      params({ projectId: second.projectId, approvalId: second.approvalId }),
    );
    expect(decided.status).toBe(200);
    expect((await decided.json()).dispatch.outcome).toBe("uncertain");
    const posts = fake.requests.filter((r) => r.method === "POST").length;
    for (let i = 0; i < 2; i += 1) {
      const view = await (
        await sync(
          json(`/api/projects/${second.projectId}/sync`, "alice", {}),
          params({ projectId: second.projectId }),
        )
      ).json();
      expect(view.jobs[0]).toMatchObject({ status: "unknown", action: "none" });
      expect(view.artifacts).toEqual([]);
    }
    expect(fake.requests.filter((r) => r.method === "POST")).toHaveLength(posts);
  });
});

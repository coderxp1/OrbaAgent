import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetMediaJobStores } from "@/lib/media-jobs/store";
import { artifactStorageKey } from "@/lib/projects/image-journal";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

// WS19 gap 57 regression coverage: the opt-in durable outcome
// capture (ORBA_PROJECT_PERSISTENCE_ENABLED) must apply to the
// Langdock-primary chat path, not only to the gateway path. The
// Langdock module is mocked so the primary branch is exercised
// directly (the register test in route.test.ts covers the same
// 503 gate with the real module); the image download is stubbed
// at the shared downloader so the real retention code runs.
const scenario = vi.hoisted(() => ({ primaryCalls: 0, downloads: 0 }));
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const image = {
  url: "https://cdn.example.test/apple.png",
  name: "apple.png",
  mimeType: "image/png",
};

vi.mock("@/lib/langdock-primary", () => ({
  LANGDOCK_PROFILE_AGENTS: {},
  langdockPrimaryEnabled: () => true,
  langdockProfileAgent: () => ({ agentId: "agent-test", agentName: "Test Agent", model: "test-model" }),
  runLangdockDelegatedTask: async () => {
    throw new Error("not used in this test");
  },
  runLangdockPrimaryChat: async (input: {
    onText?: (delta: string) => void;
    onImage?: (img: { url: string; name?: string; mimeType?: string }) => void;
  }) => {
    scenario.primaryCalls += 1;
    input.onImage?.(image);
    input.onText?.("Here is your image.");
    return {
      agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
      result: {
        text: "Here is your image.",
        images: [image],
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      },
    };
  },
}));

vi.mock("@/lib/media-jobs/langdock-video-ingest", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/media-jobs/langdock-video-ingest")>();
  return {
    ...original,
    downloadPublicHttps: async () => {
      scenario.downloads += 1;
      return png;
    },
  };
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ws19-primary-persistence-"));
  scenario.primaryCalls = 0;
  scenario.downloads = 0;
  vi.stubEnv("ORBA_AUTH_MODE", "required");
  vi.stubEnv(
    "ORBA_API_KEYS",
    JSON.stringify({ [hash("caller-a")]: { tenantId: "a", userId: "alice" } }),
  );
  vi.stubEnv("ORBA_UPLOAD_DIR", root);
});
afterEach(async () => {
  resetMediaJobStores();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const request = (body: object) =>
  new Request("https://orbaagent.dev/api/chat", {
    method: "POST",
    headers: { authorization: "Bearer caller-a", "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("opt-in durable outcome capture on the Langdock-primary path (WS19 gap 57)", () => {
  it("refuses 503 before agent execution when the opted-in database is unavailable", async () => {
    vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
    vi.stubEnv("ORBA_PROJECT_DB_FILE", join(root, "absent.sqlite"));
    const response = await POST(
      request({ messages: [{ role: "user", content: "Generate an image of an apple" }] }),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Project persistence unavailable" });
    expect(scenario.primaryCalls).toBe(0);
    expect(scenario.downloads).toBe(0);
  });

  it("persists a verified project artifact for a primary-path image outcome", async () => {
    const dbFile = join(root, "projects.sqlite");
    const scope = { tenantId: "a", userId: "alice" };
    SqliteProjectStore.createIsolated(dbFile, { scope, authorize: () => true }).close();
    vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
    vi.stubEnv("ORBA_PROJECT_DB_FILE", dbFile);
    const response = await POST(
      request({ messages: [{ role: "user", content: "Generate an image of an apple" }] }),
    );
    expect(response.status).toBe(200);
    const stream = await response.text();
    expect(stream).not.toContain('"type":"error"');
    expect(scenario.primaryCalls).toBeGreaterThan(0);
    expect(scenario.downloads).toBe(1);

    const reopened = SqliteProjectStore.openExisting(dbFile, { scope, authorize: () => true });
    const filename = `${hash(png).slice(0, 16)}-apple.png`;
    const artifact = await reopened.findVerifiedArtifact(
      scope,
      artifactStorageKey("a", "langdock-image", [filename]),
    );
    expect(artifact).toMatchObject({ kind: "artifact", sha256: hash(png), status: "verified" });
    // findVerifiedArtifact declares the store-wide DurableRecord union;
    // narrow by kind before reading artifact fields (the idiom every
    // other caller uses). Runtime-equivalent: the assertion above has
    // already failed the test if this guard could fire.
    if (artifact?.kind !== "artifact") throw new Error("expected a verified artifact record");
    const snapshot = (await reopened.load(scope, artifact.projectId))!;
    expect(snapshot.find((r) => r.kind === "project")?.status).toBe("completed");
    reopened.close();
  });

  it("leaves the primary path untouched when persistence is not enabled", async () => {
    const dbFile = join(root, "projects.sqlite");
    vi.stubEnv("ORBA_PROJECT_DB_FILE", dbFile);
    const response = await POST(
      request({ messages: [{ role: "user", content: "Generate an image of an apple" }] }),
    );
    expect(response.status).toBe(200);
    await response.text();
    expect(scenario.primaryCalls).toBeGreaterThan(0);
    // No journal was opened, nothing was downloaded for retention,
    // and no project database file was created.
    expect(scenario.downloads).toBe(0);
    expect(existsSync(dbFile)).toBe(false);
  });
});

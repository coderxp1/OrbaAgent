import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatRunStore, getChatRunStore } from "@/lib/chat-runs";
import { getConversationStore } from "@/lib/conversations";
import { artifactStorageKey } from "@/lib/projects/image-journal";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getArtifact } from "../app/api/artifacts/[workspace]/[bundle]/[...relPath]/route";
import { maybeResumeInterruptedRuns } from "./run-resume";

vi.mock("@/lib/project-worker-ssh", () => ({ dispatchProjectOverSsh: vi.fn() }));

// WS19 FU-1 regression coverage: the resume driver re-drives an
// interrupted Langdock-primary run without the live route, and
// before FU-1 it wired no image hooks at all — an image the
// resumed leg generated was never retained as a verified project
// artifact and survived only as an expiring provider URL in the
// run record (QA-WS19-GAP57 claim 8). These tests drive REAL
// resumed runs (an interrupted journal record claimed by
// maybeResumeInterruptedRuns) with the Langdock module mocked to
// emit an image, and assert the durable capture now happens on
// the resume path with the same semantics as a fresh turn.
const scenario = vi.hoisted(() => ({ calls: 0, downloads: 0, failDownloads: false }));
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
const filename = `${hash(png).slice(0, 16)}-apple.png`;
const scope = { tenantId: "a", userId: "alice" };

vi.mock("@/lib/langdock-primary", () => ({
  LANGDOCK_PROFILE_AGENTS: {},
  langdockPrimaryEnabled: () => true,
  langdockProfileAgent: () => ({
    agentId: "agent-test",
    agentName: "Test Agent",
    model: "test-model",
  }),
  runLangdockDelegatedTask: async () => {
    throw new Error("not used in this test");
  },
  runLangdockPrimaryChat: async (input: {
    onText?: (delta: string) => void;
    onImage?: (img: { url: string; name?: string; mimeType?: string }) => void;
  }) => {
    scenario.calls += 1;
    input.onImage?.(image);
    const narration = "Generating your image now. ";
    const closing =
      "Your image is ready: a red apple on a wooden table, photographed in warm " +
      "window light. The picture is saved with this conversation, and you can ask " +
      "for a different crop, a new background or another variation whenever you like.";
    input.onText?.(narration + closing);
    return {
      agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
      result: {
        text: narration + closing,
        narration,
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
      if (scenario.failDownloads) throw new Error("provider download failed");
      return png;
    },
  };
});

const conversation = "session_1700000000000";
const ORIGINAL_RUN = "run_original_fu1";

let root: string;
let runsFile: string;
let projectDbFile: string;

function seedInterruptedRun(runId: string) {
  const store = getChatRunStore()!;
  store.start({
    runId,
    traceId: "req-fu1",
    conversationId: conversation,
    tenantId: "a",
    userId: "alice",
  });
  store.recordProfile(runId, "image");
  // A fresh store instance over the same journal marks the
  // orphaned "running" record interrupted, exactly as a
  // restarted process does.
  new ChatRunStore(runsFile);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "run-resume-retention-"));
  runsFile = join(root, "runs.sqlite");
  projectDbFile = join(root, "projects.sqlite");
  scenario.calls = 0;
  scenario.downloads = 0;
  scenario.failDownloads = false;
  vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", runsFile);
  vi.stubEnv("ORBA_UPLOAD_DIR", root);
  vi.stubEnv("ORBA_PROJECT_DB_FILE", projectDbFile);
  getConversationStore()?.upsert(
    { tenantId: "a", userId: "alice" },
    {
      id: conversation,
      title: "Image request",
      messages: [
        { role: "user", content: "Generate an image of a red apple" },
        { role: "assistant", content: "Generating it now." },
      ],
      createdAt: 1,
      updatedAt: 1,
    },
  );
  seedInterruptedRun(ORIGINAL_RUN);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** Claim and drive the resume, then wait for the newest resumed
 * run's journal record to close. Returns the resumed record. */
async function driveResume(exclude: string[] = []) {
  maybeResumeInterruptedRuns({ tenantId: "a", userId: "alice", conversationId: conversation });
  const store = getChatRunStore()!;
  const skip = new Set([ORIGINAL_RUN, ...exclude]);
  const deadline = Date.now() + 45_000;
  for (;;) {
    const resumed = store
      .listForConversation(conversation, "a", "alice")
      .filter((run) => !skip.has(run.runId))
      .at(-1);
    if (resumed && resumed.status !== "running") return resumed;
    if (Date.now() > deadline)
      throw new Error(
        `resumed run did not finish in time (status: ${resumed?.status ?? "not started"})`,
      );
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function enablePersistence() {
  SqliteProjectStore.createIsolated(projectDbFile, { scope, authorize: () => true }).close();
  vi.stubEnv("ORBA_PROJECT_PERSISTENCE_ENABLED", "true");
}

async function reopenedArtifact() {
  const reopened = SqliteProjectStore.openExisting(projectDbFile, {
    scope,
    authorize: () => true,
  });
  try {
    return await reopened.findVerifiedArtifact(
      scope,
      artifactStorageKey("a", "langdock-image", [filename]),
    );
  } finally {
    reopened.close();
  }
}

describe("durable image retention on the resume path (WS19 FU-1)", () => {
  it(
    "retains a resumed leg's image as a verified project artifact when persistence is enabled",
    { timeout: 60_000 },
    async () => {
      enablePersistence();
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // The image arrived via onImage AND result.images AND both
      // delivery hooks; the URL dedupe set kept it to one capture.
      expect(scenario.downloads).toBe(1);

      // (b) persisted in the artifact store, under the run owner's
      // tenant (a), as a verified artifact with the image's digest;
      // (c) a reopened store (a later process / conversation
      // reopen) still finds it, its project completed.
      const artifact = await reopenedArtifact();
      expect(artifact).toMatchObject({
        kind: "artifact",
        tenantId: "a",
        userId: "alice",
        sha256: hash(png),
        status: "verified",
      });
      if (artifact?.kind !== "artifact") throw new Error("expected a verified artifact record");
      const reopened = SqliteProjectStore.openExisting(projectDbFile, {
        scope,
        authorize: () => true,
      });
      const snapshot = (await reopened.load(scope, artifact.projectId))!;
      expect(snapshot.find((r) => r.kind === "project")?.status).toBe("completed");
      reopened.close();
      // The bytes themselves are in the tenant's artifact store.
      const stored = readFileSync(join(root, "a", "langdock-image", filename));
      expect(hash(stored)).toBe(hash(png));
    },
  );

  it(
    "leaves the resume path untouched when persistence is not enabled",
    { timeout: 60_000 },
    async () => {
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // No journal was opened, nothing was downloaded for
      // retention, and no project database file was created.
      expect(scenario.downloads).toBe(0);
      expect(existsSync(projectDbFile)).toBe(false);
    },
  );

  it(
    "does not duplicate the artifact when a later interruption resumes and the same image is produced again",
    { timeout: 60_000 },
    async () => {
      enablePersistence();
      const first = await driveResume();
      expect(first.status).toBe("completed");
      const firstArtifact = await reopenedArtifact();
      if (firstArtifact?.kind !== "artifact")
        throw new Error("expected a verified artifact record");

      // A second interruption: a new run starts, the process
      // dies again, and the resumed leg produces the same image
      // (the recovery note has the agent check state and
      // continue; the delivered image is the same bytes).
      seedInterruptedRun("run_original_fu1_second");
      const second = await driveResume([first.runId]);
      expect(second.status).toBe("completed");
      // Dedupe is by content: the bytes are fetched and hashed
      // again, but the capture finds the already-verified
      // artifact and creates nothing new.
      const secondArtifact = await reopenedArtifact();
      expect(secondArtifact).toMatchObject({ kind: "artifact", status: "verified" });
      if (secondArtifact?.kind !== "artifact")
        throw new Error("expected a verified artifact record");
      expect(secondArtifact.id).toBe(firstArtifact.id);
      expect(secondArtifact.projectId).toBe(firstArtifact.projectId);
      expect(readdirSync(join(root, "a", "langdock-image"))).toEqual([filename]);
    },
  );

  it("a retention failure never fails the resumed run", { timeout: 60_000 }, async () => {
    enablePersistence();
    scenario.failDownloads = true;
    const resumed = await driveResume();
    expect(resumed.status).toBe("completed");
    expect(scenario.downloads).toBe(1);
    expect(await reopenedArtifact()).toBeNull();
  });

  it(
    "serves the retained image through the authenticated artifacts endpoint, owner only",
    { timeout: 60_000 },
    async () => {
      enablePersistence();
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");

      vi.stubEnv(
        "ORBA_API_KEYS",
        JSON.stringify({
          [hash("caller-a")]: { tenantId: "a", userId: "alice" },
          [hash("caller-b")]: { tenantId: "b", userId: "bob" },
        }),
      );
      const ctx = {
        params: Promise.resolve({
          workspace: "a",
          bundle: "langdock-image",
          relPath: [filename],
        }),
      };
      const own = await getArtifact(
        new Request("https://orbaagent.dev/api/artifacts/a/langdock-image/x", {
          headers: { authorization: "Bearer caller-a" },
        }),
        ctx,
      );
      expect(own.status).toBe(200);
      expect(hash(Buffer.from(await own.arrayBuffer()))).toBe(hash(png));

      // Another tenant's credential is refused before any bytes.
      const foreign = await getArtifact(
        new Request("https://orbaagent.dev/api/artifacts/a/langdock-image/x", {
          headers: { authorization: "Bearer caller-b" },
        }),
        ctx,
      );
      expect(foreign.status).toBe(403);
      // And no credential at all is refused once keys exist.
      const anonymous = await getArtifact(
        new Request("https://orbaagent.dev/api/artifacts/a/langdock-image/x"),
        ctx,
      );
      expect(anonymous.status).toBe(401);
    },
  );
});

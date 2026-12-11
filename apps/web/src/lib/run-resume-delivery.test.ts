import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatRunStore, getChatRunStore } from "@/lib/chat-runs";
import { getConversationStore } from "@/lib/conversations";
import { reviewBridgeArtifact } from "@/lib/bridge-project-review";
import { projectDelivery, publishProjectSnapshot } from "@/lib/project-worker-artifacts";
import { dispatchProjectOverSsh } from "@/lib/project-worker-ssh";
import { startProjectDispatch } from "@/lib/project-worker-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { maybeResumeInterruptedRuns } from "./run-resume";

vi.mock("@/lib/project-worker-ssh", () => ({ dispatchProjectOverSsh: vi.fn() }));

// Cycle 124 regression tests. Before this cycle the resume
// driver ran the bridge review alone, logged its outcome, and
// finished the resumed run "completed" — no repair continuation,
// no closing judgment, no delivery-failure record, no platform
// note (battery attempt 12 build 8, run_0ccaccdf: review
// outcome=incomplete behind a mid-word truncated closing, panel
// left at "Review incomplete"). These tests drive REAL resumed
// runs (an interrupted journal record claimed by
// maybeResumeInterruptedRuns) through the shared post-stream
// delivery pipeline and assert the pipeline engages exactly as
// it does for a live turn.
const scenario = vi.hoisted(() => ({
  calls: 0,
  prompts: [] as string[],
  mode: "repair" as
    | "repair"
    | "truncated"
    | "snapshot-fails"
    | "refusal"
    | "refusal-unresolved"
    | "refusal-sensitive"
    | "incomplete-then-complete"
    | "promoted-incomplete"
    | "promoted-refusal"
    | "plan-stranded",
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  phase: "initial" as "initial" | "verified" | "refused" | "stub" | "sensitive",
  checkpoint: null as string | null,
  snapshotFails: false,
}));

const COMPLETE_SUMMARY =
  "The site is finished and delivered: every section is in the served page, all local " +
  "references resolve to real files, every script parses, and the delivery check passed — " +
  "this version is now the current preview in the project panel.";
const WRAP_SUMMARY =
  "The clinic site is finished and delivered: services, team, price list, FAQ, imprint and " +
  "privacy policy are all in the served pages, and the delivery check passed — this version " +
  "is the current preview.";
// A repair closing long enough not to read as a fragment
// answer (the wrap-up fires on worked runs whose closing
// segment is under 200 characters).
const REPAIR_SUMMARY =
  "The repair pass is complete: the fragments are reorganised, every reference in the pages " +
  "was checked against the workspace files, the stylesheet was tidied, and the site structure " +
  "is otherwise unchanged — all sections remain in the served pages exactly as they were.";
// The build-8 incident shape: a long closing that ends mid-word
// while the provider reports finishReason "stop".
const TRUNCATED_SEGMENT =
  "The clinic site is assembled: services, team, price list, FAQ and contact are all in the " +
  "served pages, and the imprint page is written and linked from the footer. Impressum is " +
  "closed properly. Now I'll write the privacy policy in sections. That command was over th";

vi.mock("@/lib/langdock-primary", () => ({
  LANGDOCK_PROFILE_AGENTS: {},
  langdockPrimaryEnabled: () => true,
  langdockProfileAgent: () => ({ agentId: "agent-test", agentName: "Test Agent" }),
  runLangdockDelegatedTask: async () => {
    throw new Error("not used in this test");
  },
  runLangdockPrimaryChat: async (input: {
    history: Array<{ role: string; text: string }>;
    onText?: (delta: string) => void;
  }) => {
    scenario.calls += 1;
    scenario.prompts.push(input.history.at(-1)?.text ?? "");
    const call = scenario.calls;
    const respond = (narration: string, segment: string, toolCount: number) => {
      input.onText?.(narration + segment);
      return {
        agent: { agentId: "agent-test", agentName: "Test Agent", model: "test-model" },
        result: {
          text: narration + segment,
          narration,
          toolCalls: Array.from({ length: toolCount }, (_, i) => ({
            id: `call-${call}-${i}`,
            name: "project_run_command",
          })),
          toolResults: [],
          finishReason: "stop",
        },
      };
    };
    const workDispatch = () => {
      const db = process.env.ORBA_PROJECT_WORKER_STATE_DB!;
      const dispatchId = randomUUID();
      const dispatch = startProjectDispatch(db, {
        tenant: "a",
        owner: "alice",
        conversation: "session_1700000000000",
        run: "run-test",
        request: dispatchId,
      });
      dispatch.running();
      dispatch.finish("completed", 0);
      worker.checkpoint = dispatchId;
    };
    // Publish + review a complete version directly against the
    // store, the way the panel's on-demand collect can while a
    // run is in flight: the run ends up having promoted a
    // version (the current preview moved) whatever its own
    // checkpoint snapshot later reviews as.
    const promoteCompleteVersion = () => {
      const db = process.env.ORBA_PROJECT_WORKER_STATE_DB!;
      const dispatchId = randomUUID();
      const dispatch = startProjectDispatch(db, {
        tenant: "a",
        owner: "alice",
        conversation: "session_1700000000000",
        run: "run-test",
        request: dispatchId,
      });
      dispatch.running();
      dispatch.finish("completed", 0);
      const deliveryNow = projectDelivery(db, "a", "alice", "session_1700000000000");
      const scope = { tenant: "a", owner: "alice", project: deliveryNow!.project };
      const artifact = publishProjectSnapshot(
        db,
        scope,
        dispatchId,
        new Map(siteFiles("verified").map(([path, content]) => [path, Buffer.from(content)])),
      );
      reviewBridgeArtifact(db, scope, { id: artifact.id, dispatch: dispatchId }, "promote-test");
    };
    if (scenario.mode === "repair") {
      if (call === 1) {
        // Resumed primary: real work, but the site it leaves is
        // incomplete (a referenced photograph is missing), so
        // the delivery check must send it back once.
        workDispatch();
        return respond("Building the site. ", "Lessons, instructors and gallery are drafted.", 10);
      }
      // Repair continuation: the site is completed.
      worker.phase = "verified";
      workDispatch();
      return respond("Repairing the delivery problems. ", COMPLETE_SUMMARY, 6);
    }
    if (scenario.mode === "truncated") {
      // The site passes its review immediately; only the
      // closing text is broken (truncated mid-word).
      worker.phase = "verified";
      workDispatch();
      if (call === 1) return respond("Building the clinic site. ", TRUNCATED_SEGMENT, 10);
      // Wrap-up call.
      return respond("", WRAP_SUMMARY, 0);
    }
    if (scenario.mode === "refusal") {
      if (call === 1) {
        // Primary: the site is built as fragments in parts/
        // and never assembled — publication is REFUSED at both
        // reviews (cycle 125's incident shape).
        worker.phase = "refused";
        workDispatch();
        return respond(
          "Building the studio site as page fragments. ",
          "The studio site is drafted as page fragments, ready to assemble.",
          10,
        );
      }
      if (call === 2) {
        // Repair continuation: the fragments are tidied but
        // still not assembled, so the re-review refuses again.
        workDispatch();
        return respond(
          "Reorganising the fragments. ",
          "The fragments are reorganised and the references tidied.",
          6,
        );
      }
      // Final completion pass: the site is assembled into the
      // served page and now publishes and reviews clean.
      worker.phase = "verified";
      workDispatch();
      return respond("Assembling the complete site. ", COMPLETE_SUMMARY, 6);
    }
    if (scenario.mode === "refusal-unresolved") {
      if (call === 1) {
        // Primary: an assembled site whose entry references a
        // photograph that is not in the workspace — publication
        // is REFUSED (unresolved references, class T) at both
        // reviews (cycle 126's taxonomy over cycle 125's shape).
        worker.phase = "initial";
        workDispatch();
        return respond(
          "Building the studio site. ",
          "The studio site is assembled, with the hero photograph still to place.",
          10,
        );
      }
      if (call === 2) {
        // Repair continuation: work continues but the photograph
        // is still missing, so the re-review refuses again.
        workDispatch();
        return respond(
          "Reorganising the site files. ",
          "The site files are reorganised and the references tidied.",
          6,
        );
      }
      // Final completion pass: the photograph is placed and the
      // site publishes and reviews clean.
      worker.phase = "verified";
      workDispatch();
      return respond("Assembling the complete site. ", COMPLETE_SUMMARY, 6);
    }
    if (scenario.mode === "refusal-sensitive") {
      // The built site's entry page links a .env file: the
      // deliverable closure includes it, so publication refuses
      // with a class S (security) refusal. The pipeline must
      // engage NO recovery — no repair, no completion pass, no
      // finish continuation — however the run closes.
      worker.phase = "sensitive";
      workDispatch();
      return respond("Building the site. ", COMPLETE_SUMMARY, 10);
    }
    if (scenario.mode === "incomplete-then-complete") {
      if (call === 1) {
        // The stub phase publishes but reviews incomplete at
        // the artifact gate (comment-only script).
        worker.phase = "stub";
        workDispatch();
        return respond("Building the site. ", "Lessons, instructors and gallery are drafted.", 10);
      }
      if (call === 2) {
        // Repair: work continues but the snapshot still
        // reviews incomplete (the script is still a stub) and
        // nothing has been promoted.
        workDispatch();
        return respond("Repairing the delivery problems. ", REPAIR_SUMMARY, 6);
      }
      worker.phase = "verified";
      workDispatch();
      return respond("Assembling the complete site. ", COMPLETE_SUMMARY, 6);
    }
    if (scenario.mode === "promoted-incomplete" || scenario.mode === "promoted-refusal") {
      if (call === 1) {
        if (scenario.mode === "promoted-refusal") worker.phase = "refused";
        if (scenario.mode === "promoted-incomplete") worker.phase = "stub";
        workDispatch();
        return respond(
          "Building the site. ",
          scenario.mode === "promoted-refusal"
            ? "The studio site is drafted as page fragments, ready to assemble."
            : "Lessons, instructors and gallery are drafted.",
          10,
        );
      }
      // Repair call: a complete version is collected and
      // promoted mid-repair, but this run's own checkpoint
      // snapshot still fails its review (incomplete, or
      // refused) — the final completion pass must NOT engage,
      // because this run DID promote a version.
      promoteCompleteVersion();
      workDispatch();
      return respond("Repairing the delivery problems. ", REPAIR_SUMMARY, 6);
    }
    if (scenario.mode === "plan-stranded") {
      if (call === 1) {
        // Primary: real work, and a closing that ends on the
        // gerund plan sentence (attempt 13 build 7 verbatim).
        // The snapshot can never be fetched (the test sets
        // worker.snapshotFails), so both reviews error.
        workDispatch();
        return respond(
          "Building the studio site as page fragments. ",
          "The studio site is drafted as page fragments in the workspace, with the hero, sessions and gallery sections written. Now assembling the site and removing the parts/ scratch folder.",
          10,
        );
      }
      // Repair continuation: its own closing is clean — the
      // original plan survives only in the pre-repair segment.
      workDispatch();
      return respond("Repairing the delivery problems. ", COMPLETE_SUMMARY, 6);
    }
    // snapshot-fails: both the primary and the repair call do
    // their work, but the workspace snapshot can never be
    // fetched, so no review can pass and nothing can publish.
    workDispatch();
    return respond("Building the site. ", COMPLETE_SUMMARY, 10);
  },
}));

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Site</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<header><h1>Site</h1></header>
<main><section><h2>Welcome</h2><img src="assets/hero.jpg" alt="Hero"></section></main>
<script src="assets/main.js"></script>
</body>
</html>`;

function siteFiles(phase: "initial" | "verified" | "refused" | "stub" | "sensitive"): Array<[string, string]> {
  // A complete, otherwise-valid site whose entry page links a
  // .env file: the closure reaches the sensitive file, so
  // publication refuses on security grounds (class S).
  if (phase === "sensitive")
    return [
      [
        "index.html",
        `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body><h1>Site</h1><a href=".env">Config</a></body></html>`,
      ],
      ["styles.css", "body { font-family: Georgia, serif; }"],
      [".env", "API_KEY=not-a-real-secret"],
    ];
  // Publishes cleanly (every reference resolves) but reviews
  // INCOMPLETE at the artifact gate: the only script is a
  // comment-only stub with no executable code. This is the
  // genuine cycle-121 outcome kind — distinct from the
  // "initial" phase, whose missing photograph is refused at
  // the publication gate before any artifact exists.
  if (phase === "stub")
    return [
      ["site/index.html", page],
      ["site/styles.css", "body { font-family: Georgia, serif; }"],
      ["site/assets/main.js", "/*END*/\n"],
      ["site/assets/hero.jpg", "fake-jpeg-bytes"],
    ];
  // The attempt-13 build-7 shape: the site exists only as
  // unassembled fragments under parts/, with no entry page
  // anywhere — the publication gate refuses this snapshot
  // outright (cycle 126: the named no-entry refusal; the
  // fragments are working files and are never judged).
  if (phase === "refused")
    return [
      [
        "parts/h03.html",
        `<!doctype html>\n<html><body><section><h2>Hero</h2><img src="assets/hero.jpg" alt="Hero"></section></body></html>`,
      ],
      [
        "parts/h06.html",
        `<!doctype html>\n<html><body><section><h2>Sessions</h2><img src="assets/room.jpg" alt="Room"></section></body></html>`,
      ],
      ["styles.css", "body { font-family: Georgia, serif; }"],
    ];
  const files: Array<[string, string]> = [
    ["site/index.html", page],
    ["site/styles.css", "body { font-family: Georgia, serif; }"],
    ["site/assets/main.js", "document.body.classList.add('ready');"],
  ];
  // The initial snapshot references assets/hero.jpg but does not
  // contain it (the unresolved reference); the verified phase
  // serves it.
  if (phase === "verified") files.push(["site/assets/hero.jpg", "fake-jpeg-bytes"]);
  return files;
}

function installFakeWorker() {
  vi.mocked(dispatchProjectOverSsh).mockImplementation(
    async (
      _config: string,
      command: { body: string },
      _signal: AbortSignal,
      operation?: string,
    ) => {
      const request = JSON.parse(command.body) as {
        requestId: string;
        taskId: string;
        tenantId: string;
        dispatchId?: string;
      };
      if (operation === "checkpoint") {
        const text = JSON.stringify({
          requestId: request.requestId,
          taskId: request.taskId,
          tenantId: request.tenantId,
          dispatchId: worker.checkpoint,
        });
        const signature = createHmac("sha256", worker.key)
          .update("RESULT /v1/project-checkpoint\n")
          .update(text)
          .digest("hex");
        return new Response(text, {
          status: 200,
          headers: { "x-orba-worker-result": signature },
        });
      }
      if (worker.snapshotFails) throw new Error("Private transfer unavailable");
      const body = JSON.stringify({
        requestId: request.requestId,
        taskId: request.taskId,
        tenantId: request.tenantId,
        dispatchId: request.dispatchId,
        files: siteFiles(worker.phase).map(([path, content]) => {
          const bytes = Buffer.from(content);
          return {
            path,
            base64: bytes.toString("base64"),
            sha256: createHash("sha256").update(bytes).digest("hex"),
          };
        }),
      });
      const signature = createHmac("sha256", worker.key)
        .update("RESULT /v1/project-snapshot\n")
        .update(body)
        .digest("hex");
      return new Response(body, {
        status: 200,
        headers: { "x-orba-worker-result": signature },
      });
    },
  );
}

const conversation = "session_1700000000000";
const ORIGINAL_RUN = "run_original124";

let root: string;
let dbFile: string;
let runsFile: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "run-resume-delivery-"));
  dbFile = join(root, "worker-state.sqlite");
  runsFile = join(root, "runs.sqlite");
  scenario.calls = 0;
  scenario.prompts = [];
  scenario.mode = "repair";
  worker.phase = "initial";
  worker.checkpoint = null;
  worker.snapshotFails = false;
  installFakeWorker();
  vi.stubEnv("ORBA_CHAT_RUNS_DB_FILE", runsFile);
  vi.stubEnv("ORBA_PROJECT_WORKER_STATE_DB", dbFile);
  const keyFile = join(root, "worker-key");
  await writeFile(keyFile, worker.key);
  vi.stubEnv("ORBA_PROJECT_WORKER_KEY_FILE", keyFile);
  vi.stubEnv("ORBA_PROJECT_WORKER_SSH_CONFIG_FILE", join(root, "ssh-config"));
  // The project exists in the worker state before the
  // interruption (the interrupted run was mid-build).
  const seed = startProjectDispatch(dbFile, {
    tenant: "a",
    owner: "alice",
    conversation,
    run: "run-seed",
    request: randomUUID(),
  });
  seed.running();
  seed.finish("completed", 0);
  // The stored conversation the resume driver rebuilds from.
  getConversationStore()?.upsert(
    { tenantId: "a", userId: "alice" },
    {
      id: conversation,
      title: "Website build",
      messages: [
        { role: "user", content: "Build a complete website for my business, with all sections and photography." },
        { role: "assistant", content: "Starting the build now." },
      ],
      createdAt: 1,
      updatedAt: 1,
    },
  );
  // The interrupted run: started and profiled, then the process
  // died — a fresh store instance over the same journal marks
  // the orphaned "running" record interrupted, exactly as a
  // restarted process does.
  const store = getChatRunStore()!;
  store.start({
    runId: ORIGINAL_RUN,
    traceId: "req-resume124",
    conversationId: conversation,
    tenantId: "a",
    userId: "alice",
  });
  store.recordProfile(ORIGINAL_RUN, "max");
  new ChatRunStore(runsFile);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** Claim and drive the resume, then wait for the resumed run's
 * journal record to close. Returns the resumed run's record. */
async function driveResume() {
  maybeResumeInterruptedRuns({ tenantId: "a", userId: "alice", conversationId: conversation });
  const store = getChatRunStore()!;
  const deadline = Date.now() + 45_000;
  for (;;) {
    const resumed = store
      .listForConversation(conversation, "a", "alice")
      .find((run) => run.runId !== ORIGINAL_RUN);
    if (resumed && resumed.status !== "running") return resumed;
    if (Date.now() > deadline)
      throw new Error(`resumed run did not finish in time (status: ${resumed?.status ?? "not started"})`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("resumed runs go through the post-stream delivery pipeline (cycle 124)", () => {
  it(
    "(a) a review that comes back incomplete engages the repair continuation instead of completing silently",
    { timeout: 60_000 },
    async () => {
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + exactly one repair continuation, prompted with
      // the delivery verdict.
      expect(scenario.calls).toBe(2);
      expect(scenario.prompts[1]).toContain(
        "The delivery check for the website you are building did not pass yet",
      );
      // The repaired site was re-reviewed and promoted; no
      // delivery failure stands.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.deliveryFailure).toBeNull();
      expect(resumed.text).toContain("The site is finished and delivered");
    },
  );

  it(
    "(b) a truncated closing is routed through the closing judgment and takes the wrap-up",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "truncated";
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + exactly one wrap-up (the review passed, so no
      // repair and no finish continuation).
      expect(scenario.calls).toBe(2);
      expect(scenario.prompts[1]).toContain("The work for this task is now complete");
      // The wrap-up's summary, not the mid-word fragment, is how
      // the run closes.
      expect(resumed.text).toContain("The clinic site is finished and delivered");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it(
    "(c) a run whose delivery still fails after its continuation records a delivery failure and closes with the platform note",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "snapshot-fails";
      worker.snapshotFails = true;
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + the repair continuation the failed review
      // engaged.
      expect(scenario.calls).toBe(2);
      expect(scenario.prompts[1]).toContain(
        "The delivery check for the website you are building did not pass yet",
      );
      // Cycle 125: a capture error keeps the capture framing
      // (with its exit-0 checkpoint advice) in the repair
      // prompt, and it never engages the final completion
      // pass — that pass is for concrete incompleteness and
      // publication refusals, not transport failures.
      expect(scenario.prompts[1]).toContain("could not capture the workspace at all");
      expect(scenario.prompts[1]).toContain("exit code 0");
      expect(
        scenario.prompts.some((prompt) => prompt.includes("final completion pass")),
      ).toBe(false);
      // The failure is on the project's record, keyed to the
      // resumed run, and the platform's delivery note — not the
      // agent's success summary — closes the run.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.deliveryFailure).not.toBeNull();
      expect(delivery?.deliveryFailure?.run).toBe(resumed.runId);
      expect(resumed.text).toContain(
        "Delivery note from Orba: this run's changes are saved in the project workspace, but they could not be published as a new version",
      );
    },
  );

  it(
    "(d) a publication refusal after the repair engages the final completion pass, which delivers (cycle 125; no-entry class, cycle 126)",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "refusal";
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + repair + exactly one final completion pass.
      expect(scenario.calls).toBe(3);
      // Fix 2 + 3: the repair prompt frames the failure
      // truthfully — the workspace WAS captured; publication
      // was refused — and quotes the refusal's reason whole.
      // Cycle 126: the fragments-only workspace is refused for
      // its actual defect, the missing entry page, so the
      // refusal carries no problem list (the fragments are
      // working files and are never judged).
      expect(scenario.prompts[1]).toContain(
        "The delivery check for the website you are building did not pass yet",
      );
      expect(scenario.prompts[1]).toContain("publication was refused at the publication gate");
      expect(scenario.prompts[1]).toContain("no entry page (index.html) found in the snapshot");
      expect(scenario.prompts[1]).not.toContain("Problems found:");
      expect(scenario.prompts[1]).not.toContain("could not capture the workspace at all");
      // Fix 1: the completion pass engages on the refusal
      // outcome and carries the refusal reason, untruncated.
      expect(scenario.prompts[2]).toContain("This is the final completion pass");
      expect(scenario.prompts[2]).toContain("Assemble the complete site FIRST");
      expect(scenario.prompts[2]).toContain("Project publication refused");
      expect(scenario.prompts[2]).toContain("no entry page (index.html) found in the snapshot");
      // The assembled site published, reviewed and promoted;
      // no delivery failure stands and no platform note closes
      // the run.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.currentPreview).toBe(delivery?.versions[0]?.id);
      expect(delivery?.deliveryFailure).toBeNull();
      expect(resumed.text).toContain("The site is finished and delivered");
      expect(resumed.text).not.toContain("Delivery note from Orba:");
    },
  );

  it(
    "(d2) an unresolved-references refusal keeps the problem-naming repair prompt and the completion pass (cycles 125/126)",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "refusal-unresolved";
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + repair + exactly one final completion pass:
      // a class T refusal keeps the full cycle-125 recovery.
      expect(scenario.calls).toBe(3);
      // The repair prompt names the refusal's concrete problem
      // (file and reference) and frames the failure as a
      // publication refusal, not a capture failure.
      expect(scenario.prompts[1]).toContain("Problems found:");
      expect(scenario.prompts[1]).toContain(`site/index.html: "assets/hero.jpg"`);
      expect(scenario.prompts[1]).toContain("publication was refused at the publication gate");
      expect(scenario.prompts[1]).not.toContain("could not capture the workspace at all");
      expect(scenario.prompts[2]).toContain("This is the final completion pass");
      expect(scenario.prompts[2]).toContain("Project publication refused");
      expect(scenario.prompts[2]).toContain("assets/hero.jpg");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.deliveryFailure).toBeNull();
      expect(resumed.text).not.toContain("Delivery note from Orba:");
    },
  );

  it(
    "(h) a class S (sensitive-file) refusal engages no recovery at all and closes honestly with the refusal recorded (cycle 126)",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "refusal-sensitive";
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // The primary call only: no repair continuation, no final
      // completion pass, no finish continuation, no wrap-up —
      // the security boundary is not a defect to repair through.
      expect(scenario.calls).toBe(1);
      expect(scenario.prompts).toHaveLength(1);
      expect(
        scenario.prompts.some((prompt) => prompt.includes("did not pass yet")),
      ).toBe(false);
      expect(
        scenario.prompts.some((prompt) => prompt.includes("final completion pass")),
      ).toBe(false);
      // Nothing was published, and the refusal is on the
      // project's record, keyed to the resumed run.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions ?? []).toEqual([]);
      expect(delivery?.currentPreview).toBeNull();
      expect(delivery?.deliveryFailure).not.toBeNull();
      expect(delivery?.deliveryFailure?.run).toBe(resumed.runId);
      expect(delivery?.deliveryFailure?.reason).toContain("sensitive file");
      // The platform's delivery note — not the agent's success
      // summary — is the run's last word on delivery.
      expect(resumed.text).toContain(
        "Delivery note from Orba: this run's changes are saved in the project workspace, but they could not be published as a new version",
      );
      expect(resumed.text).toContain("sensitive file");
    },
  );

  it(
    "(e) an incomplete review after the repair still engages the final completion pass (cycle 121 behaviour, unchanged)",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "incomplete-then-complete";
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      expect(scenario.calls).toBe(3);
      expect(scenario.prompts[2]).toContain("This is the final completion pass");
      expect(scenario.prompts[2]).toContain("(outcome: incomplete)");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(delivery?.deliveryFailure).toBeNull();
    },
  );

  it.each(["promoted-incomplete", "promoted-refusal"] as const)(
    "(f) a run that promoted a version never engages the final completion pass (%s)",
    { timeout: 60_000 },
    async (mode) => {
      scenario.mode = mode;
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + repair only: the completion pass stays
      // closed on BOTH outcome kinds when the run promoted a
      // version (the current preview moved).
      expect(scenario.calls).toBe(2);
      expect(
        scenario.prompts.some((prompt) => prompt.includes("final completion pass")),
      ).toBe(false);
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.currentPreview).not.toBeNull();
      expect(
        delivery?.versions.find((version) => version.id === delivery?.currentPreview)
          ?.reviewStatus,
      ).toBe("reviewed");
    },
  );

  it(
    "(g) the original run's plan-ending closing reaches the honest-close record even when the repair's closing is clean (cycle 125)",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "plan-stranded";
      worker.snapshotFails = true;
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + repair; no finish continuation (the budget
      // gate is unchanged and the delivery never passed).
      expect(scenario.calls).toBe(2);
      // The honest close names the ORIGINAL run's plan phrase,
      // judged from the pre-repair segment — before cycle 125
      // the repair merge overwrote that segment and the plan
      // was never judged, so the record carried only the
      // capture error.
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.deliveryFailure).not.toBeNull();
      expect(delivery?.deliveryFailure?.run).toBe(resumed.runId);
      expect(delivery?.deliveryFailure?.reason).toContain("Now assembling");
      expect(resumed.text).toContain(
        "Delivery note from Orba: the requested change could not be completed in this run",
      );
      expect(resumed.text).toContain("Now assembling");
    },
  );
});

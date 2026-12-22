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
    | "refusal-no-progress"
    | "incomplete-then-complete"
    | "promoted-incomplete"
    | "promoted-refusal"
    | "incident-budget"
    | "incident-repeat"
    | "plan-stranded",
}));
const worker = vi.hoisted(() => ({
  key: Buffer.alloc(32, 11),
  phase: "initial" as
    | "initial"
    | "verified"
    | "refused"
    | "refused-repaired"
    | "initial-repaired"
    | "stub"
    | "stub-repaired"
    | "sensitive"
    | "anchored"
    | "incident-1"
    | "incident-1b"
    | "incident-1c"
    | "incident-2"
    | "incident-3"
    | "incident-4",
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
    runId?: string;
  }) => {
    scenario.calls += 1;
    scenario.prompts.push(input.history.at(-1)?.text ?? "");
    const call = scenario.calls;
    // Cycle 152: the tool calls this fake reports stand for
    // real bridge dispatches — in production every one of
    // them would have passed through callMcpExecutionTool
    // carrying the run's token and been attributed to the
    // agent in the per-run count the delivery pipeline now
    // reads. Record them identically, so the simulation
    // carries the attribution signal alongside the dispatch
    // record it already writes.
    const { recordAgentBridgeCall } = await import("@/lib/mcp-execution");
    const respond = (narration: string, segment: string, toolCount: number) => {
      if (input.runId)
        for (let i = 0; i < toolCount; i++) recordAgentBridgeCall(input.runId);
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
        // The repair DID change the workspace (item 17: the
        // fingerprint moves), so the re-review runs in full.
        worker.phase = "refused-repaired";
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
        // is still missing, so the re-review refuses again. The
        // repair changed a deliverable file (item 17: the
        // fingerprint moves), so the re-review runs in full.
        worker.phase = "initial-repaired";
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
    if (scenario.mode === "refusal-no-progress") {
      // Item 17, the Munich run_84310457 shape: the phase never
      // changes — the repair pass does its work (a fresh dispatch
      // settles) but the snapshot the worker serves afterwards
      // is byte-identical in the deliverable, the #team anchor
      // still dangling. The re-review must find no progress,
      // skip the repeated gate verdict, and the run must close
      // honestly with no final completion pass.
      worker.phase = "anchored";
      workDispatch();
      if (call === 1) {
        return respond(
          "Building the clinic site. ",
          "The clinic site is assembled: services, team, prices, FAQ and contact are all in the served page, and the navigation links every section.",
          10,
        );
      }
      return respond(
        "Repairing the delivery problems. ",
        "The repair pass is complete: the workspace was inspected, the navigation and sections were checked against the delivery problems, and the site files were tidied — all sections remain in the served pages exactly as they were.",
        6,
      );
    }
    if (scenario.mode === "incident-budget") {
      // Cycle 144 replay of attempt 17 build 2 (run_8d3fcfca):
      // every pass fixes the family the last review named and
      // the re-review surfaces the NEXT family — anchor, then
      // marker/responsive, then the overlay composition, then
      // a fourth family (unresolved reference) that arrives
      // after the corrective budget is spent.
      const phases = ["incident-1", "incident-2", "incident-3", "incident-4"] as const;
      worker.phase = phases[Math.min(call - 1, phases.length - 1)];
      workDispatch();
      if (call === 1) {
        return respond(
          "Building the clinic site. ",
          "The clinic site is assembled: services, team, prices, FAQ and contact are all in the served page, and the navigation links every section.",
          10,
        );
      }
      return respond("Repairing the delivery problems. ", REPAIR_SUMMARY, 6);
    }
    if (scenario.mode === "incident-repeat") {
      // Cycle 144: the same refusal family at every review,
      // with the deliverable's bytes changing each time (the
      // item-17 fingerprint moves, so every re-review runs in
      // full) — the budget must still stop: the completion
      // pass is granted by its own gate, and after it the
      // repeated problem set mints no further pass.
      const phases = ["incident-1", "incident-1b", "incident-1c"] as const;
      worker.phase = phases[Math.min(call - 1, phases.length - 1)];
      workDispatch();
      if (call === 1) {
        return respond(
          "Building the clinic site. ",
          "The clinic site is assembled: services, team, prices, FAQ and contact are all in the served page, and the navigation links every section.",
          10,
        );
      }
      return respond("Repairing the delivery problems. ", REPAIR_SUMMARY, 6);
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
        // nothing has been promoted. The repair touched the
        // script (item 17: the fingerprint moves), so the
        // re-review runs in full.
        worker.phase = "stub-repaired";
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

function siteFiles(
  phase:
    | "initial"
    | "verified"
    | "refused"
    | "refused-repaired"
    | "initial-repaired"
    | "stub"
    | "stub-repaired"
    | "sensitive"
    | "anchored"
    | "incident-1"
    | "incident-1b"
    | "incident-1c"
    | "incident-2"
    | "incident-3"
    | "incident-4",
): Array<[string, string]> {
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
  // Item 17: the same fragments after a repair pass that DID
  // change the workspace (a fragment rewritten, one added) but
  // still assembled nothing — the deliverable fingerprint moves,
  // so the re-review runs in full, refuses again, and the
  // cycle-121/125 completion pass remains the next step.
  if (phase === "refused-repaired")
    return [
      [
        "parts/h03.html",
        `<!doctype html>\n<html><body><section><h2>Hero — welcome</h2><img src="assets/hero.jpg" alt="Hero"></section></body></html>`,
      ],
      [
        "parts/h06.html",
        `<!doctype html>\n<html><body><section><h2>Sessions</h2><img src="assets/room.jpg" alt="Room"></section></body></html>`,
      ],
      [
        "parts/h09.html",
        `<!doctype html>\n<html><body><section><h2>Gallery</h2><img src="assets/room.jpg" alt="Room"></section></body></html>`,
      ],
      ["styles.css", "body { font-family: Georgia, serif; }"],
    ];
  // Item 17: the "initial" site after a repair pass that changed
  // a deliverable file (the stylesheet) but never placed the
  // missing photograph — the fingerprint moves, the re-review
  // runs in full and refuses on the same unresolved reference.
  if (phase === "initial-repaired")
    return [
      ["site/index.html", page],
      ["site/styles.css", "body { font-family: Georgia, serif; color: #222; }"],
      ["site/assets/main.js", "document.body.classList.add('ready');"],
    ];
  // Item 17: the stub site after a repair pass that touched the
  // script (a different comment) without giving it any executable
  // code — the fingerprint moves, the re-review runs in full and
  // still judges the artifact incomplete.
  if (phase === "stub-repaired")
    return [
      ["site/index.html", page],
      ["site/styles.css", "body { font-family: Georgia, serif; }"],
      ["site/assets/main.js", "/*END v2*/\n"],
      ["site/assets/hero.jpg", "fake-jpeg-bytes"],
    ];
  // Item 17, the Munich run_84310457 shape: a fully assembled
  // site whose entry page links a #team section that no element
  // carries — every file reference resolves, only the anchor
  // dangles, so publication refuses on the anchor check.
  if (phase === "anchored")
    return [
      [
        "site/index.html",
        `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Site</title>\n<link rel="stylesheet" href="styles.css">\n</head>\n<body>\n<header><h1>Site</h1><nav><a href="#team">Team</a></nav></header>\n<main><section><h2>Welcome</h2><img src="assets/hero.jpg" alt="Hero"></section></main>\n<script src="assets/main.js"></script>\n</body>\n</html>`,
      ],
      ["site/styles.css", "body { font-family: Georgia, serif; }"],
      ["site/assets/main.js", "document.body.classList.add('ready');"],
      ["site/assets/hero.jpg", "fake-jpeg-bytes"],
    ];
  // Cycle 144: the attempt-17 build-2 incident replay phases.
  // One clinic page whose defect changes FAMILY at every pass,
  // exactly as run_8d3fcfca's three reviews surfaced them:
  // a dangling anchor, then an unfinished stylesheet (build
  // marker, no responsive rules), then the fixed-overlay
  // composition defect from the cycle-136 fixture — plus a
  // fourth family (an unresolved reference) behind them, so
  // the replay can watch the corrective budget close at its
  // cap. The -1b/-1c variants repeat the anchor family with
  // changed bytes (the deliverable fingerprint moves, the
  // problem set does not) for the repeated-family replay.
  if (phase.startsWith("incident-")) {
    const incidentScript =
      `(function () {\n      var doc = document.documentElement;\n      var header = document.querySelector('.header');\n      var menuBtn = document.querySelector('.menu-btn');\n      function onScroll() { header.classList.toggle('scrolled', window.scrollY > 12); }\n      function setMenu(open) {\n        doc.classList.toggle('menu-open', open);\n        document.body.classList.toggle('menu-open', open);\n        menuBtn.setAttribute('aria-expanded', String(open));\n      }\n      window.addEventListener('scroll', onScroll);\n      menuBtn.addEventListener('click', function () { setMenu(!doc.classList.contains('menu-open')); });\n    })();`;
    const incidentPage = (withMainId: boolean, withTeamImg: boolean) =>
      `<!doctype html>\n<html lang="de">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>Zahnarztpraxis Isar</title>\n<link rel="stylesheet" href="styles.css">\n</head>\n<body>\n<header class="header" id="top"><div class="wrap"><a class="brand" href="#top">Zahnarztpraxis Isar</a><nav class="nav" id="nav" aria-label="Hauptnavigation"><ul><li><a href="#services">Leistungen</a></li><li><a href="#main">Start</a></li></ul></nav><button class="menu-btn" type="button" aria-expanded="false" aria-controls="nav"><span></span></button></div></header>\n<main${withMainId ? ' id="main"' : ""}><section id="services"><h2>Leistungen</h2><img src="assets/hero.jpg" alt="Praxis">${withTeamImg ? '<img src="assets/team.jpg" alt="Team">' : ""}</section></main>\n<script src="assets/main.js"></script>\n</body>\n</html>`;
    const cleanCss = (color: string) =>
      `body { font-family: Georgia, serif; color: ${color}; }\n.header { position: sticky; top: 0; }\n.nav { display: flex; gap: 28px; }\n@media (max-width: 960px) { .nav { gap: 12px; } }`;
    const overlayCss =
      ".header{position:sticky;top:0;z-index:50;background:rgba(251,249,245,.86);backdrop-filter:saturate(1.4) blur(14px)}\n" +
      ".header .wrap{display:flex;align-items:center;justify-content:space-between;height:76px}\n" +
      ".nav{display:flex;align-items:center;gap:28px}\n.menu-btn{display:none}\nbody.menu-open{overflow:hidden}\n" +
      "@media (max-width:960px){\n.header .wrap{height:68px}\n.menu-btn{display:block}\n" +
      ".nav{position:fixed;inset:68px 0 0 0;flex-direction:column;background:#fff;visibility:hidden;opacity:0}\n" +
      ".menu-open .nav{visibility:visible;opacity:1}\n}";
    const incident = (pageHtml: string, css: string): Array<[string, string]> => [
      ["site/index.html", pageHtml],
      ["site/styles.css", css],
      ["site/assets/main.js", incidentScript],
      ["site/assets/hero.jpg", "fake-jpeg-bytes"],
    ];
    if (phase === "incident-1") return incident(incidentPage(false, false), cleanCss("#111"));
    if (phase === "incident-1b") return incident(incidentPage(false, false), cleanCss("#222"));
    if (phase === "incident-1c") return incident(incidentPage(false, false), cleanCss("#333"));
    if (phase === "incident-2")
      return incident(
        incidentPage(true, false),
        "body { font-family: Georgia, serif; }\n.header { position: sticky; top: 0; }\n.nav { display: flex; gap: 28px; }\n@@END@@",
      );
    if (phase === "incident-3") return incident(incidentPage(true, false), overlayCss);
    // incident-4: the overlay is fixed and the stylesheet is
    // complete — but the page now references a photograph
    // that is not in the workspace.
    return incident(incidentPage(true, true), cleanCss("#111"));
  }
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

  it(
    "(i) a repair pass that leaves the refused deliverable unchanged closes honestly with no completion pass (item 17)",
    { timeout: 60_000 },
    async () => {
      scenario.mode = "refusal-no-progress";
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + repair only: the no-progress bound (1) denies
      // the final completion pass against the unchanged site —
      // the pass exists to change the artifact, and this repair
      // demonstrably did not.
      expect(scenario.calls).toBe(2);
      expect(scenario.prompts).toHaveLength(2);
      expect(
        scenario.prompts.some((prompt) => prompt.includes("final completion pass")),
      ).toBe(false);
      // The repair prompt named the refusal's concrete problem.
      expect(scenario.prompts[1]).toContain("did not pass yet");
      expect(scenario.prompts[1]).toContain("#team");
      // Nothing was published, and the failure is on the
      // project's record, keyed to the resumed run, carrying
      // the no-progress reason (not only the raw refusal).
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions ?? []).toEqual([]);
      expect(delivery?.currentPreview).toBeNull();
      expect(delivery?.deliveryFailure).not.toBeNull();
      expect(delivery?.deliveryFailure?.run).toBe(resumed.runId);
      expect(delivery?.deliveryFailure?.reason).toContain(
        "no corrective change could be made",
      );
      // The platform's delivery note — not the agent's summary —
      // closes the run, stating both halves: the check failed
      // and no corrective change could be made.
      expect(resumed.text).toContain(
        "Delivery note from Orba: the requested change could not be completed in this run",
      );
      expect(resumed.text).toContain("no corrective change could be made");
    },
  );

  it(
    "(i) the attempt-17 build-2 replay: three distinct refusal families each get a corrective pass, and a fourth family closes at the cap (cycle 144)",
    { timeout: 120_000 },
    async () => {
      scenario.mode = "incident-budget";
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + repair (anchor family) + final completion
      // pass (marker/responsive family) + one budget pass
      // (overlay family). The fourth family arrives after the
      // budget is spent: no fifth agent call.
      expect(scenario.calls).toBe(4);
      // Pass 1 is the repair form, quoting the anchor refusal.
      expect(scenario.prompts[1]).toContain(
        "The delivery check for the website you are building did not pass yet",
      );
      expect(scenario.prompts[1]).toContain("#main");
      // Pass 2 is the cycle-121 completion form (its gate was
      // open: nothing published), quoting the marker family.
      expect(scenario.prompts[2]).toContain("This is the final completion pass");
      expect(scenario.prompts[2]).toContain("@@END@@");
      // Pass 3 is a budget corrective pass in the repair form,
      // quoting the overlay refusal the completion pass's
      // re-review surfaced.
      expect(scenario.prompts[3]).toContain(
        "The delivery check for the website you are building did not pass yet",
      );
      expect(scenario.prompts[3]).toContain("backdrop-filter");
      // Nothing was ever published, and the failure on the
      // project's record is the FINAL refusal's text — the
      // unresolved team photograph — not an earlier family's
      // (cycle 144 record fix; attempt 17's panel kept the
      // second refusal's text after the run closed on the
      // third).
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions ?? []).toEqual([]);
      expect(delivery?.currentPreview).toBeNull();
      expect(delivery?.deliveryFailure).not.toBeNull();
      expect(delivery?.deliveryFailure?.run).toBe(resumed.runId);
      expect(delivery?.deliveryFailure?.reason).toContain("assets/team.jpg");
      expect(delivery?.deliveryFailure?.reason).not.toContain("@@END@@");
      expect(delivery?.deliveryFailure?.reason).not.toContain("backdrop-filter");
      // The platform's delivery note closes the run.
      expect(resumed.text).toContain(
        "Delivery note from Orba: this run's changes are saved in the project workspace, but they could not be published as a new version",
      );
      expect(resumed.text).toContain("assets/team.jpg");
    },
  );

  it(
    "(j) a refusal family that repeats with changed bytes mints no budget pass after the completion pass (cycle 144)",
    { timeout: 120_000 },
    async () => {
      scenario.mode = "incident-repeat";
      const resumed = await driveResume();
      expect(resumed.status).toBe("completed");
      // Primary + repair + the completion pass its own gate
      // grants. The third review repeats the anchor family
      // (bytes changed, problem set identical), so the
      // fingerprint budget grants nothing further even
      // though only two of the three passes are spent.
      expect(scenario.calls).toBe(3);
      expect(scenario.prompts[2]).toContain("This is the final completion pass");
      const delivery = projectDelivery(dbFile, "a", "alice", conversation);
      expect(delivery?.versions ?? []).toEqual([]);
      expect(delivery?.deliveryFailure).not.toBeNull();
      expect(delivery?.deliveryFailure?.run).toBe(resumed.runId);
      expect(delivery?.deliveryFailure?.reason).toContain("#main");
      expect(resumed.text).toContain(
        "Delivery note from Orba: this run's changes are saved in the project workspace, but they could not be published as a new version",
      );
    },
  );
});

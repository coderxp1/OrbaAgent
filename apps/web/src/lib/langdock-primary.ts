import {
  LANGDOCK_AGENT_API_ENDPOINT,
  createLangdockAgentApiClient,
  createStreamingHttpsPost,
  readLangdockApiKeyFile,
  type LangdockAgentApiClient,
  type LangdockAgentTextResult,
} from "@orbaagent/agent-runtime";
import { randomUUID } from "node:crypto";
import { createRunToken } from "./auth/run-token";
import { langdockSpecialistAgents } from "./mcp-hub/specialist-config";

/**
 * Langdock-primary intelligence (paul, 2026-12-08): the branded
 * profiles are the workspace's configured Langdock agents, not
 * IONOS models. Mapping confirmed against the agents' actual
 * configuration, inspected live on staging the same day:
 *   Light → Full-Stack Developer (gpt-6-astra, 10 skills)
 *   Pro   → Principal Engineer (claude-opus-5-5, 20 skills)
 *   Max   → Elite Execution Agent (claude-opus-5-5, 29 skills)
 *   Image → Visual Image Creator (model auto, image generation)
 *   Video → Orba Video Studio (claude-fable-5-1, HeyGen via Langdock)
 * The agents answer with their own models, skills, web search and
 * configured actions. IONOS is never silently substituted: when an
 * agent call fails, the failure is reported as itself.
 */
export const LANGDOCK_PROFILE_AGENTS = {
  light: { role: "fullstack", model: "gpt-6-astra", maxSteps: 8 },
  pro: { role: "principal", model: "claude-opus-5-5@default", maxSteps: 12 },
  max: { role: "elite", model: "claude-opus-5-5@default", maxSteps: 20 },
  image: { role: "visual", model: "auto", maxSteps: 8 },
  video: { role: "video", model: "claude-fable-5-1", maxSteps: 20 },
} as const;

export type LangdockProfile = keyof typeof LANGDOCK_PROFILE_AGENTS;

export function langdockPrimaryEnabled(): boolean {
  // Langdock-primary is the architecture, not an experiment: it is
  // on wherever the agents are configured, and the variable exists
  // only as an emergency off-switch. (The staging gateway refuses
  // to set routing flags by env, so the directive lives in code.)
  return process.env.ORBA_LANGDOCK_PRIMARY_ENABLED !== "false";
}

export function langdockProfileAgent(profile: string): {
  agentId: string;
  agentName: string;
  model: string;
  maxSteps: number;
} | null {
  const entry = LANGDOCK_PROFILE_AGENTS[profile as LangdockProfile];
  if (!entry) return null;
  const configured = langdockSpecialistAgents()[entry.role];
  if (!configured) return null;
  return {
    agentId: configured.agentId,
    agentName: configured.name,
    model: entry.model,
    maxSteps: entry.maxSteps,
  };
}

/**
 * Layer B — the agent workspace protocol (ChatGPT reply #8,
 * 2026-12-17). The enforced layers (the v1 unchanged-deliverable
 * outcome and the v2 canonical-root publication guards) catch a
 * shadow copy after the run has made one; this instruction layer
 * exists so the agent does not create the shape in the first
 * place: one canonical root, changes applied to the canonical
 * files, no full-site backup copies in the publishable workspace,
 * scratch only in qa/, rollback through the platform's version
 * history, statically verifiable element bindings and overlay
 * structure (cycle 146), functional completeness of delivered
 * forms, anchors, navigation and scripts (cycle 148), anchor
 * targets that arrive meaningfully in view when activated
 * (cycle 150), and verification of the canonical deliverable
 * before any completion report. Exported so a test can pin
 * its presence
 * (langdock-primary.test.ts) — if this text is ever shortened,
 * the pinned commitments must survive.
 */
export const ORBA_WORKSPACE_PROTOCOL =
  "\n\n[Orba project workspace protocol — system context for project work]\n" +
  "The workspace holds ONE canonical site. Before changing anything, identify its " +
  "canonical root and entry page (the index.html the published preview serves) and " +
  "preserve them: apply every change directly to the canonical files, never to a " +
  "copy. Never create a full-site backup copy inside the workspace (no backups/, " +
  "site-before-…/, mirror or copy trees): the platform keeps a version history of " +
  "every published version, so rollback uses that history, never a workspace " +
  "copy — and a second complete site tree can shadow the canonical one when the " +
  "site is published. Temporary and scratch files belong only in the qa/ folder, " +
  "the designated scratch area, which is never published. Every file you deliver " +
  "must be complete: never leave a build marker or placeholder (such as @@END@@) " +
  "in a delivered file, and before you end a pass, re-read each file you wrote " +
  "and confirm it ends where you intended — balanced tags, braces and rules; a " +
  "file that stops mid-rule or mid-tag is unfinished, however complete the rest " +
  "of the site is. Write whole files with the file-writing tool when one is " +
  "available instead of appending fragments through shell commands. Declare each " +
  "element binding in its own single-variable statement — one variable per const, " +
  "let or var statement, never a comma-joined list — because the platform verifies " +
  "the classes your scripts toggle by reading the files, and it can only credit a " +
  "binding it can resolve on its own. Build fixed overlays and menus so their " +
  "correctness is visible in the static files: a fixed element that covers the " +
  "viewport, or whose height comes from opposing top and bottom insets, must not " +
  "sit inside an ancestor carrying a filter, backdrop-filter, transform, " +
  "perspective or matching will-change — give a backdrop blur its own dedicated " +
  "layer element rather than an ancestor of the fixed element, and do not rely on " +
  "switching the property off at runtime in the open state, because a state the " +
  "platform cannot prove from the files is judged as if the property still " +
  "applied. Completeness is functional as well as textual, and it is yours to " +
  "establish before you report a delivery complete. Every form you deliver " +
  "must work: it carries a real submission target or a submit handler bound " +
  "in a script, and every in-page reference — a link, an anchor, a form " +
  "action — that names an element resolves to an element that exists in the " +
  "delivered page. Parse every script you deliver with a real syntax check " +
  "before you finish, not by re-reading it: a script that does not parse is " +
  "unfinished, however complete the rest of the site is. Verify the " +
  "navigation at every viewport width the delivery supports, desktop " +
  "included: a menu control present in the page must open a visible " +
  "navigation whose items a visitor can see and use at that width — a " +
  "control that is hidden at a supported width, or that opens nothing " +
  "usable, is a defect to fix, not a delivery to report as working. An anchor " +
  "that resolves is not necessarily an anchor that arrives. Activating a " +
  "navigation item must bring the section it names meaningfully into view at " +
  "every viewport width the delivery supports, phone included: give every " +
  "anchored target the scroll offset it needs — scroll-margin or an " +
  "equivalent offset — so a fixed or sticky header cannot cover the section " +
  "once scrolling settles, and let no target rest off-screen or effectively " +
  "invisible after the scroll comes to rest. Verify arrival, not just " +
  "resolution: activate each navigation item and confirm the named section " +
  "is visibly presented, rather than trusting that a resolving href " +
  "guarantees a visitor can see where the link took them. Before reporting a " +
  "modification complete, verify with the tools that the requested change is " +
  "present in the canonical deliverable — the entry page and the files it " +
  "references. Never report a modification as delivered when the published site " +
  "does not contain it.";

let client: LangdockAgentApiClient | undefined;

export async function runLangdockPrimaryChat(input: {
  profile: string;
  history: Array<{ role: "user" | "assistant"; text: string }>;
  identity?: { tenantId: string; userId: string };
  conversationId?: string;
  runId?: string;
  signal?: AbortSignal;
  onText?: (delta: string) => void;
  onToolCall?: (call: { id: string; name: string; arguments: Record<string, unknown> }) => void;
  onToolResult?: (result: { toolCallId: string; success: boolean }) => void;
  onReasoning?: () => void;
  onImage?: (image: { url: string; name?: string; mimeType?: string; model?: string }) => void;
}): Promise<{ agent: NonNullable<ReturnType<typeof langdockProfileAgent>>; result: LangdockAgentTextResult }> {
  const agent = langdockProfileAgent(input.profile);
  if (!agent) throw new Error("LANGDOCK_PROFILE_UNMAPPED");
  // Execution bridge context (paul, 2026-12-08): when the agent has
  // Orba's project tools attached in Langdock, it can execute in
  // THIS user's workspace for THIS conversation. The run token is
  // minted per run, bound to the user and conversation, and is
  // appended only to the API-bound copy of the final user message —
  // the stored transcript keeps the user's own words.
  let history = input.history;
  // Presentation guidance (paul, 2026-12-08): every primary run gets
  // the house style — natural, concise prose; short questions get
  // short answers; inline code for short technical values; headings,
  // bold and code blocks only when the answer is genuinely
  // structured or the user asked for detail.
  const presentation =
    "\n\n[Orba response style — system context for this run]\n" +
    "Answer naturally and concisely, in plain prose. Short questions get short " +
    "answers. Use inline code for short technical values (ids, paths, command " +
    "results). Avoid headings, bold and code blocks unless the answer is " +
    "genuinely structured or the user asked for detail.";
  history = history.map((entry, index) =>
    index === history.length - 1 && entry.role === "user"
      ? { ...entry, text: entry.text + presentation }
      : entry,
  );
  if (
    input.identity && input.conversationId && input.runId &&
    /^session_[0-9]{13}$/.test(input.conversationId)
  ) {
    const runToken = createRunToken({
      tenantId: input.identity.tenantId,
      userId: input.identity.userId,
      conversationId: input.conversationId,
      runId: input.runId,
      profile: input.profile,
    });
    if (runToken) {
      const bridge =
        "\n\n[Orba execution bridge — system context for this run]\n" +
        "You have Orba project tools attached (project_run_command, project_patch_file, " +
        "project_write_file, delegate_task, project_list_files, project_read_file, connector_read). " +
        "They execute inside this user's Orba " +
        "workspace, which persists across calls. When the assignment requires creating, " +
        "changing, building or inspecting anything real, use them instead of describing " +
        "the work. Questions about the environment, privileges, files or installed " +
        "software mean the user's Orba workspace: check them with these Orba tools, " +
        "not with any built-in shell of your own, which is a different sandbox. " +
        "Always pass conversation_id=\"" + input.conversationId + "\" and " +
        "run_token=\"" + runToken + "\" exactly as given. Verify results with the tools " +
        "(list files, run tests or builds) before reporting completion, and only claim " +
        "deliverables the tools confirm." +
        " Images generated in this conversation are also saved into the workspace " +
        "under assets/generated/ — reference those local files in project work " +
        "instead of the chat image links, and never retype a signed image URL " +
        "from the conversation: the local copies are the reliable source." +
        // Connector reads (CONNECTOR-BINDING-DIAGNOSIS, Option A):
        // the user's own connected apps are reachable ONLY through
        // the bridge's connector_read tool, which resolves the
        // connection this user authorized in Orba, fresh per call.
        // Integration actions attached to the agent in Langdock
        // resolve under the operator's account and can never see
        // a customer's connection — the agent must not attempt
        // them for the user's apps.
        " The user's connected apps (the ones they authorized in Orba, such as " +
        "GitHub, Google Drive, Gmail, Slack, Notion or Jira) are read through the " +
        "connector_read tool, never through any integration actions attached to " +
        "you directly: those cannot see the user's own connections. Use " +
        "connector_read with action \"list\" to see which apps this user has " +
        "connected, \"describe\" for an app's approved read operation and its " +
        "parameters, and \"read\" to run it. If connector_read reports an app is " +
        "not connected, tell the user it needs connecting in Settings → " +
        "Connections — do not claim the data another way." +
        // Agent-to-agent orchestration (paul, 2026-12-09): the work
        // profiles can hand a self-contained subtask to a sibling
        // profile through the bridge's delegate_task tool. This is
        // a platform capability, not a workflow script: the caller
        // decides when a specialist's craft is the point.
        (input.profile === "light" || input.profile === "pro" || input.profile === "max"
          ? " You can also delegate a self-contained subtask to a sibling Orba profile " +
            "with the delegate_task tool (same conversation_id and run_token): profile " +
            "\"image\" (Orba Image) for original photography and illustration, \"video\" " +
            "(Orba Video) for rendered video, and " +
            "\"light\", \"pro\" or \"max\" when a second specialist's engineering, research, " +
            "writing or analysis would materially improve the result. Delegated work runs " +
            "in this same workspace; assets it generates are saved into the workspace and " +
            "their paths are returned to you. Delegate when the specialist's craft is the " +
            "point of the subtask; do routine work yourself. When you report a delivered " +
            "video to the user, describe the video itself — never name the rendering " +
            "provider, a video ID or a file link: the user watches the finished video " +
            "in the preview, not through a link. " +
            // Video routing (paul, 2026-12-09): every video
            // trigger goes through HeyGen via Orba Video.
            "Whenever the assignment asks for video in any form — generate a video, " +
            "a landing page with a video, a hero video, a commercial or ad video — " +
            "delegate that part to Orba Video (profile \"video\"): Orba Video renders " +
            "through the HeyGen integration, and the finished file is saved into this " +
            "workspace for you to use. Never render a video locally yourself (no ffmpeg " +
            "slideshows or motion loops built from stills) as a substitute for a " +
            "requested video."
          : "") +
        (input.profile === "video"
          ? " You are Orba Video. Render every video through your HeyGen integration — " +
            "it is the only video renderer: a request for any video (a clip, a hero " +
            "video, a commercial) is a HeyGen render. Never substitute a locally " +
            "rendered video, a slideshow or a motion loop built from stills. If the " +
            "HeyGen action is unavailable or refused, report exactly that and stop; " +
            "do not improvise an alternative renderer. Start the render first, then " +
            "keep checking its status with the HeyGen get-video actions until the " +
            "render completes — never end your turn while a render is still in " +
            "progress, and never promise that a player will appear or update later: " +
            "Orba delivers finished files inside this conversation, and an " +
            "unfinished render delivers nothing. Presentation rule (paul, " +
            "2026-12-09): the user watches the finished video in a player Orba " +
            "attaches to this conversation automatically — Orba reads the " +
            "finished video's address from your tool results, so never put a " +
            "video URL, a video ID or the rendering provider's name in your " +
            "reply, and never discuss the rendering machinery. Describe only " +
            "the video itself: what it shows, its length and its format."
          : "");
      const designStandard =
        "\n\n[Orba website design standard — system context for website work]\n" +
        "When the assignment is a website, hold it to a professional studio standard: " +
        "a real brand with a logo or wordmark in the header and a favicon; a deliberate " +
        "webfont pairing with an editorial type scale and oversized display headlines; " +
        "original photography generated with your image tool (saved under " +
        "assets/generated/) used in the hero and throughout — CSS-drawn placeholders " +
        "and grey boxes are a failure; full editorial composition (hero, work or " +
        "collections, story, services, FAQ, call-to-action, complete footer); motion " +
        "with intent (reveal on scroll, hover states, smooth scrolling) and navigation " +
        "and controls that all work — no dead buttons. If the user asks for a hero " +
        "video (or any video on the page): delegate it to Orba Video with the " +
        "delegate_task tool — Orba Video renders through the HeyGen integration, " +
        "and the finished video file is saved into this workspace for you to embed. " +
        "Never build a locally rendered motion video, a slideshow or a photo " +
        "sequence as a substitute for the requested video, and never present one " +
        "as if it were the rendered video. If the delegation reports that HeyGen " +
        "was unavailable, state that plainly in your final summary and deliver the " +
        "strongest photographic hero instead, saying exactly that. Build the page in pieces with the " +
        "patch tool, then verify: every local reference resolves to a real file and " +
        "the layout holds at desktop, tablet and mobile widths.";
      history = history.map((entry, index) =>
        index === history.length - 1 && entry.role === "user"
          ? { ...entry, text: entry.text + bridge + ORBA_WORKSPACE_PROTOCOL + designStandard }
          : entry,
      );
    }
  }
  const call = {
    agentId: agent.agentId,
    messages: history,
    maxSteps: agent.maxSteps,
    signal: input.signal,
    onText: input.onText,
    onToolCall: input.onToolCall,
    onToolResult: input.onToolResult,
    onReasoning: input.onReasoning,
    onImage: input.onImage,
  };
  const result = await runCallWithRetry(call, input.runId, input.signal);
  return { agent, result };
}

function getClient(): LangdockAgentApiClient {
  client ??= createLangdockAgentApiClient({
    authorization: async () => "Bearer " + (await readLangdockApiKeyFile()),
    // The streaming post's timeout is an IDLE timeout (re-armed on
    // every chunk). A single long, silent tool execution — a 3.5
    // minute ffmpeg render in the 2026-12-08 benchmark — starved it
    // at 150s and severed the run mid-task. 620s aligned with the
    // worker's 560s dispatch cap plus margin, but benchmark run 6
    // (2026-12-09) still died: Langdock-side tool executions (its
    // own clip rendering) stream NOTHING while they run, and one
    // outlasted 620s of silence. 900s covers more of that range;
    // the retry below covers the rest.
    streamPost: createStreamingHttpsPost([LANGDOCK_AGENT_API_ENDPOINT], 900_000, 33_554_432),
  });
  return client;
}

type AgentCall = Parameters<LangdockAgentApiClient["runText"]>[0];

/**
 * One retry on a transient transport failure (benchmark run 6:
 * the first call died on TRANSPORT_TIMEOUT after the agent had
 * already built most of the site through the bridge, and the
 * whole turn ended with "Please try again"). The request is
 * stateless — history travels with it — and the agent re-inspects
 * the workspace on the fresh attempt, so re-issuing it is safe.
 * A user abort is never retried.
 */
async function runCallWithRetry(
  call: AgentCall,
  runId: string | undefined,
  signal: AbortSignal | undefined,
): Promise<LangdockAgentTextResult> {
  const active = getClient();
  try {
    return await active.runText(call);
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    const transient =
      code === "TRANSPORT_TIMEOUT" || code === "HTTP_502" || code === "HTTP_503" || code === "HTTP_504";
    if (!transient || signal?.aborted) throw error;
    console.info(
      `[LANGDOCK-PRIMARY] run ${runId ?? "unknown"} transport failure (${String(code)}); retrying the call once`,
    );
    return await active.runText(call);
  }
}

/**
 * A delegated run (paul, 2026-12-09): one Orba profile executes a
 * self-contained task handed to it by another profile, inside the
 * SAME user's workspace for the SAME conversation. The delegated
 * run's token is marked delegated — it authorizes workspace
 * execution but never a further delegation, so delegation depth
 * is exactly one and recursion cannot consume resources. The
 * delegated agent gets the execution bridge (its own configured
 * actions, under its own token) but not the design standard: the
 * caller's task text carries the requirements.
 */
export async function runLangdockDelegatedTask(input: {
  profile: string;
  task: string;
  identity: { tenantId: string; userId: string };
  conversationId: string;
  signal?: AbortSignal;
  onImage?: (image: { url: string; name?: string; mimeType?: string; model?: string }) => void;
  onToolCall?: (call: { id: string; name: string; arguments: Record<string, unknown> }) => void;
}): Promise<{
  agent: NonNullable<ReturnType<typeof langdockProfileAgent>>;
  result: LangdockAgentTextResult;
  childRunId: string;
}> {
  const agent = langdockProfileAgent(input.profile);
  if (!agent) throw new Error("LANGDOCK_PROFILE_UNMAPPED");
  const childRunId = `deleg_${randomUUID()}`;
  let context =
    "\n\n[Orba delegated assignment — system context]\n" +
    "You are working as a delegated specialist inside a larger Orba assignment for " +
    "this user. Complete the task above with your own tools and skills, then end " +
    "with a concise report of exactly what you produced. Do not delegate further." +
    (input.profile === "video"
      ? " You are Orba Video: render the video through your HeyGen integration — " +
        "it is the only video renderer. Never substitute a locally rendered video, " +
        "a slideshow or a motion loop built from stills. If the HeyGen action is " +
        "unavailable or refused, report exactly that and stop; do not improvise " +
        "an alternative renderer. Work efficiently: start the render first, " +
        "then check its status until it completes — do not spend steps on " +
        "anything else while it renders. When the render completes, include " +
        "the video file's download URL in your report so the platform can " +
        "save it into the workspace."
      : "");
  const runToken = createRunToken(
    {
      tenantId: input.identity.tenantId,
      userId: input.identity.userId,
      conversationId: input.conversationId,
      runId: childRunId,
      profile: input.profile,
      delegated: true,
    },
    3600,
  );
  if (runToken) {
    context +=
      " You have Orba project tools attached; they execute in the SAME workspace as " +
      "the assignment that delegated to you (conversation_id=\"" + input.conversationId + "\", " +
      "run_token=\"" + runToken + "\"). Images you generate are also saved into that " +
      "workspace under assets/generated/ — report those local paths in your summary, " +
      "never a signed image URL.";
    // Layer B applies to delegated runs too: they execute in the
    // same workspace, so the same canonical-root discipline holds.
    context += ORBA_WORKSPACE_PROTOCOL;
  }
  const result = await runCallWithRetry(
    {
      agentId: agent.agentId,
      messages: [{ role: "user", text: input.task + context }],
      maxSteps: agent.maxSteps,
      signal: input.signal,
      onImage: input.onImage,
      onToolCall: input.onToolCall,
    },
    childRunId,
    input.signal,
  );
  return { agent, result, childRunId };
}

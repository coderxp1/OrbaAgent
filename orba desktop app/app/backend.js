const { BrowserWindow, ipcMain, net, session, shell } = require("electron");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const { createServer } = require("node:http");

const media = require("./media");
const ui = pathToFileURL(path.join(__dirname, "index.html")).href;
const backend = new URL(process.env.ORBA_DESKTOP_BACKEND || "https://orbaagent.dev");
if (
  backend.username ||
  backend.password ||
  backend.href !== `${backend.origin}/` ||
  !(
    backend.protocol === "https:" ||
    (backend.protocol === "http:" && ["localhost", "127.0.0.1"].includes(backend.hostname))
  )
) {
  throw new Error("Choose an HTTPS backend origin or a loopback test server.");
}
const partition = `persist:orba-${require("node:crypto").createHash("sha256").update(backend.origin).digest("hex")}`;

function request(route, body, onFrame, method) {
  return new Promise((resolve, reject) => {
    const req = net.request({
      url: new URL(route, backend).href,
      method: method || (body ? "POST" : "GET"),
      session: session.fromPartition(partition),
      useSessionCookies: true,
      redirect: "error",
    });
    if (body) {
      req.setHeader("Content-Type", "application/json");
      req.setHeader("Origin", backend.origin);
    }
    req.on("error", reject);
    req.on("response", (res) => {
      const decoder = new TextDecoder();
      let pending = "";
      let done = false;
      const streaming = onFrame && res.statusCode === 200;
      res.on("error", reject);
      res.on("aborted", () => reject(new Error("Connection interrupted.")));
      res.on("data", (chunk) => {
        pending += decoder.decode(chunk, { stream: true });
        if (pending.length > 4 * 1024 * 1024) {
          req.abort();
          reject(new Error("Response exceeded the size limit."));
          return;
        }
        if (!streaming) return;
        const frames = pending.split(/\r?\n\r?\n/);
        pending = frames.pop();
        try {
          for (const frame of frames) {
            const data = frame
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n");
            if (data === "[DONE]") done = true;
            else if (data) onFrame(JSON.parse(data));
          }
        } catch (error) {
          reject(error);
          req.abort();
        }
      });
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          // Surface the API's own human-readable error (e.g. the login
          // route's "E-mail or password is incorrect." or the private
          // stage's pilot message) instead of a bare status code, so a
          // refused sign-in in Desktop says why it was refused.
          let serverMessage = "";
          try {
            const parsed = JSON.parse(pending + decoder.decode());
            if (
              typeof parsed?.error === "string" &&
              parsed.error.length > 0 &&
              parsed.error.length <= 300
            )
              serverMessage = parsed.error;
          } catch {
            /* non-JSON error body: fall through to the status text */
          }
          const message =
            res.statusCode === 402
              ? "Upgrade your subscription to continue."
              : serverMessage || `Orba returned HTTP ${res.statusCode}`;
          return reject(Object.assign(new Error(message), { status: res.statusCode }));
        }
        if (res.statusCode === 204) return resolve(true);
        if (streaming) return done ? resolve(true) : reject(new Error("Chat stream interrupted."));
        try {
          resolve(JSON.parse(pending + decoder.decode()));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function authorizeWithGoogle() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  let complete;
  let fail;
  let redeeming = false;
  const result = new Promise((resolve, reject) => {
    complete = resolve;
    fail = reject;
  });
  const receiver = createServer(async (req, res) => {
    const target = new URL(req.url, "http://127.0.0.1");
    const code = target.searchParams.get("code");
    if (
      req.method !== "GET" ||
      target.pathname !== "/orba-callback" ||
      !/^[A-Za-z0-9_-]{43}$/.test(code || "") ||
      redeeming
    ) {
      res.writeHead(404).end();
      return;
    }
    redeeming = true;
    try {
      const sessionResult = await request("/api/auth/desktop/redeem", { code, verifier });
      if (!sessionResult.success) throw new Error("Sign-in was declined.");
      res
        .writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        })
        .end("You are signed in. Return to Orba Desktop.");
      complete(true);
    } catch (error) {
      res
        .writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
        .end("Sign-in failed. Try again from Orba Desktop.");
      fail(error);
    }
  });
  const timeout = setTimeout(() => fail(new Error("Google sign-in expired. Try again.")), 180000);
  try {
    await new Promise((resolve, reject) => {
      receiver.once("error", reject);
      receiver.listen(0, "127.0.0.1", resolve);
    });
    const target = new URL("/api/auth/oauth/google", backend);
    target.searchParams.set(
      "next",
      `/api/auth/desktop/finish?${new URLSearchParams({ port: String(receiver.address().port), challenge })}`,
    );
    await shell.openExternal(target.href);
    return await result;
  } finally {
    clearTimeout(timeout);
    receiver.close();
  }
}

// Keep tool arguments and provider output outside the native renderer:
// only the derived label crosses IPC, never arguments or output.
// Labels mirror Web's ToolActivity.stepLabel (which derives them from
// packages/shared executionActivity.normalizeToolName); the three legacy
// labels below predate Web's wording and are kept verbatim because the
// integration harness asserts them.
const activityLabels = new Map([
  ["artifact_list", "Check workspace artifacts"],
  ["capabilities_inspect", "Inspect available capabilities"],
  ["read_connected_app", "Read from a connected app"],
  ["github_acceptance_write", "Update the GitHub repository"],
  ["github_acceptance_read", "Inspect the GitHub repository"],
  ["private_workspace_create_text", "Create a workspace file"],
  ["private_workspace_read_text", "Read a workspace file"],
  ["test_runner", "Run tests"],
  ["execute_shell", "Run a command"],
]);

const KNOWN_TOOL_NAMES = [
  "project_run_command",
  "project_read_file",
  "project_list_files",
  "project_patch_file",
  "project_write_file",
  "project_validate",
  "project_visual_review",
  "project_publish",
  "project_generate_image",
  "project_generate_video",
  "project_import_font",
  "delegate_task",
];

function normalizeToolName(name) {
  for (const known of KNOWN_TOOL_NAMES) if (name.includes(known)) return known;
  const segments = name.split(/(?:__|\/|\.)/).filter(Boolean);
  return segments.at(-1) ?? name;
}

function baseName(value) {
  if (typeof value !== "string" || !value) return undefined;
  const name = value.split("/").filter(Boolean).at(-1);
  return name ? name.slice(0, 60) : undefined;
}

function stepLabel(rawName, args) {
  const name = normalizeToolName(rawName);
  if (activityLabels.has(name)) return activityLabels.get(name);
  const file = baseName(args?.path) ?? baseName(args?.file) ?? baseName(args?.filename);
  if (rawName === "reasoning") return "Considering options";
  if (rawName.includes("tool_search")) return "Looking up tools";
  if (name === "delegate_task") {
    switch (args?.profile) {
      case "image":
        return "Delegating photography to Orba Image";
      case "video":
        return "Delegating video to Orba Video";
      case "light":
        return "Delegating to Orba Light";
      case "pro":
        return "Delegating to Orba Pro";
      case "max":
        return "Delegating to Orba Max";
      default:
        return "Delegating to another Orba agent";
    }
  }
  switch (name) {
    case "project_read_file":
      return file ? `Reading ${file}` : "Reading files";
    case "project_list_files":
      return "Inspecting files";
    case "project_patch_file":
      return file ? `Editing ${file}` : "Editing files";
    case "project_write_file":
      return file ? `Creating ${file}` : "Creating files";
    case "project_run_command":
      return "Running a command";
    case "project_visual_review":
      return "Checking the preview";
    case "project_publish":
      return "Publishing the project";
    case "project_validate":
      return "Validating the project";
    case "project_generate_image":
      return "Generating an image";
    case "project_generate_video":
      return "Generating a video";
    case "project_import_font":
      return "Importing a font";
    case "media_image_generate":
      return "Generating an image";
    case "media_video_generate":
      return "Generating a video";
  }
  if (/image/.test(name)) return "Generating an image";
  if (/video/.test(name)) return "Generating a video";
  const words = name.replace(/_/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Run a tool";
}

// The external integration a tool call exercised, if any — a verbatim
// mirror of Web's conversation-context.integrationForTool, so the
// desktop contextual panel names integrations exactly as Web does.
// Only the derived name crosses IPC, never arguments or output.
const BRIDGE_TOOLS = new Set([
  "project_run_command",
  "project_read_file",
  "project_patch_file",
  "project_list_files",
  "list_projects",
]);
const WEB_TOOLS = new Set(["open_url", "fetch_url", "read_url", "web_search", "search_web"]);
function integrationForTool(rawName) {
  const name = normalizeToolName(String(rawName || ""));
  if (BRIDGE_TOOLS.has(name)) return "Orba Execution Engine";
  if (WEB_TOOLS.has(name)) return "Web";
  if (name.includes("heygen")) return "HeyGen";
  if (name.includes("github")) return "GitHub";
  if (name === "image_generation") return "Image generation";
  return undefined;
}
function integrationCounts(names) {
  const counts = new Map();
  for (const raw of names) {
    const integration = integrationForTool(raw);
    if (integration) counts.set(integration, (counts.get(integration) ?? 0) + 1);
  }
  return [...counts.entries()].map(([name, calls]) => ({ name, calls }));
}

function toolActivity(frame) {
  const started = frame.type === "tool_call_start";
  const record = started
    ? frame.toolCall
    : frame.type === "tool_call_result"
      ? frame.toolResult
      : null;
  const id = started ? record?.id : record?.toolCallId;
  if (typeof id !== "string" || id.length === 0 || id.length > 256) return;
  return {
    id,
    label: stepLabel(String(record.name || ""), started ? record.arguments : undefined),
    status: started ? "Running" : record.success === true ? "Succeeded" : "Failed",
    ...(started ? { integration: integrationForTool(record.name) } : {}),
  };
}

const PROFILES = ["light", "pro", "max", "image", "video"];
const REASONING_LEVELS = ["minimal", "low", "medium", "high", "maximum"];
const CONTEXT_MODES = ["automatic", "standard", "extended", "maximum"];
const PROFILE_DEFAULT_REASONING = {
  light: "low",
  pro: "medium",
  max: "high",
  image: "medium",
  video: "medium",
};

// Same normalization as packages/shared normalizeSelection.
function normalizeIntelligence(input) {
  const raw = input && typeof input === "object" ? input : {};
  const profile = PROFILES.includes(raw.profile) ? raw.profile : "pro";
  return {
    profile,
    reasoning: REASONING_LEVELS.includes(raw.reasoning)
      ? raw.reasoning
      : PROFILE_DEFAULT_REASONING[profile],
    context: CONTEXT_MODES.includes(raw.context) ? raw.context : "automatic",
  };
}

const SESSION_ID = /^session_[0-9]{13}$/;
function requireSessionId(id) {
  if (typeof id !== "string" || !SESSION_ID.test(id)) throw new Error("Invalid conversation id.");
  return id;
}

function installBackend() {
  const saveMedia = media.install(partition);
  const workspaces = new Set();
  function handle(name, handler) {
    ipcMain.handle(`orba:${name}`, (event, ...args) => {
      if (
        !event.senderFrame ||
        event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== ui
      )
        throw new Error("Unexpected window.");
      return handler(event, ...args);
    });
  }
  // Computer-use bridge (COMPUTER-USE-DESIGN.md): additive main-process
  // modules behind this same sender-validated choke point. It is
  // installed before any window exists, so its global stop hotkey is
  // registered first; a bridge failure must never take the app down,
  // so installation is guarded and the rest of the backend proceeds.
  try {
    require("./bridge-electron").installBridge({ handle, request });
  } catch (error) {
    console.error("Computer-use bridge failed to start:", error);
  }
  async function access() {
    try {
      const state = await request("/api/billing/status");
      if (!state.allowed) {
        media.clear();
        for (const window of workspaces) window.close();
      }
      return state;
    } catch (error) {
      media.clear();
      for (const window of workspaces) window.close();
      return { allowed: false, state: error.status === 401 ? "signed-out" : "unavailable" };
    }
  }
  async function requireAccess() {
    if (!(await access()).allowed)
      throw new Error("Orba access is unavailable. Check your subscription.");
  }
  let signingIn = false;
  handle("google", async () => {
    if (signingIn) throw new Error("Google sign-in is already open in your browser.");
    signingIn = true;
    try {
      return await authorizeWithGoogle();
    } finally {
      signingIn = false;
    }
  });
  handle("register", () => shell.openExternal(new URL("/register", backend).href));
  handle("access", access);
  handle("checkout", async (_, plan, interval) => {
    if (!["basic", "pro"].includes(plan)) throw new Error("Invalid subscription plan.");
    if (!["monthly", "yearly"].includes(interval)) throw new Error("Invalid billing interval.");
    const { url } = await request("/api/billing/checkout", { plan, interval });
    const target = new URL(url);
    if (target.origin !== "https://checkout.stripe.com" || target.username || target.password)
      throw new Error("Invalid checkout URL.");
    await shell.openExternal(target.href);
  });
  handle("billingPortal", async () => {
    const { url } = await request("/api/billing/portal", {});
    const target = new URL(url);
    if (target.origin !== "https://billing.stripe.com" || target.username || target.password)
      throw new Error("Invalid billing portal URL.");
    await shell.openExternal(target.href);
  });
  handle("save", async (_, id) => {
    await requireAccess();
    return saveMedia(id);
  });
  handle("login", async (_, email, password) => {
    const result = await request("/api/auth/login", { email, password });
    return result.success === true;
  });
  handle("me", async () => (await request("/api/auth/me")).authenticated === true);
  handle("logout", async () => {
    await request("/api/auth/logout", {});
    media.clear();
    for (const window of workspaces) window.close();
    return true;
  });
  const activeChats = new WeakMap();
  handle("cancelChat", async (event, conversationId) => {
    await requireAccess();
    requireSessionId(conversationId);
    const chat = activeChats.get(event.sender);
    if (!chat?.traceId || chat.conversationId !== conversationId) return false;
    const result = await request("/api/chat/runs", { traceId: chat.traceId });
    return result?.cancelled === true;
  });
  handle("chat", async (event, messages, conversationId, intelligence) => {
    await requireAccess();
    requireSessionId(conversationId);
    if (!Array.isArray(messages)) throw new Error("Invalid messages.");
    const sender = event.sender;
    const chat = { conversationId, traceId: null };
    activeChats.set(sender, chat);
    return request(
      "/api/chat",
      {
        modelId: "auto",
        stream: true,
        intelligence: normalizeIntelligence(intelligence),
        trace: { conversationId },
        messages,
      },
      (frame) => {
        if (frame.type === "error")
          throw new Error(frame.error?.message || "Agent execution failed.");
        if (event.sender.isDestroyed()) return;
        if (!chat.traceId && typeof frame.traceId === "string" && /^trace_[a-f0-9-]{36}$/i.test(frame.traceId)) {
          chat.traceId = frame.traceId;
          sender.send("orba:cancellable", conversationId);
        }
        if (frame.type === "stream_reset") event.sender.send("orba:reset");
        const activity = toolActivity(frame);
        if (activity) event.sender.send("orba:activity", activity);
        if (frame.type === "tool_call_result") {
          const artifact = media.register(frame.toolResult, backend.origin);
          if (artifact) event.sender.send("orba:artifact", artifact);
        }
        if (
          frame.type === "agent_activity" &&
          frame.activity?.step === "Activated installed skills" &&
          typeof frame.activity.details === "string" &&
          frame.activity.details
        ) {
          // Same signal Web's useAgentChat folds into the message as
          // activatedSkills for the contextual panel.
          event.sender.send("orba:skills", frame.activity.details.slice(0, 512));
        }
        if (frame.type === "file_changes_detected" && Array.isArray(frame.changes)) {
          // Same frame Web folds into the message as fileChanges; only
          // path + status cross IPC.
          const changes = frame.changes
            .filter((c) => c && typeof c.path === "string" && c.path)
            .slice(0, 50)
            .map((c) => ({
              path: c.path.slice(0, 300),
              status: typeof c.status === "string" ? c.status.slice(0, 40) : "",
            }));
          if (changes.length) event.sender.send("orba:filechanges", changes);
        }
        if (frame.type === "agent_activity" && typeof frame.durationMs === "number") {
          // Run finalization: measured duration (+ optional narration /
          // agent attribution). The renderer folds this into the persistent
          // "Worked for Ns" record, exactly like Web's useAgentChat.
          event.sender.send("orba:summary", {
            durationMs: frame.durationMs,
            narration:
              typeof frame.narration === "string" ? frame.narration.slice(0, 4000) : undefined,
            agentLabel:
              typeof frame.agentLabel === "string" ? frame.agentLabel.slice(0, 200) : undefined,
          });
        }
        if (
          frame.type === "text_delta" &&
          typeof frame.textDelta === "string" &&
          !event.sender.isDestroyed()
        )
          event.sender.send("orba:text", frame.textDelta);
      },
    ).finally(() => {
      if (activeChats.get(sender) === chat) activeChats.delete(sender);
    });
  });
  handle("conversations", async () => {
    await requireAccess();
    const data = await request("/api/chat/conversations");
    const list = Array.isArray(data?.conversations) ? data.conversations : [];
    return list
      .filter((c) => c && typeof c.id === "string" && Array.isArray(c.messages))
      .slice(0, 200)
      .map((c) => ({
        id: c.id,
        title: typeof c.title === "string" ? c.title.slice(0, 200) : "Conversation",
        titleOverride: typeof c.titleOverride === "string" ? c.titleOverride : null,
        pinned: c.pinned === true,
        archived: c.archived === true,
        updatedAt: typeof c.updatedAt === "number" ? c.updatedAt : 0,
        messages: c.messages
          .filter((m) => m && (m.role === "user" || m.role === "assistant"))
          .slice(0, 500)
          .map((m) => ({
            role: m.role,
            content:
              typeof m.content === "string"
                ? m.content
                : Array.isArray(m.content)
                  ? m.content
                      .filter((part) => part?.type === "text" && typeof part.text === "string")
                      .map((part) => part.text)
                      .join("")
                  : "",
            // Contextual-panel fields, mirroring what Web's
            // deriveConversationContext reads from the same stored
            // messages: server-attested agent label, activated skills,
            // file changes (path + status only) and the integrations the
            // message's tool calls exercised (derived here from tool
            // names; the names themselves never cross IPC).
            ...(m.role === "assistant" && typeof m.agentLabel === "string"
              ? { agentLabel: m.agentLabel.slice(0, 200) }
              : {}),
            ...(m.role === "assistant" && typeof m.activatedSkills === "string"
              ? { activatedSkills: m.activatedSkills.slice(0, 512) }
              : {}),
            ...(m.role === "assistant" && Array.isArray(m.fileChanges)
              ? {
                  fileChanges: m.fileChanges
                    .filter((c) => c && typeof c.path === "string" && c.path)
                    .slice(0, 50)
                    .map((c) => ({
                      path: c.path.slice(0, 300),
                      status: typeof c.status === "string" ? c.status.slice(0, 40) : "",
                    })),
                }
              : {}),
            ...(Array.isArray(m.toolCalls)
              ? {
                  integrations: integrationCounts(
                    m.toolCalls
                      .filter((c) => c && typeof c.name === "string")
                      .slice(0, 100)
                      .map((c) => c.name),
                  ),
                }
              : {}),
          })),
      }));
  });
  handle("conversationSave", async (_, conversation) => {
    await requireAccess();
    if (!conversation || typeof conversation !== "object") throw new Error("Invalid conversation.");
    requireSessionId(conversation.id);
    if (!Array.isArray(conversation.messages)) throw new Error("Invalid conversation.");
    return request(
      "/api/chat/conversations",
      {
        conversation: {
          id: conversation.id,
          title:
            typeof conversation.title === "string"
              ? conversation.title.slice(0, 200)
              : "Conversation",
          messages: conversation.messages.slice(0, 500),
          createdAt:
            typeof conversation.createdAt === "number" ? conversation.createdAt : Date.now(),
          updatedAt:
            typeof conversation.updatedAt === "number" ? conversation.updatedAt : Date.now(),
        },
      },
      undefined,
      "PUT",
    );
  });
  handle("conversationPatch", async (_, id, patch) => {
    await requireAccess();
    requireSessionId(id);
    const body = { id };
    if (patch && typeof patch === "object") {
      if (typeof patch.pinned === "boolean") body.pinned = patch.pinned;
      if (typeof patch.archived === "boolean") body.archived = patch.archived;
      if (typeof patch.titleOverride === "string" || patch.titleOverride === null)
        body.titleOverride = patch.titleOverride;
    }
    if (Object.keys(body).length < 2) throw new Error("Nothing to update.");
    return request("/api/chat/conversations", body, undefined, "PATCH");
  });
  handle("permissions", async (_, conversationId) => {
    await requireAccess();
    requireSessionId(conversationId);
    const data = await request(`/api/chat/permissions?c=${encodeURIComponent(conversationId)}`);
    const list = Array.isArray(data?.requests) ? data.requests : [];
    return list
      .slice(0, 20)
      .map((r) => ({
        id: String(r.id || ""),
        tool: String(r.tool || ""),
        summary: String(r.summary || "").slice(0, 1000),
        status: String(r.status || ""),
        decision: r.decision ?? null,
        // Cycle 126 state the renderer needs to describe the card
        // truthfully: whether the creating run is still live, when
        // the request itself expires, and what happened when an
        // approval was dispatched after that run ended.
        runState: ["active", "ended", "unknown"].includes(r.runState) ? r.runState : "unknown",
        expiresAt:
          typeof r.expiresAt === "number" && Number.isFinite(r.expiresAt) ? r.expiresAt : null,
        dispatchStatus: ["claimed", "executed", "failed", "unknown"].includes(r.dispatchStatus)
          ? r.dispatchStatus
          : null,
        dispatchOutcome:
          typeof r.dispatchOutcome === "string" ? r.dispatchOutcome.slice(0, 2000) : null,
      }))
      .filter((r) => r.id);
  });
  handle("permissionDecide", async (_, requestId, decision) => {
    await requireAccess();
    if (typeof requestId !== "string" || !requestId || requestId.length > 256)
      throw new Error("Invalid permission request.");
    if (!["allow_once", "always_allow", "deny_once", "always_deny"].includes(decision))
      throw new Error("Invalid decision.");
    return request("/api/chat/permissions", { requestId, decision });
  });
  handle("runs", async (_, conversationId) => {
    await requireAccess();
    requireSessionId(conversationId);
    const data = await request(
      `/api/chat/runs?conversationId=${encodeURIComponent(conversationId)}`,
    );
    const list = Array.isArray(data?.runs) ? data.runs : [];
    return list
      .slice(0, 50)
      .map((r) => ({
        runId: String(r.runId || ""),
        traceId: String(r.traceId || ""),
        status: String(r.status || ""),
        text: typeof r.text === "string" ? r.text.slice(0, 200000) : "",
        createdAt: typeof r.createdAt === "number" ? r.createdAt : 0,
        finishedAt: typeof r.finishedAt === "number" ? r.finishedAt : null,
        durationMs: typeof r.result?.durationMs === "number" ? r.result.durationMs : undefined,
        narration:
          typeof r.result?.narration === "string" ? r.result.narration.slice(0, 4000) : undefined,
        agentLabel:
          typeof r.result?.agentLabel === "string" ? r.result.agentLabel.slice(0, 200) : undefined,
        // The journal's durable trace records tool names + outcomes
        // only; the integrations they exercised are derived here so the
        // contextual panel can cover runs whose stored messages carry
        // no tool records (e.g. turns driven from Desktop itself).
        integrations: integrationCounts(
          Array.isArray(r.trace?.tools)
            ? r.trace.tools
                .filter((t) => t && typeof t.name === "string")
                .slice(0, 100)
                .map((t) => t.name)
            : [],
        ),
      }))
      .filter((r) => r.runId);
  });
  handle("delivery", async (_, conversationId) => {
    await requireAccess();
    requireSessionId(conversationId);
    // The same endpoint Web's ContextPanel reads for its Artifacts
    // section. It 404s when the conversation produced no project
    // delivery (the common case) — that simply means no section.
    let data;
    try {
      data = await request(
        `/api/worker-projects/delivery?conversation=${encodeURIComponent(conversationId)}`,
      );
    } catch {
      return null;
    }
    const versions = Array.isArray(data?.versions) ? data.versions : [];
    return {
      versions: versions
        .slice(0, 20)
        .map((v) => ({
          id: String(v.id || ""),
          created: typeof v.created === "number" ? v.created : 0,
          reviewStatus: typeof v.reviewStatus === "string" ? v.reviewStatus : null,
          reviewSource:
            v.reviewSource === "technical" || v.reviewSource === "visual"
              ? v.reviewSource
              : undefined,
          current: v.current === true,
        }))
        .filter((v) => v.id),
    };
  });
  handle("registerArtifact", async (_, url) => {
    await requireAccess();
    const registered = media.registerDocument(url, backend.origin);
    if (!registered) throw new Error("That file is not available for download.");
    return registered;
  });
  handle("assets", async (_, conversationId) => {
    await requireAccess();
    requireSessionId(conversationId);
    const data = await request(`/api/chat/assets?c=${encodeURIComponent(conversationId)}`);
    const list = Array.isArray(data?.media) ? data.media : [];
    const out = [];
    for (const item of list.slice(0, 100)) {
      if (!item || typeof item.name !== "string" || !["image", "video"].includes(item.kind))
        continue;
      const registered = media.registerChatAsset(
        conversationId,
        item.name,
        item.kind,
        backend.origin,
      );
      if (registered)
        out.push({
          ...registered,
          name: item.name,
          kind: item.kind,
          size: typeof item.size === "number" ? item.size : 0,
          modifiedAt: typeof item.modifiedAt === "number" ? item.modifiedAt : 0,
        });
    }
    return out;
  });
  handle("workspace", async (_, area) => {
    await requireAccess();
    const marketplace = "/app/integrations/marketplace";
    // Web has no /app/settings index page — its own navigation leads
    // to the skills page — so the Settings area opens that page; the
    // remaining settings areas map to their real Web routes.
    const preview = typeof area === "string" && /^private:session_[0-9]{13}$/.test(area);
    const page = preview ? "/api/internal/site?c=" + requireSessionId(area.slice(8)) : {
      chat: "/app",
      projects: "/app/projects",
      integrations: "/app/integrations/mcp",
      marketplace,
      platform: "/app/integrations/platform-connection",
      settings: "/app/settings/skills",
      skills: "/app/settings/skills",
      agents: "/app/settings/agents",
      permissions: "/app/settings/permissions",
    }[area];
    if (typeof page !== "string") throw new Error("Unknown workspace view.");
    const win = new BrowserWindow({
      width: 1200,
      height: 800,
      webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    workspaces.add(win);
    win.once("closed", () => workspaces.delete(win));
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event, url) => {
      if (preview) {
        event.preventDefault();
        return;
      }
      const target = new URL(url);
      if (target.origin === backend.origin) return;
      event.preventDefault();
      const source = new URL(win.webContents.getURL());
      if (
        source.origin === backend.origin &&
        source.pathname === marketplace &&
        target.origin === "https://connect.composio.dev" &&
        !target.username &&
        !target.password
      ) {
        shell.openExternal(target.href).catch(() => {});
      }
    });
    return win.loadURL(new URL(page, backend).href);
  });
}
module.exports = { installBackend };

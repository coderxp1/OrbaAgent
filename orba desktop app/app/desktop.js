const turns = [];
let conversationId = newSessionId();
let conversationCreatedAt = Date.now();
let activeReply;
let replyStartedAt = 0;
let workingTimer;
let workingEl;
let summaryEl;
let serverSummary;
const element = (id) => document.getElementById(id);
let signedIn = false;
let accessRequest;
let serverConversations = [];
const recoveredRunIds = new Set();
const shownAssetNames = new Set();
let previewClosedFor = null;
let pollTimer;
// Contextual panel state (mirrors Web's ContextPanel): records are
// kept per open conversation and the panel is derived only from what
// its runs actually produced or used — see deriveContext().
let panelMessages = [];
let panelRuns = [];
let panelAssets = [];
let panelVersions = [];
let panelDocuments = new Map();
let liveTurn = null;
let contextOpen = false;

function newSessionId() {
  return `session_${Date.now()}`;
}

function intelligenceSelection() {
  return {
    profile: element("profile-select").value,
    reasoning: element("reasoning-select").value,
    context: element("context-select").value,
  };
}

async function refreshAccess() {
  if (!signedIn) return;
  if (accessRequest) return accessRequest;
  accessRequest = (async () => {
    const state = await window.orba.access();
    if (!signedIn) return;
    element("signin-view").style.display = state.state === "signed-out" ? "flex" : "none";
    element("chat-view").style.display = state.allowed ? "flex" : "none";
    element("billing-view").hidden = state.allowed || state.state === "signed-out";
    element("billing-plans").hidden = state.state !== "expired";
    element("billing-manage-active").hidden = !state.canManage;
    element("billing-manage-expired").hidden = !state.canManage;
    element("billing-status").textContent =
      state.state === "expired"
        ? "Your seven-day trial or paid subscription has ended. Choose a subscription to continue."
        : "Orba cannot verify your access right now. Try again.";
    if (state.state === "signed-out") {
      signedIn = false;
      stopPolling();
    } else if (state.allowed) startPolling();
  })();
  try {
    await accessRequest;
  } finally {
    accessRequest = null;
  }
}
async function accountSignedIn() {
  signedIn = true;
  await refreshAccess();
  if (signedIn) await loadConversations();
}
window.orba
  .me()
  .then((state) => {
    if (state) return accountSignedIn();
  })
  .catch(() => {});
window.addEventListener("focus", () => refreshAccess().catch(() => {}));
setInterval(() => refreshAccess().catch(() => {}), 15000);
async function signInWithGoogle() {
  try {
    element("login-error").textContent = "Finish signing in in your browser.";
    if (await window.orba.google()) await accountSignedIn();
  } catch (err) {
    element("login-error").textContent = err.message;
  }
}
async function upgrade(plan, interval) {
  try {
    await window.orba.checkout(plan, interval);
    element("billing-status").textContent =
      "Complete checkout in your browser, then return to Orba.";
  } catch (err) {
    element("billing-status").textContent = err.message;
  }
}
async function manageSubscription() {
  try {
    await window.orba.billingPortal();
  } catch (err) {
    alert(err.message);
  }
}
async function signIn() {
  const password = element("password");
  try {
    element("login-error").textContent = "";
    if (await window.orba.login(element("email").value, password.value)) await accountSignedIn();
  } catch (err) {
    element("login-error").textContent = err.message;
  } finally {
    password.value = "";
  }
}
async function logOut() {
  if (activeReply) return;
  try {
    await window.orba.logout();
    signedIn = false;
    stopPolling();
    element("billing-view").hidden = true;
    newChat();
    element("email").value = "";
    element("chat-view").style.display = "none";
    element("signin-view").style.display = "flex";
  } catch (err) {
    alert(err.message);
  }
}
function newChat() {
  if (activeReply) return;
  conversationId = newSessionId();
  conversationCreatedAt = Date.now();
  turns.length = 0;
  recoveredRunIds.clear();
  shownAssetNames.clear();
  previewClosedFor = null;
  resetPanel();
  element("messages").replaceChildren();
  element("permissions").replaceChildren();
  closePreview();
  renderConversationList();
}
function handleKeyPress(e) {
  if (e.key === "Enter") sendMessage();
}
function showPrivatePreview(item) {
  const marker = "[Private preview](/api/internal/site?c=" + conversationId + ")";
  if (!item.textContent.endsWith(marker)) return;
  const id = conversationId;
  item.textContent = item.textContent.slice(0, -marker.length);
  const link = document.createElement("button");
  link.textContent = "Open private preview";
  link.className = "btn";
  link.onclick = () => window.orba.workspace("private:" + id).catch((err) => alert(err.message));
  item.append(document.createElement("br"), link);
}
function bubble(role, text) {
  const item = document.createElement("div");
  item.className = `message ${role}`;
  item.textContent = text;
  if (role === "bot") showPrivatePreview(item);
  element("messages").appendChild(item);
  item.scrollIntoView();
  return item;
}

// ---- Server conversations (source of truth) ----
async function loadConversations() {
  try {
    serverConversations = await window.orba.conversations();
  } catch {
    serverConversations = [];
  }
  renderConversationList();
}
function renderConversationList() {
  const list = element("conversation-list");
  if (!list) return;
  list.replaceChildren();
  const visible = serverConversations.filter((c) => !c.archived);
  const sorted = [...visible].sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt,
  );
  for (const convo of sorted) {
    const row = document.createElement("div");
    row.className = `conversation-item${convo.id === conversationId ? " active" : ""}`;
    const open = document.createElement("button");
    open.type = "button";
    open.className = "conversation-open";
    open.textContent =
      (convo.pinned ? "Pinned: " : "") + (convo.titleOverride || convo.title || "Conversation");
    open.title = open.textContent;
    open.onclick = () => openConversation(convo.id);
    row.appendChild(open);
    const pin = document.createElement("button");
    pin.type = "button";
    pin.className = "conversation-action";
    pin.textContent = convo.pinned ? "Unpin" : "Pin";
    pin.onclick = () => patchConversation(convo.id, { pinned: !convo.pinned });
    const rename = document.createElement("button");
    rename.type = "button";
    rename.className = "conversation-action";
    rename.textContent = "Rename";
    rename.onclick = () => {
      const title = prompt("Rename conversation", convo.titleOverride || convo.title || "");
      if (title !== null) patchConversation(convo.id, { titleOverride: title.trim() || null });
    };
    const archive = document.createElement("button");
    archive.type = "button";
    archive.className = "conversation-action";
    archive.textContent = "Archive";
    archive.onclick = () => patchConversation(convo.id, { archived: true });
    row.append(pin, rename, archive);
    list.appendChild(row);
  }
}
async function patchConversation(id, patch) {
  try {
    await window.orba.conversationPatch(id, patch);
    const convo = serverConversations.find((c) => c.id === id);
    if (convo) Object.assign(convo, patch);
    renderConversationList();
  } catch (err) {
    alert(err.message);
  }
}
async function openConversation(id) {
  if (activeReply) return;
  const convo = serverConversations.find((c) => c.id === id);
  if (!convo) return;
  conversationId = convo.id;
  conversationCreatedAt = convo.updatedAt || Date.now();
  turns.length = 0;
  recoveredRunIds.clear();
  shownAssetNames.clear();
  previewClosedFor = null;
  resetPanel();
  panelMessages = convo.messages.filter((m) => m.role === "assistant");
  element("messages").replaceChildren();
  element("permissions").replaceChildren();
  closePreview();
  for (const message of convo.messages) {
    if (message.content) {
      turns.push({ role: message.role, content: message.content });
      bubble(message.role === "user" ? "user" : "bot", message.content);
    }
  }
  renderConversationList();
  // Opening a conversation triggers server-side resume of interrupted
  // runs; polling folds finished runs into the transcript.
  await recoverRuns();
  await refreshPermissions();
  await refreshAssets();
  await refreshDelivery();
  await refreshDocuments();
}
async function saveConversation() {
  const firstUser = turns.find((t) => t.role === "user");
  const title = firstUser
    ? firstUser.content.trim().slice(0, 36) || "Conversation"
    : "Conversation";
  try {
    await window.orba.conversationSave({
      id: conversationId,
      title,
      messages: [...turns],
      createdAt: conversationCreatedAt,
      updatedAt: Date.now(),
    });
    await loadConversations();
  } catch {
    /* sync is best-effort; the server transcript from the run journal still recovers work */
  }
}

// ---- Run recovery ----
async function recoverRuns() {
  if (!signedIn) return;
  let runs;
  try {
    runs = await window.orba.runs(conversationId);
  } catch {
    return;
  }
  panelRuns = runs;
  renderContextPanel();
  const existing = new Set(
    turns.filter((t) => t.role === "assistant").map((t) => t.content.trim()),
  );
  for (const run of runs) {
    if (run.status !== "completed" || recoveredRunIds.has(run.runId)) continue;
    let text = (run.text || "").trim();
    if (run.narration && text.startsWith(run.narration))
      text = text.slice(run.narration.length).replace(/^\s+/, "");
    if (!text || existing.has(text)) {
      recoveredRunIds.add(run.runId);
      continue;
    }
    recoveredRunIds.add(run.runId);
    existing.add(text);
    turns.push({ role: "assistant", content: text });
    bubble("bot", text);
  }
}

// ---- Permission cards ----
function permissionHint(request) {
  if (request.runState === "active") {
    return "The agent is paused on this step. Nothing runs until you decide.";
  }
  if (request.runState === "ended") {
    return "This run has ended. If you allow it, Orba will dispatch the stored action once and report the result here.";
  }
  return "Nothing runs until you decide. If the run that asked has ended, allowing will dispatch the stored action once and Orba will report the result here.";
}
function permissionDispatchNote(request) {
  if (typeof request.dispatchOutcome === "string" && request.dispatchOutcome)
    return request.dispatchOutcome;
  if (request.dispatchStatus === "claimed") return "Dispatch is in progress.";
  if (request.dispatchStatus === "executed") return "The stored action was dispatched once.";
  if (request.dispatchStatus === "failed") return "Dispatch failed.";
  if (request.dispatchStatus === "unknown")
    return "The dispatch outcome is unknown, so it will not be retried automatically.";
  return "";
}
function permissionNoteText(request) {
  if (request.status === "expired") {
    return `Expired — this was not decided in time, so it did not run: ${request.summary}`;
  }
  const decision = request.decision ? request.decision.replace(/_/g, " ") : "decided";
  let text = `Permission ${decision}: ${request.summary}`;
  const dispatchNote = permissionDispatchNote(request);
  if (dispatchNote) text += ` — ${dispatchNote}`;
  return text;
}
async function refreshPermissions() {
  if (!signedIn) return;
  let requests;
  try {
    requests = await window.orba.permissions(conversationId);
  } catch {
    return;
  }
  const box = element("permissions");
  box.replaceChildren();
  for (const request of requests) {
    if (request.status === "pending") box.appendChild(permissionCard(request));
    else if (
      request.status === "expired" ||
      request.decision ||
      request.dispatchOutcome ||
      request.dispatchStatus
    ) {
      const note = document.createElement("p");
      note.className = "permission-note";
      note.textContent = permissionNoteText(request);
      box.appendChild(note);
    }
  }
}
function permissionCard(request) {
  const card = document.createElement("div");
  card.className = "permission-card";
  card.setAttribute("role", "alertdialog");
  card.setAttribute("aria-label", "Permission request");
  const title = document.createElement("div");
  title.className = "permission-title";
  title.textContent =
    request.tool === "project_run_command"
      ? "Run a command in your workspace"
      : request.tool === "project_patch_file"
        ? "Edit a file in your workspace"
        : "Run an operation in your workspace";
  const summary = document.createElement("p");
  summary.className = "permission-summary";
  summary.textContent = request.summary;
  const hint = document.createElement("p");
  hint.className = "permission-hint";
  hint.textContent = permissionHint(request);
  const actions = document.createElement("div");
  actions.className = "permission-actions";
  const choices = [
    ["Deny", "deny_once"],
    ["Allow once", "allow_once"],
    ["Always allow", "always_allow"],
    ["Always block", "always_deny"],
  ];
  for (const [label, decision] of choices) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.onclick = async () => {
      for (const b of actions.querySelectorAll("button")) b.disabled = true;
      try {
        await window.orba.permissionDecide(request.id, decision);
        card.replaceChildren();
        const done = document.createElement("p");
        done.className = "permission-note";
        done.textContent =
          label === "Allow once"
            ? "Allowed once"
            : label === "Always allow"
              ? "Always allowed"
              : label === "Always block"
                ? "Always blocked"
                : "Denied";
        card.appendChild(done);
        await refreshPermissions();
      } catch (err) {
        alert(err.message);
        await refreshPermissions();
      }
    };
    actions.appendChild(button);
  }
  card.append(title, summary, hint, actions);
  return card;
}

// ---- Delivered media / preview pane ----
function mediaElement(item, fullSize) {
  const preview = document.createElement(item.video ? "video" : "img");
  preview.src = `orba-media://${item.id}/preview`;
  if (item.video) {
    preview.controls = true;
    preview.style.width = "100%";
  } else {
    preview.alt = item.name || "Generated image";
    preview.style.maxWidth = "100%";
  }
  if (fullSize && !item.video) preview.style.width = "100%";
  return preview;
}
function openPreview(item, assets) {
  const pane = element("preview-pane");
  const body = element("preview-body");
  body.replaceChildren();
  if (assets && assets.length > 1) {
    const select = document.createElement("select");
    select.setAttribute("aria-label", "Delivered media");
    for (const entry of assets) {
      const option = document.createElement("option");
      option.value = entry.name;
      option.textContent = entry.name;
      if (entry.name === item.name) option.selected = true;
      select.appendChild(option);
    }
    select.onchange = () => {
      const next = assets.find((a) => a.name === select.value);
      if (next) openPreview(next, assets);
    };
    body.appendChild(select);
  }
  body.appendChild(mediaElement(item, true));
  const download = document.createElement("button");
  download.textContent = "Download";
  download.onclick = () => window.orba.save(item.id).catch((err) => alert(err.message));
  body.appendChild(download);
  pane.hidden = false;
}
function closePreview() {
  element("preview-pane").hidden = true;
  element("preview-body").replaceChildren();
}
function closePreviewByUser() {
  const select = element("preview-body").querySelector("select");
  previewClosedFor = select ? select.value : "__closed__";
  closePreview();
}
async function refreshAssets() {
  if (!signedIn) return;
  let assets;
  try {
    assets = await window.orba.assets(conversationId);
  } catch {
    return;
  }
  panelAssets = assets;
  renderContextPanel();
  if (!assets.length) return;
  // Images are also shown inline once; videos never appear in the chat
  // flow — they live only in the preview pane.
  for (const item of assets) {
    if (item.video || shownAssetNames.has(item.name)) continue;
    shownAssetNames.add(item.name);
    const card = bubble("bot", "");
    card.appendChild(mediaElement(item, false));
    const download = document.createElement("button");
    download.textContent = "Download";
    download.onclick = () => window.orba.save(item.id).catch((err) => alert(err.message));
    card.appendChild(download);
  }
  const newest = assets[0];
  if (previewClosedFor !== newest.name && previewClosedFor !== "__closed__")
    openPreview(newest, assets);
}

// ---- Contextual panel ----
// A faithful port of Web's deriveConversationContext +
// contextHasContent, fed from the desktop-available sources of the
// same records: the stored conversation's messages (agent labels,
// activated skills, file changes, per-message integration counts
// derived in the main process from tool names), the run journal
// (agent labels + trace-derived integration counts) for turns whose
// stored messages carry no tool records, the delivered-assets list,
// the project delivery versions, and document artifacts linked from
// answers. Attribution alone never summons the panel.
function resetPanel() {
  panelMessages = [];
  panelRuns = [];
  panelAssets = [];
  panelVersions = [];
  panelDocuments = new Map();
  liveTurn = null;
  contextOpen = false;
  renderContextPanel();
}
function deriveContext() {
  const agents = new Map();
  const skills = [];
  const integrations = new Map();
  const files = new Map();
  const addIntegrations = (list) => {
    for (const entry of list || [])
      integrations.set(entry.name, (integrations.get(entry.name) ?? 0) + entry.calls);
  };
  const messagesHaveToolRecords = panelMessages.some(
    (m) => m.agentLabel || m.activatedSkills || m.fileChanges || m.integrations,
  );
  if (messagesHaveToolRecords) {
    for (const message of panelMessages) {
      if (message.agentLabel)
        agents.set(message.agentLabel, (agents.get(message.agentLabel) ?? 0) + 1);
      if (message.activatedSkills && !skills.includes(message.activatedSkills))
        skills.push(message.activatedSkills);
      for (const change of message.fileChanges ?? [])
        if (!files.has(change.path)) files.set(change.path, change.status);
      addIntegrations(message.integrations);
    }
  } else {
    for (const run of panelRuns) {
      if (run.status !== "completed") continue;
      if (run.agentLabel) agents.set(run.agentLabel, (agents.get(run.agentLabel) ?? 0) + 1);
      addIntegrations(run.integrations);
    }
  }
  if (liveTurn) {
    if (liveTurn.agentLabel && !messagesHaveToolRecords)
      agents.set(liveTurn.agentLabel, (agents.get(liveTurn.agentLabel) ?? 0) + 1);
    if (liveTurn.activatedSkills && !skills.includes(liveTurn.activatedSkills))
      skills.push(liveTurn.activatedSkills);
    for (const change of liveTurn.fileChanges)
      if (!files.has(change.path)) files.set(change.path, change.status);
    if (!messagesHaveToolRecords)
      addIntegrations(
        [...liveTurn.integrations.entries()].map(([name, calls]) => ({ name, calls })),
      );
  }
  return {
    agents: [...agents.entries()].map(([label, turns]) => ({ label, turns })),
    skills,
    integrations: [...integrations.entries()].map(([name, calls]) => ({ name, calls })),
    files: [...files.entries()].map(([path, status]) => ({ path, status })),
  };
}
function contextHasContent(context) {
  return (
    context.skills.length > 0 ||
    context.integrations.length > 0 ||
    context.files.length > 0 ||
    panelAssets.length > 0 ||
    panelVersions.length > 0 ||
    panelDocuments.size > 0
  );
}
function versionBadge(version) {
  return version.reviewStatus === "reviewed"
    ? version.reviewSource === "technical"
      ? "Technical review passed"
      : "Automated visual review passed"
    : version.reviewStatus === "incomplete"
      ? "Review incomplete"
      : version.current
        ? "Current preview"
        : "";
}
function contextSection(name, count, rows) {
  const section = document.createElement("section");
  section.className = "context-section";
  const header = document.createElement("button");
  header.type = "button";
  header.className = "context-section-header";
  header.setAttribute("aria-expanded", "true");
  const title = document.createElement("span");
  title.textContent = name;
  const badge = document.createElement("span");
  badge.className = "context-count";
  badge.textContent = String(count);
  header.append(title, badge);
  const body = document.createElement("div");
  body.className = "context-rows";
  for (const row of rows) body.appendChild(row);
  header.onclick = () => {
    const collapsed = body.style.display === "none";
    body.style.display = collapsed ? "" : "none";
    header.setAttribute("aria-expanded", String(collapsed));
  };
  section.append(header, body);
  return section;
}
function contextRow(main, sub) {
  const row = document.createElement("p");
  row.className = "context-row";
  const label = document.createElement("span");
  label.className = "context-row-main";
  label.textContent = main;
  row.appendChild(label);
  if (sub) {
    const detail = document.createElement("span");
    detail.className = "context-row-sub";
    detail.textContent = sub;
    row.appendChild(detail);
  }
  return row;
}
function renderContextPanel() {
  const toggle = element("context-toggle");
  const pane = element("context-pane");
  if (!toggle || !pane) return;
  const context = deriveContext();
  const has = contextHasContent(context);
  toggle.hidden = !has;
  if (!has) {
    pane.hidden = true;
    contextOpen = false;
    return;
  }
  pane.hidden = !contextOpen;
  if (!contextOpen) return;
  const body = element("context-body");
  body.replaceChildren();
  const artifactRows = [];
  for (const version of panelVersions.slice(0, 5)) {
    const row = contextRow(
      `Website version${version.current ? " · current preview" : ""}`,
      [new Date(version.created).toLocaleString(), versionBadge(version)]
        .filter(Boolean)
        .join(" · "),
    );
    row.classList.add("context-action");
    row.title = "Open projects";
    row.onclick = () => openWorkspace("projects");
    artifactRows.push(row);
  }
  for (const item of panelAssets) {
    const row = contextRow(item.name, item.video ? "Video" : "Image");
    row.classList.add("context-action");
    row.onclick = () => openPreview(item, panelAssets);
    artifactRows.push(row);
  }
  for (const doc of panelDocuments.values()) {
    const row = contextRow(doc.name, "Document · click to download");
    row.classList.add("context-action");
    row.onclick = () => window.orba.save(doc.id).catch((err) => alert(err.message));
    artifactRows.push(row);
  }
  for (const file of context.files.slice(0, 8))
    artifactRows.push(contextRow(file.path, file.status));
  if (artifactRows.length)
    body.appendChild(
      contextSection(
        "Artifacts",
        panelVersions.length + panelAssets.length + panelDocuments.size + context.files.length,
        artifactRows,
      ),
    );
  if (context.agents.length)
    body.appendChild(
      contextSection(
        "Agents",
        context.agents.length,
        context.agents.map((agent) =>
          contextRow(agent.label, agent.turns + (agent.turns === 1 ? " turn" : " turns")),
        ),
      ),
    );
  if (context.skills.length)
    body.appendChild(
      contextSection(
        "Skills",
        context.skills.length,
        context.skills.map((skill) => contextRow(skill)),
      ),
    );
  if (context.integrations.length)
    body.appendChild(
      contextSection(
        "Integrations",
        context.integrations.length,
        context.integrations.map((integration) =>
          contextRow(
            integration.name,
            integration.calls + (integration.calls === 1 ? " call" : " calls"),
          ),
        ),
      ),
    );
}
function toggleContextPanel(force) {
  contextOpen = typeof force === "boolean" ? force : !contextOpen;
  renderContextPanel();
}
async function refreshDelivery() {
  if (!signedIn) return;
  try {
    const delivery = await window.orba.delivery(conversationId);
    panelVersions = delivery?.versions ?? [];
  } catch {
    panelVersions = [];
  }
  renderContextPanel();
}
// Documents an agent produced into the workspace are delivered on
// Web as links in the answer text; on Desktop the same links are
// registered with the main process (which validates origin, path
// and document type) and offered as downloads in the panel.
const ARTIFACT_LINK = /\]\((\/api\/artifacts\/[^)\s]+)\)|(\/api\/artifacts\/[^\s)\]]+)/g;
async function refreshDocuments() {
  ARTIFACT_LINK.lastIndex = 0;
  const found = new Map();
  for (const turn of turns) {
    if (typeof turn.content !== "string") continue;
    for (const match of turn.content.matchAll(ARTIFACT_LINK)) {
      const url = match[1] || match[2];
      if (url && !found.has(url)) found.set(url, null);
    }
  }
  for (const url of found.keys()) {
    if (panelDocuments.has(url)) continue;
    try {
      const registered = await window.orba.registerArtifact(url);
      if (registered) panelDocuments.set(url, registered);
    } catch {
      /* not a downloadable document; the panel stays honest */
    }
  }
  renderContextPanel();
}

// ---- Polling for the open conversation ----
function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    if (!signedIn || activeReply) return;
    refreshPermissions().catch(() => {});
    recoverRuns().catch(() => {});
    refreshAssets().catch(() => {});
    refreshDelivery().catch(() => {});
  }, 4000);
}
function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

// ---- Activity timeline ----
const activityRows = new Map();
function formatElapsed(totalSeconds) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
window.orba.onActivity(({ id, label, status, integration }) => {
  if (!activeReply) return;
  if (status === "Running" && integration && liveTurn) {
    liveTurn.integrations.set(integration, (liveTurn.integrations.get(integration) ?? 0) + 1);
    renderContextPanel();
  }
  let row = activityRows.get(id);
  if (!row) {
    row = document.createElement("p");
    row.className = "tool-activity";
    row.setAttribute("role", "status");
    activeReply.before(row);
    activityRows.set(id, row);
  }
  row.dataset.status = status;
  row.textContent = `${label} \u00b7 ${status}`;
  row.scrollIntoView();
});
window.orba.onSummary((summary) => {
  serverSummary = summary;
  if (liveTurn && summary?.agentLabel) {
    liveTurn.agentLabel = summary.agentLabel;
    renderContextPanel();
  }
});
window.orba.onSkills((skills) => {
  if (liveTurn) {
    liveTurn.activatedSkills = skills;
    renderContextPanel();
  }
});
window.orba.onFileChanges((changes) => {
  if (liveTurn) {
    liveTurn.fileChanges = changes;
    renderContextPanel();
  }
});
function startWorking() {
  replyStartedAt = Date.now();
  serverSummary = undefined;
  workingEl = document.createElement("p");
  workingEl.className = "working-indicator";
  workingEl.setAttribute("role", "status");
  workingEl.textContent = "Working for 0s";
  activeReply.before(workingEl);
  workingTimer = setInterval(() => {
    if (workingEl)
      workingEl.textContent = `Working for ${formatElapsed((Date.now() - replyStartedAt) / 1000)}`;
  }, 1000);
}
function finishActivities() {
  if (workingTimer) {
    clearInterval(workingTimer);
    workingTimer = null;
  }
  for (const row of activityRows.values()) {
    if (row.dataset.status === "Running") {
      row.dataset.status = "Interrupted";
      row.textContent = row.textContent.replace(/ \u00b7 Running$/, " \u00b7 No result recorded");
    }
  }
  activityRows.clear();
  const durationMs =
    typeof serverSummary?.durationMs === "number"
      ? serverSummary.durationMs
      : Date.now() - replyStartedAt;
  if (workingEl && durationMs > 0) {
    summaryEl = document.createElement("p");
    summaryEl.className = "worked-indicator";
    summaryEl.textContent = `Worked for ${formatElapsed(durationMs / 1000)}`;
    if (serverSummary?.agentLabel) summaryEl.textContent += ` \u00b7 ${serverSummary.agentLabel}`;
    workingEl.replaceWith(summaryEl);
  } else if (workingEl) workingEl.remove();
  workingEl = null;
}

window.orba.onReset(() => {
  if (activeReply) activeReply.textContent = "";
});
window.orba.onArtifact(({ id, video }) => {
  if (video) {
    // Videos are the deliverable, never a player or link in chat:
    // they open in the preview pane instead.
    openPreview({ id, video: true, name: "" }, null);
    return;
  }
  const card = bubble("bot", "");
  const preview = document.createElement("img");
  preview.src = `orba-media://${id}/preview`;
  preview.style.maxWidth = "100%";
  preview.alt = "Generated image";
  const download = document.createElement("button");
  download.textContent = "Download";
  download.onclick = () => window.orba.save(id).catch((err) => alert(err.message));
  card.append(preview, download);
});
window.orba.onText((text) => {
  if (activeReply) {
    activeReply.textContent += text;
    activeReply.scrollIntoView();
  }
});
let stopButton;
window.orba.onCancellable((id) => {
  if (!activeReply || id !== conversationId || stopButton) return;
  const button = document.createElement("button");
  stopButton = button;
  button.className = "btn";
  button.textContent = "Stop";
  button.onclick = async () => {
    button.disabled = true;
    try {
      if (!(await window.orba.cancelChat(id))) throw new Error("Run is no longer active.");
      button.textContent = "Stopped";
    } catch (error) {
      button.disabled = false;
      button.textContent = "Retry stop";
      button.title = error.message;
    }
  };
  activeReply.before(button);
});
async function sendMessage() {
  const text = element("chat-input").value.trim();
  if (!text || activeReply) return;
  element("chat-input").value = "";
  bubble("user", text);
  activeReply = bubble("bot", "");
  liveTurn = { integrations: new Map(), fileChanges: [] };
  startWorking();
  const turn = { role: "user", content: text };
  try {
    await window.orba.chat([...turns, turn], conversationId, intelligenceSelection());
    // IPC stream events and the invoke resolution travel on separate
    // channels: give frames the main process already forwarded a beat
    // to land before judging whether the reply has text.
    await new Promise((resolve) => setTimeout(resolve, 120));
    turns.push(turn);
    if (activeReply.textContent)
      turns.push({ role: "assistant", content: activeReply.textContent });
    else activeReply.textContent = "Open the workspace to review the result.";
    showPrivatePreview(activeReply);
    await saveConversation();
    await refreshAssets();
    await refreshPermissions();
    await refreshDelivery();
    await refreshDocuments();
  } catch (err) {
    bubble("bot", err.message);
  } finally {
    stopButton?.remove();
    stopButton = null;
    finishActivities();
    activeReply = null;
    if (liveTurn) {
      panelMessages = [
        ...panelMessages,
        {
          agentLabel: liveTurn.agentLabel,
          activatedSkills: liveTurn.activatedSkills,
          fileChanges: liveTurn.fileChanges,
          integrations: [...liveTurn.integrations.entries()].map(([name, calls]) => ({
            name,
            calls,
          })),
        },
      ];
      liveTurn = null;
      renderContextPanel();
    }
  }
}
async function openWorkspace(area) {
  try {
    await window.orba.workspace(area);
  } catch (err) {
    alert(err.message);
  }
}

// ---- Computer-use bridge indicator ----
// The badge mirrors the main-process indicator state (idle / viewing
// / controlling); it is driven by bridge activity in main, never by
// renderer requests. Stop goes through the local-UI IPC handler.
function renderBridgeIndicator(state) {
  const chip = element("bridge-indicator");
  if (!chip) return;
  if (state === "viewing" || state === "controlling") {
    chip.hidden = false;
    chip.style.display = "inline-flex";
    element("bridge-indicator-label").textContent =
      state === "controlling" ? "Orba is controlling this device" : "Orba is viewing this device";
  } else {
    chip.hidden = true;
    chip.style.display = "none";
  }
}
async function stopBridge() {
  try {
    await window.orba.bridgeStop();
  } catch {
    /* the indicator resyncs from main below */
  }
  try {
    renderBridgeIndicator((await window.orba.bridgeStatus()).indicator);
  } catch {
    /* bridge unavailable */
  }
}
if (window.orba.onBridgeState) {
  window.orba.onBridgeState(renderBridgeIndicator);
  window.orba
    .bridgeStatus()
    .then((s) => renderBridgeIndicator(s.indicator))
    .catch(() => {});
}

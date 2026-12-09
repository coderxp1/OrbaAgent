const turns = [];
let conversationId = crypto.randomUUID();
let activeReply;
const element = id => document.getElementById(id);
let signedIn = false;
let accessRequest;
async function refreshAccess() {
  if (!signedIn) return;
  if (accessRequest) return accessRequest;
  accessRequest = (async () => {
    const state = await window.orba.access();
    if (!signedIn) return;
    element('signin-view').style.display = state.state === 'signed-out' ? 'flex' : 'none';
    element('chat-view').style.display = state.allowed ? 'flex' : 'none';
    element('billing-view').hidden = state.allowed || state.state === 'signed-out';
    element('billing-plans').hidden = state.state !== 'expired';
    element('billing-manage-active').hidden = !state.canManage;
    element('billing-manage-expired').hidden = !state.canManage;
    element('billing-status').textContent = state.state === 'expired'
      ? 'Your seven-day trial or paid subscription has ended. Choose a subscription to continue.'
      : 'Orba cannot verify your access right now. Try again.';
    if (state.state === 'signed-out') signedIn = false;
  })();
  try { await accessRequest; } finally { accessRequest = null; }
}
async function accountSignedIn() {
  signedIn = true;
  await refreshAccess();
}
window.orba.me().then(state => { if (state) return accountSignedIn(); }).catch(() => {});
window.addEventListener('focus', () => refreshAccess().catch(() => {}));
setInterval(() => refreshAccess().catch(() => {}),15000);
async function signInWithGoogle() {
  try {
    element('login-error').textContent = 'Finish signing in in your browser.';
    if (await window.orba.google()) await accountSignedIn();
  } catch (err) { element('login-error').textContent = err.message; }
}
async function upgrade(plan, interval) {
  try {
    await window.orba.checkout(plan, interval);
    element('billing-status').textContent = 'Complete checkout in your browser, then return to Orba.';
  } catch (err) { element('billing-status').textContent = err.message; }
}
async function manageSubscription() {
  try { await window.orba.billingPortal(); } catch (err) { alert(err.message); }
}
async function signIn() {
  const password = element('password');
  try {
    element('login-error').textContent = '';
    if (await window.orba.login(element('email').value, password.value)) await accountSignedIn();
  } catch (err) { element('login-error').textContent = err.message; }
  finally { password.value = ''; }
}
async function logOut() {
  if (activeReply) return;
  try {
    await window.orba.logout();
    signedIn = false;
    element('billing-view').hidden = true;
    newChat();
    element('email').value = '';
    element('chat-view').style.display = 'none';
    element('signin-view').style.display = 'flex';
  } catch (err) { alert(err.message); }
}
function newChat() {
  if (activeReply) return;
  conversationId = crypto.randomUUID();
  turns.length = 0;
  element('messages').replaceChildren();
}
function handleKeyPress(e) { if (e.key === 'Enter') sendMessage(); }
function bubble(role, text) {
  const item = document.createElement('div');
  item.className = 'message ' + role;
  item.textContent = text;
  element('messages').appendChild(item);
  item.scrollIntoView();
  return item;
}
const activityRows = new Map();

window.orba.onActivity(({ id, label, status }) => {
  if (!activeReply) return;
  let row = activityRows.get(id);
  if (!row) {
    row = document.createElement('p');
    row.className = 'tool-activity';
    row.setAttribute('role', 'status');
    activeReply.before(row);
    activityRows.set(id, row);
  }
  row.dataset.status = status;
  row.textContent = label + ' · ' + status;
  row.scrollIntoView();
});

function finishActivities() {
  for (const row of activityRows.values()) {
    if (row.dataset.status === 'Running') {
      row.dataset.status = 'Interrupted';
      row.textContent = row.textContent.replace(/ · Running$/, ' · No result recorded');
    }
  }
  activityRows.clear();
}

window.orba.onReset(() => { if (activeReply) activeReply.textContent = ''; });
window.orba.onArtifact(({ id, video }) => {
  const card = bubble('bot', '');
  const preview = document.createElement(video ? 'video' : 'img');
  preview.src = 'orba-media://' + id + '/preview';
  preview.style.maxWidth = '100%';
  if (video) preview.controls = true;
  else preview.alt = 'Generated image';
  const download = document.createElement('button');
  download.textContent = 'Download';
  download.onclick = () => window.orba.save(id).catch(err => alert(err.message));
  card.append(preview, download);
});
window.orba.onText(text => {
  if (activeReply) { activeReply.textContent += text; activeReply.scrollIntoView(); }
});
async function sendMessage() {
  const text = element('chat-input').value.trim();
  if (!text || activeReply) return;
  element('chat-input').value = '';
  bubble('user', text);
  activeReply = bubble('bot', '');
  const turn = { role: 'user', content: text };
  try {
    await window.orba.chat([...turns, turn], conversationId);
    turns.push(turn);
    if (activeReply.textContent) turns.push({ role: 'assistant', content: activeReply.textContent });
    else activeReply.textContent = 'Open the workspace to review the result.';
  } catch (err) { bubble('bot', err.message); }
  finally { finishActivities(); activeReply = null; }
}
async function openWorkspace(area) {
  try { await window.orba.workspace(area); } catch (err) { alert(err.message); }
}

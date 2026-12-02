const turns = [];
let conversationId = crypto.randomUUID();
let activeReply;
const element = id => document.getElementById(id);
function showChat() {
  element('signin-view').style.display = 'none';
  element('chat-view').style.display = 'flex';
}
window.orba.me().then(signedIn => { if (signedIn) showChat(); }).catch(() => {});
async function signIn() {
  const password = element('password');
  try {
    element('login-error').textContent = '';
    if (await window.orba.login(element('email').value, password.value)) showChat();
  } catch (err) { element('login-error').textContent = err.message; }
  finally { password.value = ''; }
}
async function logOut() {
  if (activeReply) return;
  try {
    await window.orba.logout();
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
  finally { activeReply = null; }
}
async function openWorkspace(area) {
  try { await window.orba.workspace(area); } catch (err) { alert(err.message); }
}

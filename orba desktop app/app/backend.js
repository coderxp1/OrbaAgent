const { BrowserWindow, ipcMain, net, session, shell } = require('electron');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { createServer } = require('node:http');

const media = require('./media');
const ui = pathToFileURL(path.join(__dirname, 'index.html')).href;
const backend = new URL(process.env.ORBA_DESKTOP_BACKEND || 'https://orbaagent.dev');
if (backend.username || backend.password || backend.href !== backend.origin + '/' ||
    !(backend.protocol === 'https:' || (backend.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(backend.hostname)))) {
  throw new Error('Choose an HTTPS backend origin or a loopback test server.');
}
const partition = 'persist:orba-' + require('node:crypto').createHash('sha256').update(backend.origin).digest('hex');

function request(route, body, onFrame) {
  return new Promise((resolve, reject) => {
    const req = net.request({ url: new URL(route, backend).href, method: body ? 'POST' : 'GET',
      session: session.fromPartition(partition), useSessionCookies: true, redirect: 'error' });
    if (body) {
      req.setHeader('Content-Type', 'application/json');
      req.setHeader('Origin', backend.origin);
    }
    req.on('error', reject);
    req.on('response', res => {
      const decoder = new TextDecoder();
      let pending = '';
      let done = false;
      const streaming = onFrame && res.statusCode === 200;
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('Connection interrupted.')));
      res.on('data', chunk => {
        pending += decoder.decode(chunk, { stream: true });
        if (pending.length > 4 * 1024 * 1024) { req.abort(); reject(new Error('Response exceeded the size limit.')); return; }
        if (!streaming) return;
        const frames = pending.split(/\r?\n\r?\n/);
        pending = frames.pop();
        try {
          for (const frame of frames) {
            const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
            if (data === '[DONE]') done = true;
            else if (data) onFrame(JSON.parse(data));
          }
        } catch (error) { reject(error); req.abort(); }
      });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const message = res.statusCode === 402 ? 'Upgrade your subscription to continue.' : 'Orba returned HTTP ' + res.statusCode;
          return reject(Object.assign(new Error(message), { status:res.statusCode }));
        }
        if (res.statusCode === 204) return resolve(true);
        if (streaming) return done ? resolve(true) : reject(new Error('Chat stream interrupted.'));
        try { resolve(JSON.parse(pending + decoder.decode())); } catch (error) { reject(error); }
      });
    });
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function authorizeWithGoogle() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  let complete;
  let fail;
  let redeeming = false;
  const result = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  const receiver = createServer(async (req, res) => {
    const target = new URL(req.url, 'http://127.0.0.1');
    const code = target.searchParams.get('code');
    if (req.method !== 'GET' || target.pathname !== '/orba-callback' || !/^[A-Za-z0-9_-]{43}$/.test(code || '') || redeeming) {
      res.writeHead(404).end();
      return;
    }
    redeeming = true;
    try {
      const sessionResult = await request('/api/auth/desktop/redeem', {code,verifier});
      if (!sessionResult.success) throw new Error('Sign-in was declined.');
      res.writeHead(200, {'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'})
        .end('You are signed in. Return to Orba Desktop.');
      complete(true);
    } catch (error) {
      res.writeHead(400, {'Content-Type':'text/plain; charset=utf-8'}).end('Sign-in failed. Try again from Orba Desktop.');
      fail(error);
    }
  });
  const timeout = setTimeout(() => fail(new Error('Google sign-in expired. Try again.')), 180000);
  try {
    await new Promise((resolve, reject) => {
      receiver.once('error', reject);
      receiver.listen(0, '127.0.0.1', resolve);
    });
    const target = new URL('/api/auth/oauth/google', backend);
    target.searchParams.set('next', '/api/auth/desktop/finish?' + new URLSearchParams({port:String(receiver.address().port),challenge}));
    await shell.openExternal(target.href);
    return await result;
  } finally { clearTimeout(timeout); receiver.close(); }
}

// Keep tool arguments and provider output outside the native renderer.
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

function toolActivity(frame) {
  const started = frame.type === 'tool_call_start';
  const record = started ? frame.toolCall : frame.type === 'tool_call_result' ? frame.toolResult : null;
  const id = started ? record?.id : record?.toolCallId;
  if (typeof id !== 'string' || id.length === 0 || id.length > 256) return;
  return { id, label: activityLabels.get(record.name) || 'Run a tool',
    status: started ? 'Running' : record.success === true ? 'Succeeded' : 'Failed' };
}

function installBackend() {
  const saveMedia = media.install(partition);
  const workspaces = new Set();
  function handle(name, handler) {
    ipcMain.handle('orba:' + name, (event, ...args) => {
      if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== ui) throw new Error('Unexpected window.');
      return handler(event, ...args);
    });
  }
  async function access() {
    try {
      const state = await request('/api/billing/status');
      if (!state.allowed) {
        media.clear();
        for (const window of workspaces) window.close();
      }
      return state;
    } catch (error) {
      media.clear();
      for (const window of workspaces) window.close();
      return {allowed:false,state:error.status === 401 ? 'signed-out' : 'unavailable'};
    }
  }
  async function requireAccess() {
    if (!(await access()).allowed) throw new Error('Orba access is unavailable. Check your subscription.');
  }
  let signingIn = false;
  handle('google', async () => {
    if (signingIn) throw new Error('Google sign-in is already open in your browser.');
    signingIn = true;
    try { return await authorizeWithGoogle(); } finally { signingIn = false; }
  });
  handle('register', () => shell.openExternal(new URL('/register', backend).href));
  handle('access', access);
  handle('checkout', async (_, plan, interval) => {
    if (!['basic','pro'].includes(plan)) throw new Error('Invalid subscription plan.');
    if (!['monthly','yearly'].includes(interval)) throw new Error('Invalid billing interval.');
    const {url} = await request('/api/billing/checkout', {plan, interval});
    const target = new URL(url);
    if (target.origin !== 'https://checkout.stripe.com' || target.username || target.password) throw new Error('Invalid checkout URL.');
    await shell.openExternal(target.href);
  });
  handle('billingPortal', async () => {
    const {url} = await request('/api/billing/portal', {});
    const target = new URL(url);
    if (target.origin !== 'https://billing.stripe.com' || target.username || target.password) throw new Error('Invalid billing portal URL.');
    await shell.openExternal(target.href);
  });
  handle('save', async (_, id) => { await requireAccess(); return saveMedia(id); });
  handle('login', async (_, email, password) => {
    const result = await request('/api/auth/login', { email, password });
    return result.success === true;
  });
  handle('me', async () => (await request('/api/auth/me')).authenticated === true);
  handle('logout', async () => {
    await request('/api/auth/logout', {});
    media.clear();
    for (const window of workspaces) window.close();
    return true;
  });
  handle('chat', async (event, messages, conversationId) => {
    await requireAccess();
    return request('/api/chat', {
    modelId: 'auto', stream: true, trace: { conversationId }, messages,
  }, frame => {
    if (frame.type === 'error') throw new Error(frame.error?.message || 'Agent execution failed.');
    if (event.sender.isDestroyed()) return;
    if (frame.type === 'stream_reset') event.sender.send('orba:reset');
    const activity = toolActivity(frame);
    if (activity) event.sender.send('orba:activity', activity);
    if (frame.type === 'tool_call_result') {
      const artifact = media.register(frame.toolResult, backend.origin);
      if (artifact) event.sender.send('orba:artifact', artifact);
    }
    if (frame.type === 'text_delta' && typeof frame.textDelta === 'string' && !event.sender.isDestroyed()) event.sender.send('orba:text', frame.textDelta);
  });
  });
  handle('workspace', async (_, area) => {
    await requireAccess();
    const marketplace = '/app/integrations/marketplace';
    const page = { chat: '/app', projects: '/app/projects', integrations: '/app/integrations/mcp', marketplace }[area];
    if (typeof page !== 'string') throw new Error('Unknown workspace view.');
    const win = new BrowserWindow({ width: 1200, height: 800, webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    workspaces.add(win);
    win.once('closed', () => workspaces.delete(win));
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      const target = new URL(url);
      if (target.origin === backend.origin) return;
      event.preventDefault();
      const source = new URL(win.webContents.getURL());
      if (source.origin === backend.origin && source.pathname === marketplace &&
          target.origin === 'https://connect.composio.dev' && !target.username && !target.password) {
        shell.openExternal(target.href).catch(() => {});
      }
    });
    return win.loadURL(new URL(page, backend).href);
  });
}
module.exports = { installBackend };

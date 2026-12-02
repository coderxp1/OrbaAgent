const { BrowserWindow, ipcMain, net, session } = require('electron');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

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
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error('Orba returned HTTP ' + res.statusCode));
        if (res.statusCode === 204) return resolve(true);
        if (streaming) return done ? resolve(true) : reject(new Error('Chat stream interrupted.'));
        try { resolve(JSON.parse(pending + decoder.decode())); } catch (error) { reject(error); }
      });
    });
    req.end(body ? JSON.stringify(body) : undefined);
  });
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
  handle('save', (_, id) => saveMedia(id));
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
  handle('chat', (event, messages, conversationId) => request('/api/chat', {
    modelId: 'auto', stream: true, trace: { conversationId }, messages,
  }, frame => {
    if (frame.type === 'error') throw new Error(frame.error?.message || 'Agent execution failed.');
    if (event.sender.isDestroyed()) return;
    if (frame.type === 'stream_reset') event.sender.send('orba:reset');
    if (frame.type === 'tool_call_result') {
      const artifact = media.register(frame.toolResult, backend.origin);
      if (artifact) event.sender.send('orba:artifact', artifact);
    }
    if (frame.type === 'text_delta' && typeof frame.textDelta === 'string' && !event.sender.isDestroyed()) event.sender.send('orba:text', frame.textDelta);
  }));
  handle('workspace', (_, area) => {
    const page = { chat: '/app', projects: '/app/projects', integrations: '/app/integrations/mcp' }[area];
    if (typeof page !== 'string') throw new Error('Unknown workspace view.');
    const win = new BrowserWindow({ width: 1200, height: 800, webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    workspaces.add(win);
    win.once('closed', () => workspaces.delete(win));
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => { if (new URL(url).origin !== backend.origin) event.preventDefault(); });
    return win.loadURL(new URL(page, backend).href);
  });
}
module.exports = { installBackend };

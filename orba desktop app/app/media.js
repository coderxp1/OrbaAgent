const { protocol, session, dialog } = require('electron');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createWriteStream } = require('node:fs');
const { rename, rm } = require('node:fs/promises');

protocol.registerSchemesAsPrivileged([{ scheme: 'orba-media', privileges: { standard: true, secure: true, stream: true } }]);
const artifacts = new Map();
const formats = new Map([['image/png','png'], ['image/jpeg','jpg'], ['image/webp','webp'], ['image/gif','gif'], ['image/avif','avif'], ['video/mp4','mp4'], ['video/webm','webm'], ['video/quicktime','mov']]);

function register(result, origin) {
  if (!result?.success || !['media_image_generate','media_video_generate'].includes(result.name)) return;
  let data;
  try { data = typeof result.output === 'string' ? JSON.parse(result.output) : result.output; } catch { return; }
  if (typeof data?.artifactUrl !== 'string') return;
  const url = new URL(data.artifactUrl, origin);
  if (url.origin !== origin || !url.pathname.startsWith('/api/artifacts/') || url.username || url.password) return;
  const id = randomUUID();
  artifacts.set(id, url.href);
  return { id, video: result.name === 'media_video_generate' };
}

// Delivered chat media (cycle 105 surface): the bytes live behind the
// owner-scoped /api/chat/asset route; registering the constructed URL
// here keeps credentials in the main process — the renderer only ever
// sees the opaque orba-media id.
function registerChatAsset(conversationId, name, kind, origin) {
  if (!/^session_[0-9]{13}$/.test(conversationId)) return;
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name) || name.includes('..')) return;
  const url = new URL('/api/chat/asset', origin);
  url.searchParams.set('c', conversationId);
  url.searchParams.set('n', name);
  const id = randomUUID();
  artifacts.set(id, url.href);
  return { id, video: kind === 'video' };
}

function install(partition) {
  async function retrieve(id, range) {
    const url = artifacts.get(id);
    if (!url) throw new Error('Artifact unavailable.');
    const response = await session.fromPartition(partition).fetch(url, {
      credentials: 'include', redirect: 'error', headers: range ? { Range: range } : {},
    });
    const mime = response.headers.get('content-type')?.split(';')[0];
    if (!response.ok || !formats.has(mime)) {
      await response.body?.cancel();
      throw new Error('Artifact unavailable or unsupported.');
    }
    return { response, mime };
  }
  session.defaultSession.protocol.handle('orba-media', async req => {
    try {
      const { response, mime } = await retrieve(new URL(req.url).hostname, req.headers.get('range'));
      const headers = new Headers({ 'Content-Type': mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      for (const name of ['Content-Length','Accept-Ranges','Content-Range']) {
        if (response.headers.has(name)) headers.set(name, response.headers.get(name));
      }
      return new Response(response.body, { status: response.status, headers });
    } catch { return new Response(null, {status:404}); }
  });
  return async id => {
    const { response, mime } = await retrieve(id);
    const { canceled, filePath } = await dialog.showSaveDialog({ defaultPath: 'orba-' + id + '.' + formats.get(mime) });
    if (canceled || !filePath) { await response.body.cancel(); return; }
    const partial = filePath + '.' + randomUUID() + '.partial';
    try {
      await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, {flags:'wx', mode:0o600}));
      await rename(partial, filePath);
    } finally { await rm(partial, {force:true}); }
  };
}
module.exports = { register, registerChatAsset, install, clear: () => artifacts.clear() };

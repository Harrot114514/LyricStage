/*
 * skin-engine 临时预览 / 验证 harness（不属于产品运行时代码）
 *
 * 作用：按 Lead 的 /overlay 组装约定（base + fonts.css + 皮肤样式 + ls-custom-css + boot +
 * #ls-stage + stage.html + overlay-runtime.js + skin.js）渲染真实皮肤文件，并提供
 * /api/bootstrap、/api/state、PATCH /api/skin/params、/ws 的最小模拟，供 Playwright 截图与
 * 运行时断言使用。真实服务就绪后仍以真实 server 验证为准。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { WebSocketServer } from 'ws';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const { getDemo } = require('../../src/demos.js');
const { parseLrc } = require('../../src/lrc.js');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf'
};

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function safeJsonForScript(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
function defaultsOf(manifest) {
  const out = {};
  for (const p of manifest.params || []) out[p.key] = p.default;
  return out;
}

/* ------------------------------------------------------------------ *
 * 演示状态 fixture（字段严格按 CONTRACT §3）
 * ------------------------------------------------------------------ */
function demoData(id) {
  const demo = getDemo(id);
  const parsed = parseLrc(demo.lrc, { translationText: demo.translation });
  return { demo, lines: parsed.lines };
}

function baseSources(overrides = {}) {
  return {
    smtc: { available: false, status: 'unavailable', message: 'harness', sessions: [] },
    stage: { playing: false, demoId: null, provider: null, id: null, title: null },
    external: { active: false, lastIngestAt: null, title: null },
    plugins: [],
    ...overrides
  };
}

function makeTrack(demo) {
  return {
    key: `demo:${demo.id}`,
    title: demo.title,
    artist: demo.artist,
    album: demo.album,
    albumArt: demo.coverUrl,
    durationMs: demo.durationMs,
    appId: 'stage:demo',
    appName: '内置演示播放器',
    providerHint: null
  };
}

function makeLyrics(demo, lines, extra = {}) {
  return {
    status: 'ready',
    provider: 'demo',
    providerName: '内置演示',
    id: demo.id,
    title: demo.title,
    artist: demo.artist,
    album: demo.album,
    albumArt: demo.coverUrl,
    durationMs: demo.durationMs,
    lines,
    synced: true,
    instrumental: false,
    offsetMs: 0,
    locked: false,
    matched: true,
    error: null,
    attempts: [{ provider: 'demo', providerName: '内置演示', ok: true, reason: null }],
    fetchedAt: Date.now(),
    ...extra
  };
}

/**
 * buildState(kind, { now, positionMs }) → 完整 state
 * kind: playing | paused | evening | stopped | no-track | loading | missing | error |
 *       instrumental | unsynced | prelude | long | romaji | art-error
 */
export function buildState(kind = 'playing', opts = {}) {
  const now = opts.now ?? Date.now();
  const starlight = demoData('starlight');
  const evening = demoData('evening-letter');
  const demo = kind === 'evening' ? evening.demo : starlight.demo;
  const lines = kind === 'evening' ? evening.lines : starlight.lines;
  const track = makeTrack(demo);
  const base = {
    revision: 1,
    sourceMode: 'stage',
    nowPlaying: {
      status: 'playing',
      positionMs: opts.positionMs ?? 48200,
      durationMs: demo.durationMs,
      updatedAt: now,
      positionSource: 'stage',
      track
    },
    lyrics: makeLyrics(demo, lines),
    sources: baseSources({ stage: { playing: true, demoId: demo.id, provider: 'demo', id: demo.id, title: demo.title } })
  };

  if (kind === 'paused') {
    base.nowPlaying.status = 'paused';
    base.nowPlaying.positionMs = opts.positionMs ?? 19500;
    base.sources.stage.playing = false;
    return base;
  }
  if (kind === 'stopped') {
    base.nowPlaying.status = 'stopped';
    base.nowPlaying.positionMs = 19500;
    base.sources.stage.playing = false;
    return base;
  }
  if (kind === 'no-track') {
    base.sourceMode = 'auto';
    base.nowPlaying = { status: 'stopped', positionMs: 0, durationMs: 0, updatedAt: now, positionSource: 'none', track: null };
    base.lyrics = {
      status: 'idle', provider: null, providerName: null, id: null, title: null, artist: null, album: null,
      albumArt: null, durationMs: null, lines: [], synced: false, instrumental: false, offsetMs: 0,
      locked: false, matched: false, error: null, attempts: [], fetchedAt: null
    };
    base.sources = baseSources();
    return base;
  }
  if (kind === 'loading') {
    base.lyrics = {
      status: 'loading', provider: null, providerName: null, id: null, title: null, artist: null, album: null,
      albumArt: null, durationMs: null, lines: [], synced: false, instrumental: false, offsetMs: 0,
      locked: false, matched: false, error: null, attempts: [], fetchedAt: null
    };
    return base;
  }
  if (kind === 'missing') {
    base.lyrics = { ...base.lyrics, status: 'missing', provider: null, providerName: null, lines: [], synced: false, matched: false, attempts: [] };
    return base;
  }
  if (kind === 'error') {
    base.lyrics = { ...base.lyrics, status: 'error', provider: null, providerName: null, lines: [], synced: false, matched: false, error: '所有歌词源均不可用（harness）', attempts: [] };
    return base;
  }
  if (kind === 'instrumental') {
    base.lyrics = { ...base.lyrics, status: 'ready', lines: [], synced: false, instrumental: true, providerName: '内置演示' };
    return base;
  }
  if (kind === 'unsynced') {
    const plain = [
      '把夜色折成一封信', '寄给还没入睡的星', '风从很远的地方来', '轻轻念出你的名字', '我们沿着月光走', '星河入梦 晚风作序'
    ];
    const translations = [
      'I fold the night into a letter', 'and send it to the stars still awake', 'The wind arrives from somewhere far',
      'and softly spells out your name', 'We walk along the moonlight', 'Starlight in dreams, the evening wind writes the preface'
    ];
    base.lyrics = {
      ...base.lyrics, status: 'ready', synced: false,
      lines: plain.map((text, i) => ({ timeMs: 0, text, translation: translations[i], romaji: '' }))
    };
    return base;
  }
  if (kind === 'prelude') {
    base.lyrics = { ...base.lyrics, lines: lines.map((l) => ({ ...l, timeMs: l.timeMs + 5000 })) };
    base.nowPlaying.positionMs = 2000;
    return base;
  }
  if (kind === 'long') {
    base.lyrics = {
      ...base.lyrics,
      lines: [
        { timeMs: 0, text: '星河入梦', translation: 'Starlight Lullaby', romaji: '' },
        {
          timeMs: 5000,
          text: '如果每一颗迷路的星星都能听见我在夜里轻轻念出你的名字',
          translation: 'If every lost star could hear me softly spelling out your name in the quiet of the night',
          romaji: ''
        },
        { timeMs: 13000, text: '风从很远的地方来', translation: 'The wind arrives from somewhere far', romaji: '' },
        { timeMs: 18000, text: '轻轻念出你的名字', translation: 'and softly spells out your name', romaji: '' },
        { timeMs: 23000, text: '我们沿着月光走', translation: 'We walk along the moonlight', romaji: '' }
      ]
    };
    base.nowPlaying.positionMs = 6200;
    base.nowPlaying.durationMs = 30000;
    base.lyrics.durationMs = 30000;
    return base;
  }
  if (kind === 'romaji') {
    base.lyrics = {
      ...base.lyrics,
      lines: [
        { timeMs: 0, text: '夜を紡ぐ', translation: 'Weaving the night', romaji: 'Yoru wo tsumugu' },
        { timeMs: 5000, text: '星に手紙を', translation: 'A letter to the stars', romaji: 'Hoshi ni tegami wo' },
        { timeMs: 10000, text: '風は遠くから', translation: 'The wind from far away', romaji: 'Kaze wa tooku kara' }
      ]
    };
    base.nowPlaying.positionMs = 6100;
    base.nowPlaying.durationMs = 16000;
    base.lyrics.durationMs = 16000;
    return base;
  }
  if (kind === 'art-error') {
    base.nowPlaying.track.albumArt = '/demo/does-not-exist.svg';
    base.lyrics.albumArt = '/demo/does-not-exist.svg';
    return base;
  }
  if (kind === 'paused-shell') {
    base.nowPlaying.status = 'paused';
    return base;
  }
  return base;
}

/* ------------------------------------------------------------------ *
 * harness
 * ------------------------------------------------------------------ */
export async function startHarness() {
  const builtinDir = path.join(ROOT, 'skins');
  const overrides = new Map(); // id -> { params:{}, customCss:'' }
  let activeSkin = 'aurora';
  let state = buildState('playing');
  let revision = 1;
  let deadApis = false;
  let rejectWs = false;

  function listSkinIds() {
    try {
      return fs.readdirSync(builtinDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && fs.existsSync(path.join(builtinDir, d.name, 'skin.json')))
        .map((d) => d.name);
    } catch { return []; }
  }
  function manifestOf(id) {
    try { return readJson(path.join(builtinDir, id, 'skin.json')); } catch { return null; }
  }
  function settingsOf(id) {
    const manifest = manifestOf(id);
    if (!manifest) return { params: {}, customCss: '' };
    const ov = overrides.get(id) || { params: {}, customCss: '' };
    return { params: { ...defaultsOf(manifest), ...ov.params }, customCss: ov.customCss || '' };
  }
  function infoOf(id) {
    const manifest = manifestOf(id);
    if (!manifest) return null;
    return {
      id: manifest.id,
      name: manifest.name,
      subtitle: manifest.subtitle || '',
      version: manifest.version || '1.0.0',
      author: manifest.author || '',
      description: manifest.description || '',
      source: 'builtin',
      previewUrl: fs.existsSync(path.join(builtinDir, id, manifest.preview || 'preview.png'))
        ? `/skin-assets/${id}/${manifest.preview || 'preview.png'}` : null,
      capabilities: manifest.capabilities || [],
      params: manifest.params || [],
      defaults: defaultsOf(manifest),
      settings: settingsOf(id),
      active: id === activeSkin
    };
  }
  function bootstrap() {
    const skins = listSkinIds().map(infoOf).filter(Boolean);
    return {
      app: { name: 'LyricStage', displayName: '歌词舞台', version: '1.0.0-harness', platform: 'win32', startedAt: Date.now(), overlayPath: '/overlay', overlayUrl: '/overlay', adminUrl: '/admin/', port: 0 },
      config: {
        activeSkin, sourceMode: state.sourceMode || 'auto', preferredProvider: 'auto', lyricOffsetMs: 0,
        obs: { host: '127.0.0.1', port: 4455, scene: '', sourceName: 'LyricStage 歌词', passwordSet: false },
        defaults: { overlayWidth: 1920, overlayHeight: 1080 }
      },
      state,
      skins,
      providers: [],
      demos: [],
      plugins: [],
      examples: {},
      docs: { skinFormat: '/docs/SKIN_FORMAT.md', pluginApi: '/docs/PLUGIN_API.md' }
    };
  }

  function renderOverlay(query) {
    const id = activeSkin;
    const manifest = manifestOf(id);
    if (!manifest) throw new Error('skin manifest missing: ' + id);
    const settings = settingsOf(id);
    const baseHref = `/skin-assets/${encodeURIComponent(id)}/`;
    const styleLinks = (manifest.styles || ['style.css'])
      .map((rel) => `  <link rel="stylesheet" href="/skin-assets/${encodeURIComponent(id)}/${rel.split('/').map(encodeURIComponent).join('/')}">`)
      .join('\n');
    const stageHtml = fs.readFileSync(path.join(builtinDir, id, manifest.stage || 'stage.html'), 'utf8');
    const boot = {
      skinId: manifest.id,
      skinName: manifest.name,
      params: settings.params,
      customCss: settings.customCss,
      paramsSchema: manifest.params,
      manifest: { id: manifest.id, name: manifest.name, subtitle: manifest.subtitle || '', version: manifest.version || '1.0.0', capabilities: manifest.capabilities || [] },
      state,
      serverTime: Date.now(),
      wsPath: '/ws?role=overlay'
    };
    const noBoot = query.get('boot') === '0';
    const extraScript = manifest.script
      ? `\n  <script src="/skin-assets/${encodeURIComponent(id)}/${manifest.script}"></script>` : '';
    const customCss = String(settings.customCss || '').replace(/<\/style/gi, '<\\/style');
    return `<!doctype html>
<html lang="zh-CN" data-skin="${escapeHtml(manifest.id)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(manifest.name)} · LyricStage Overlay (harness)</title>
  <base href="${baseHref}">
  <link rel="stylesheet" href="/assets/fonts.css">
${styleLinks}
  <style id="ls-custom-css">${customCss}</style>
  <style>html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden;}body{-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;}</style>
${noBoot ? '' : `  <script>window.__LYRICSTAGE_BOOT__ = ${safeJsonForScript(boot)};</script>`}
</head>
<body>
<div id="ls-stage">
${stageHtml}
</div>
  <script src="/overlay-runtime.js"></script>${extraScript}
</body>
</html>`;
  }

  /* ---- WebSocket ---- */
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set();
  function broadcast(payload) {
    const data = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws.readyState === 1) { try { ws.send(data); } catch { /* ignore */ } }
    }
  }
  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => {});
    const now = Date.now();
    try {
      ws.send(JSON.stringify({ type: 'hello', role: 'overlay', version: '1.0.0-harness', serverTime: now }));
      ws.send(JSON.stringify({ type: 'state', state, serverTime: Date.now() }));
      ws.send(JSON.stringify({ type: 'skin', skinId: activeSkin, settings: settingsOf(activeSkin), serverTime: Date.now() }));
    } catch { /* ignore */ }
  });

  function sendJson(res, status, obj) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': body.length });
    res.end(body);
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size > 2 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }
  function serveFile(res, file) {
    let data;
    try { data = fs.readFileSync(file); } catch { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store', 'content-length': data.length });
    res.end(data);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;
      if (p === '/overlay') {
        const html = renderOverlay(url.searchParams);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html); return;
      }
      if (p === '/overlay-runtime.js') { serveFile(res, path.join(ROOT, 'public', 'overlay-runtime.js')); return; }
      if (p === '/assets/fonts.css') { serveFile(res, path.join(ROOT, 'public', 'assets', 'fonts.css')); return; }
      if (p === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      if (p === '/api/health') { sendJson(res, 200, { ok: true, version: '1.0.0-harness', uptime: Math.round(process.uptime()), platform: process.platform }); return; }
      if (p === '/api/bootstrap') {
        if (deadApis || url.searchParams.get('dead') === '1') { sendJson(res, 404, { error: 'harness dead' }); return; }
        sendJson(res, 200, bootstrap()); return;
      }
      if (p === '/api/state' && req.method === 'GET') {
        if (deadApis || url.searchParams.get('dead') === '1') { sendJson(res, 404, { error: 'harness dead' }); return; }
        sendJson(res, 200, { ok: true, state, serverTime: Date.now() }); return;
      }
      if (p === '/api/skin/params' && (req.method === 'PATCH' || req.method === 'POST')) {
        const body = JSON.parse((await readBody(req)) || '{}');
        const id = body.id || activeSkin;
        const cur = overrides.get(id) || { params: {}, customCss: '' };
        const next = { params: { ...cur.params }, customCss: cur.customCss };
        if (body.params && typeof body.params === 'object') {
          const manifest = manifestOf(id);
          for (const def of (manifest?.params || [])) {
            if (Object.prototype.hasOwnProperty.call(body.params, def.key)) next.params[def.key] = body.params[def.key];
          }
        }
        if (typeof body.customCss === 'string') next.customCss = body.customCss;
        overrides.set(id, next);
        const settings = settingsOf(id);
        broadcast({ type: 'skin', skinId: id, settings, serverTime: Date.now() });
        sendJson(res, 200, { ok: true, skinId: id, settings }); return;
      }
      if (p === '/api/skin' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (!manifestOf(body.id)) { sendJson(res, 404, { error: '皮肤不存在' }); return; }
        activeSkin = body.id;
        broadcast({ type: 'skin', skinId: activeSkin, settings: settingsOf(activeSkin), serverTime: Date.now() });
        sendJson(res, 200, { ok: true, activeSkin }); return;
      }
      if (p === '/api/state' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        setState(body.state || body);
        sendJson(res, 200, { ok: true, state }); return;
      }
      if (p.startsWith('/skin-assets/')) {
        const rest = p.slice('/skin-assets/'.length);
        const idx = rest.indexOf('/');
        if (idx === -1) { res.writeHead(404); res.end(); return; }
        const id = decodeURIComponent(rest.slice(0, idx));
        const rel = decodeURIComponent(rest.slice(idx + 1));
        const base = path.resolve(builtinDir, id);
        const target = path.resolve(base, rel);
        if (!target.startsWith(base + path.sep)) { res.writeHead(403); res.end(); return; }
        serveFile(res, target); return;
      }
      if (p.startsWith('/demo/')) {
        const rel = decodeURIComponent(p.slice('/demo/'.length));
        const base = path.resolve(ROOT, 'public', 'demo');
        const target = path.resolve(base, rel);
        if (!target.startsWith(base + path.sep)) { res.writeHead(403); res.end(); return; }
        serveFile(res, target); return;
      }
      if (p.startsWith('/fonts/')) {
        const rel = decodeURIComponent(p.slice('/fonts/'.length));
        const base = path.resolve(ROOT, 'public', 'fonts');
        const target = path.resolve(base, rel);
        if (!target.startsWith(base + path.sep)) { res.writeHead(403); res.end(); return; }
        serveFile(res, target); return;
      }
      if (p === '/' || p === '/index.html') { res.writeHead(302, { location: '/overlay' }); res.end(); return; }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found: ' + p);
    } catch (err) {
      try { sendJson(res, 500, { error: String(err?.message || err) }); } catch { /* ignore */ }
    }
  });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { socket.destroy(); return; }
    if (rejectWs || url.pathname !== '/ws') { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    server, wss, port, baseUrl,
    url(p = '/overlay') { return baseUrl + p; },
    getState() { return state; },
    setState(next, { broadcast: doBroadcast = true } = {}) {
      state = next;
      revision++;
      state.revision = revision;
      if (doBroadcast) broadcast({ type: 'state', state, serverTime: Date.now() });
    },
    setSkin(id) {
      if (!manifestOf(id)) throw new Error('unknown skin ' + id);
      activeSkin = id;
      broadcast({ type: 'skin', skinId: activeSkin, settings: settingsOf(activeSkin), serverTime: Date.now() });
    },
    getSkin() { return activeSkin; },
    setParams(id, params, customCss) {
      const cur = overrides.get(id) || { params: {}, customCss: '' };
      const next = { params: { ...cur.params, ...(params || {}) }, customCss: customCss === undefined ? cur.customCss : customCss };
      overrides.set(id, next);
      const settings = settingsOf(id);
      if (id === activeSkin) broadcast({ type: 'skin', skinId: id, settings, serverTime: Date.now() });
      return settings;
    },
    resetParams(id) { overrides.delete(id); },
    getSettings(id = activeSkin) { return settingsOf(id); },
    broadcast,
    setDeadApis(v) { deadApis = !!v; },
    setRejectWs(v) { rejectWs = !!v; },
    dropClients() {
      for (const ws of clients) { try { ws.terminate(); } catch { /* ignore */ } }
      clients.clear();
    },
    clientCount() { return clients.size; },
    async close() {
      for (const ws of clients) { try { ws.close(); } catch { /* ignore */ } }
      await new Promise((resolve) => { try { wss.close(() => resolve()); } catch { resolve(); } });
      await new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } });
    }
  };
}

/* 直接运行（node test/fixtures/skin-harness.mjs）时作为独立预览服务器 */
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const h = await startHarness();
  console.log(`[skin-harness] ${h.url('/overlay')}  (Ctrl+C 结束)`);
  console.log(`[skin-harness] state kinds: playing | paused | evening | no-track | loading | missing | error | instrumental | unsynced | prelude | long | romaji | art-error`);
  console.log('[skin-harness] 切换状态示例: POST /api/state  {"state": ...} 或使用 scripts/preview-skin-*.mjs');
}

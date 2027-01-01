'use strict';

const express = require('express');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');
const pkg = require('../package.json');
const { paths, ensureDirs } = require('./paths');
const { Logger } = require('./logger');
const { ConfigStore } = require('./config');
const { SkinManager, SkinError } = require('./skins');
const { PluginManager } = require('./plugins');
const obs = require('./obs');
const { Controller, ControllerError } = require('./controller');
const { DEMOS, demoSummary } = require('./demos');

const APP_NAME = 'LyricStage';
const APP_DISPLAY_NAME = '歌词舞台';

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function encodeAssetPath(rel) {
  return String(rel)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function normalizePort(value, fallback = 4318) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return fallback;
  return n;
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {}
}

async function startServer(options = {}) {
  ensureDirs();
  try { fs.mkdirSync(path.join(paths.DATA_DIR, 'plugins'), { recursive: true }); } catch {}

  const noSmtc = options.noSmtc ?? process.env.LYRICSTAGE_NO_SMTC === '1';
  const host = options.host || process.env.LYRICSTAGE_HOST || process.env.HOST || '127.0.0.1';
  const port = normalizePort(options.port ?? process.env.LYRICSTAGE_PORT ?? process.env.PORT ?? 4318);

  const logger = new Logger({
    file: path.join(paths.LOG_DIR, 'lyricstage.log'),
    console: options.console !== false,
    level: process.env.LYRICSTAGE_LOG_LEVEL || 'info',
  });
  logger.info('app', `${APP_NAME} · ${APP_DISPLAY_NAME} v${pkg.version} 启动中…`);

  const configStore = new ConfigStore(paths.CONFIG_FILE, { logger });
  configStore.load();

  const skins = new SkinManager({
    builtinDir: paths.BUILTIN_SKINS_DIR,
    userDir: paths.USER_SKINS_DIR,
    config: configStore,
    logger,
  });

  const pluginManager = new PluginManager({
    dirs: [paths.PLUGINS_DIR, path.join(paths.DATA_DIR, 'plugins')],
    dataDir: paths.DATA_DIR,
    logger,
    appVersion: pkg.version,
  });

  let lyricsService;
  try {
    const { LyricsService } = require('./lyrics-service');
    lyricsService = new LyricsService({ cacheDir: paths.LYRIC_CACHE_DIR, logger });
  } catch (err) {
    logger.error('lyrics', `歌词引擎加载失败：${err.message}`);
    throw err;
  }

  let smtcSource = null;
  if (!noSmtc) {
    try {
      const { createSmtcSource } = require('./sources/smtc');
      smtcSource = createSmtcSource({ rootDir: paths.ROOT, logger });
    } catch (err) {
      logger.warn('smtc', `播放器捕获模块不可用，已降级（仍可使用点歌台/外部推流）：${err.message}`);
    }
  }

  const controller = new Controller({ configStore, lyricsService, smtcSource, pluginManager, logger });

  // overlays / 皮肤相关在程序内计算，不依赖请求 Host。
  let listenPort = port;
  const overlayUrl = () => `http://127.0.0.1:${listenPort}/overlay`;
  const adminUrl = () => `http://127.0.0.1:${listenPort}/admin/`;
  const liteUrl = () => `http://127.0.0.1:${listenPort}/lite/`;
  const FONT_EXTS = new Set(['.ttf', '.otf', '.woff', '.woff2']);
  /* 中文 TTF/OTF 常见 15–30 MB（如小赖字体 21 MB），上限放宽到 50 MB。 */
  const MAX_FONT_BYTES = 50 * 1024 * 1024;

  function customFontsPublic() {
    const list = Array.isArray(configStore.config.customFonts) ? configStore.config.customFonts : [];
    return list.map((f) => ({
      id: f.id,
      name: f.name,
      family: f.family,
      fileName: f.fileName,
      ext: f.ext,
      size: f.size,
      addedAt: f.addedAt,
      url: `/user-fonts/${f.fileName}`,
      value: `'${f.family}', 'Microsoft YaHei', sans-serif`,
    }));
  }

  function customFontFaceCss() {
    return customFontsPublic()
      .map((f) => `@font-face{font-family:'${f.family}';src:url('/user-fonts/${f.fileName}');font-display:swap;}`)
      .join('\n');
  }

  function obsPublicConfig() {
    return configStore.getObsPublic(overlayUrl());
  }

  function publicConfig() {
    return {
      activeSkin: skins.getActiveId(),
      sourceMode: controller.getState().sourceMode,
      preferredProvider: configStore.config.preferredProvider,
      lyricOffsetMs: configStore.config.lyricOffsetMs || 0,
      obs: obsPublicConfig(),
      defaults: { overlayWidth: 1920, overlayHeight: 1080 },
    };
  }

  function providerList() {
    try {
      const list = lyricsService.listProviders?.() || [];
      return list.map((p) => ({ id: p.id, name: p.name, available: p.available !== false }));
    } catch {
      return [];
    }
  }

  function bootstrap(req) {
    return {
      app: {
        name: APP_NAME,
        displayName: APP_DISPLAY_NAME,
        version: pkg.version,
        platform: process.platform,
        startedAt: controller.startedAt,
        overlayPath: '/overlay',
        overlayUrl: overlayUrl(),
        adminUrl: adminUrl(),
        liteUrl: liteUrl(),
        port: listenPort,
      },
      config: publicConfig(),
      state: controller.getState(),
      overlay: { viewport: observedViewport },
      skins: skins.list(),
      providers: providerList(),
      demos: DEMOS.map(demoSummary),
      plugins: pluginManager.getPlugins(),
      fonts: customFontsPublic(),
      examples: {
        skinUrl: '/examples/lyricstage-radio.lskin',
        pluginUrl: '/examples/plugins/README.md',
      },
      docs: {
        skinFormat: '/docs/SKIN_FORMAT.md',
        pluginApi: '/docs/PLUGIN_API.md',
      },
    };
  }

  function renderOverlayHtml({ preview = false } = {}) {
    const id = skins.getActiveId();
    const entry = skins.get(id);
    if (!entry) throw new Error('没有可用的舞台皮肤');
    const { manifest } = entry;
    const settings = skins.getSettings(id);
    const state = controller.getState();
    const skinInfo = skins.info(id);
    const boot = {
      skinId: manifest.id,
      skinName: manifest.name,
      params: settings.params,
      customCss: settings.customCss,
      paramsSchema: skinInfo.params,
      manifest: {
        id: manifest.id,
        name: manifest.name,
        subtitle: manifest.subtitle,
        version: manifest.version,
        capabilities: manifest.capabilities,
      },
      state,
      serverTime: Date.now(),
      wsPath: '/ws?role=overlay',
    };
    const stagePath = skins.resolveAsset(id, manifest.stage);
    if (!stagePath) throw new Error(`皮肤入口文件不存在：${manifest.stage}`);
    const stageHtml = fs.readFileSync(stagePath, 'utf8');
    const baseHref = `/skin-assets/${encodeURIComponent(id)}/`;
    const styleLinks = manifest.styles
      .map((rel) => `<link rel="stylesheet" href="/skin-assets/${encodeURIComponent(id)}/${encodeAssetPath(rel)}">`)
      .join('\n  ');
    const customCss = String(settings.customCss || '').replace(/<\/style/gi, '<\\/style');
    const userFontCss = customFontFaceCss().replace(/<\/style/gi, '<\\/style');
    const extraScript = manifest.script
      ? `\n  <script src="/skin-assets/${encodeURIComponent(id)}/${encodeAssetPath(manifest.script)}"></script>`
      : '';

    // 控制台预览使用 ?preview=1：只停掉持续装饰动画，便于流畅调参；
    // OBS 正式叠加地址 /overlay 不受影响，动画照常播放。
    const previewPerfStyle = preview
      ? `\n  <style id="ls-preview-perf">:root[data-preview="1"] *, :root[data-preview="1"] *::before, :root[data-preview="1"] *::after { animation-duration: 0.001s !important; animation-delay: 0s !important; animation-iteration-count: 1 !important; transition-duration: 0.001s !important; scroll-behavior: auto !important; }</style>`
      : '';

    return `<!doctype html>
<html lang="zh-CN" data-skin="${escapeHtml(manifest.id)}" data-preview="${preview ? '1' : '0'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <link rel="icon" href="data:,">
  <title>${escapeHtml(manifest.name)} · ${APP_DISPLAY_NAME} Overlay</title>
  <base href="${baseHref}">
  <link rel="stylesheet" href="/assets/fonts.css">
  ${styleLinks}
  <style id="ls-user-fonts">${userFontCss}</style>
  <style id="ls-custom-css">${customCss}</style>
  <style>html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden;}body{-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;}</style>
  ${previewPerfStyle}
  <script>window.__LYRICSTAGE_BOOT__ = ${safeJsonForScript(boot)};</script>
</head>
<body>
<div id="ls-stage">
${stageHtml}
</div>
  <script src="/overlay-runtime.js"></script>${extraScript}
</body>
</html>`;
  }

  const app = express();
  app.disable('x-powered-by');

  // 基础安全头；皮肤允许内联脚本（本地受信），因此不设 CSP。
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    if (req.path.startsWith('/api/') || req.path === '/overlay' || req.path === '/overlay-runtime.js') {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });

  app.use(express.json({ limit: '100mb', type: ['application/json', 'application/*+json'] }));

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // ── 动态页面与静态资源 ────────────────────────────────────────────────
  app.get('/overlay', wrap((req, res) => {
    res.type('html').send(renderOverlayHtml({ preview: req.query.preview === '1' }));
  }));

  app.get('/overlay-runtime.js', (req, res, next) => {
    const file = path.join(paths.PUBLIC_DIR, 'overlay-runtime.js');
    if (!fs.existsSync(file)) return res.status(404).type('text/plain; charset=utf-8').send('// overlay-runtime.js 尚未安装');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(file);
  });

  app.get(/^\/skin-assets\/([^/]+)\/(.+)$/, (req, res, next) => {
    try {
      const id = decodeURIComponent(req.params[0]);
      const rel = decodeURIComponent(req.params[1]);
      const file = skins.resolveAsset(id, rel);
      if (!file) return res.status(404).type('text/plain; charset=utf-8').send('Skin asset not found');
      const ext = path.extname(file).toLowerCase();
      const types = {
        '.html': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.mjs': 'text/javascript; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.woff2': 'font/woff2',
        '.woff': 'font/woff',
        '.ttf': 'font/ttf',
        '.otf': 'font/otf',
        '.mp3': 'audio/mpeg',
        '.ogg': 'audio/ogg',
        '.wav': 'audio/wav',
        '.webm': 'video/webm',
        '.mp4': 'video/mp4',
      };
      res.setHeader('Content-Type', types[ext] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(file);
    } catch (err) {
      next(err);
    }
  });

  app.use('/assets', express.static(path.join(paths.PUBLIC_DIR, 'assets'), { fallthrough: true }));
  app.use('/fonts', express.static(path.join(paths.PUBLIC_DIR, 'fonts'), { fallthrough: true, maxAge: '7d' }));
  app.use('/user-fonts', express.static(paths.FONTS_DIR, { fallthrough: true, maxAge: '1h' }));
  app.use('/demo', express.static(path.join(paths.PUBLIC_DIR, 'demo'), { fallthrough: true, maxAge: '1h' }));
  app.use('/examples/plugins', express.static(path.join(paths.ROOT, 'examples', 'plugins'), { fallthrough: true }));
  app.use('/examples', express.static(path.join(paths.PUBLIC_DIR, 'examples'), { fallthrough: true }));
  app.use('/docs', express.static(paths.DOCS_DIR, { fallthrough: true }));

  // ── API ───────────────────────────────────────────────────────────────
  app.get('/api/health', (req, res) => {
    res.json({ ok: true, version: pkg.version, uptime: process.uptime(), platform: process.platform });
  });

  app.get('/api/bootstrap', (req, res) => {
    res.json(bootstrap(req));
  });

  app.get('/api/state', (req, res) => {
    res.json({ ok: true, state: controller.getState(), overlay: { viewport: observedViewport } });
  });

  app.put('/api/settings', wrap(async (req, res) => {
    const body = req.body || {};
    if (body.preferredProvider !== undefined) {
      const provider = String(body.preferredProvider);
      const providers = providerList().map((p) => p.id);
      if (provider !== 'auto' && !providers.includes(provider)) {
        throw new ControllerError(`未知的歌词来源：${provider}`, 400);
      }
      configStore.setPreferredProvider(provider);
      logger.info('settings', `歌词来源偏好已设为：${provider}`);
    }
    res.json({ ok: true, config: publicConfig() });
  }));

  app.post('/api/source/mode', wrap(async (req, res) => {
    const mode = req.body?.mode;
    const state = await controller.setMode(mode);
    res.json({ ok: true, state });
  }));

  app.post('/api/stage/play', wrap(async (req, res) => {
    const body = req.body || {};
    if (body.demo !== undefined && body.provider === undefined && body.id === undefined) {
      if (body.demo !== true && typeof body.demo !== 'string') throw new ControllerError('demo 必须是演示曲目 id', 400);
    }
    if ((body.provider === undefined) !== (body.id === undefined)) {
      throw new ControllerError('载入歌曲需要同时提供 provider 和 id', 400);
    }
    if (body.provider !== undefined && typeof body.provider !== 'string') throw new ControllerError('provider 必须是字符串', 400);
    const state = await controller.playStage({
      demo: body.demo,
      provider: body.provider,
      id: body.id !== undefined ? String(body.id) : undefined,
    });
    res.json({ ok: true, state });
  }));

  app.post('/api/stage/toggle', wrap(async (req, res) => {
    const state = await controller.toggleStage();
    res.json({ ok: true, state });
  }));

  app.post('/api/stage/seek', wrap(async (req, res) => {
    const positionMs = Number(req.body?.positionMs);
    if (!Number.isFinite(positionMs)) throw new ControllerError('positionMs 必须是数字', 400);
    const state = await controller.seekStage(positionMs);
    res.json({ ok: true, state });
  }));

  app.get('/api/lyrics/search', wrap(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) throw new ControllerError('请输入歌名或歌手', 400);
    const provider = req.query.provider ? String(req.query.provider) : null;
    if (provider && provider !== 'auto') {
      const ids = providerList().map((p) => p.id);
      if (!ids.includes(provider)) throw new ControllerError(`未知的歌词来源：${provider}`, 400);
    }
    const limit = Math.max(1, Math.min(20, Number(req.query.limit) || 8));
    const result = await controller.searchLyrics(q, provider, { limit });
    res.json({ ok: true, provider: result.provider, results: result.results });
  }));

  app.post('/api/lyrics/offset', wrap(async (req, res) => {
    const offsetMs = Number(req.body?.offsetMs);
    if (!Number.isFinite(offsetMs)) throw new ControllerError('offsetMs 必须是数字', 400);
    const state = controller.setOffset(offsetMs);
    res.json({ ok: true, state });
  }));

  app.post('/api/lyrics/refresh', wrap(async (req, res) => {
    const force = Boolean(req.body?.force);
    const state = await controller.refreshLyrics({ force });
    res.json({ ok: true, state });
  }));

  app.post('/api/lyrics/select', wrap(async (req, res) => {
    const { provider, id } = req.body || {};
    if (!provider || id === undefined || id === null || id === '') throw new ControllerError('请选择要锁定的歌词', 400);
    const state = await controller.selectLyric(String(provider), String(id));
    res.json({ ok: true, state });
  }));

  app.delete('/api/lyrics/override', wrap(async (req, res) => {
    const state = await controller.clearOverride();
    res.json({ ok: true, state });
  }));

  app.post('/api/lyrics/local', wrap(async (req, res) => {
    const body = req.body || {};
    if (typeof body.lrc !== 'string' || !body.lrc.trim()) throw new ControllerError('请提供 .lrc 歌词内容', 400);
    const state = await controller.applyLocalLrc({
      lrc: body.lrc,
      filename: typeof body.filename === 'string' ? body.filename : '',
      applyTo: typeof body.applyTo === 'string' ? body.applyTo : 'auto',
      title: typeof body.title === 'string' ? body.title : '',
      artist: typeof body.artist === 'string' ? body.artist : '',
      album: typeof body.album === 'string' ? body.album : '',
    });
    res.json({ ok: true, state });
  }));

  // ── 皮肤 ──────────────────────────────────────────────────────────────
  function broadcastSkin({ reload = false } = {}) {
    const skinId = skins.getActiveId();
    if (!skinId) return;
    broadcast({ type: 'skin', skinId, settings: skins.getSettings(skinId), serverTime: Date.now(), ...(reload ? { reload: true } : {}) });
  }

  app.post('/api/skin', wrap(async (req, res) => {
    const id = String(req.body?.id || '');
    const skin = skins.setActive(id);
    logger.info('skins', `激活皮肤：${skin.name} (${id})`);
    broadcastSkin();
    res.json({ ok: true, activeSkin: id, skin });
  }));

  app.patch('/api/skin/params', wrap(async (req, res) => {
    const body = req.body || {};
    const id = typeof body.id === 'string' && body.id ? body.id : skins.getActiveId();
    if (!skins.get(id)) throw new SkinError('皮肤不存在', 404);
    if (body.params !== undefined && (typeof body.params !== 'object' || body.params === null || Array.isArray(body.params))) {
      throw new ControllerError('params 必须是对象', 400);
    }
    if (body.customCss !== undefined && typeof body.customCss !== 'string') {
      throw new ControllerError('customCss 必须是字符串', 400);
    }
    const settings = skins.patchSettings(id, { params: body.params, customCss: body.customCss });
    if (id === skins.getActiveId()) broadcastSkin();
    res.json({ ok: true, skinId: id, settings });
  }));

  app.post('/api/skin/params/reset', wrap(async (req, res) => {
    const id = typeof req.body?.id === 'string' && req.body.id ? req.body.id : skins.getActiveId();
    const settings = skins.resetSettings(id);
    logger.info('skins', `已重置皮肤外观：${id}`);
    if (id === skins.getActiveId()) broadcastSkin();
    res.json({ ok: true, skinId: id, settings });
  }));

  app.post('/api/skins/import', wrap(async (req, res) => {
    let dataBase64 = req.body?.dataBase64;
    if (typeof dataBase64 !== 'string' || !dataBase64.trim()) throw new SkinError('缺少皮肤包数据');
    dataBase64 = dataBase64.replace(/^data:[^;]+;base64,/, '').trim();
    let buffer;
    try {
      buffer = Buffer.from(dataBase64, 'base64');
    } catch {
      throw new SkinError('皮肤包数据不是有效的 base64');
    }
    if (!buffer.length) throw new SkinError('皮肤包为空');
    const result = await skins.importZip(buffer, req.body?.filename || 'skin.lskin');
    broadcastSkin();
    res.json({ ok: true, skin: result.skin, activeSkin: result.activeSkin, replaced: result.replaced });
  }));

  app.get('/api/skins/:id/export', (req, res, next) => {
    try {
      const { buffer, filename } = skins.exportZip(req.params.id);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
      res.setHeader('Content-Length', buffer.length);
      res.end(buffer);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/skins/:id', wrap(async (req, res) => {
    const result = skins.deleteSkin(req.params.id);
    broadcastSkin();
    res.json({ ok: true, activeSkin: result.activeSkin });
  }));

  // ── 自定义字体（极简页「＋ 字体」上传） ──────────────────────────────
  app.get('/api/fonts', (req, res) => {
    res.json({ ok: true, fonts: customFontsPublic() });
  });

  app.post('/api/fonts', wrap(async (req, res) => {
    const body = req.body || {};
    const originalName = String(body.filename || 'font.ttf').replace(/[\\/]+/g, '/').split('/').pop() || 'font.ttf';
    const ext = path.extname(originalName).toLowerCase();
    if (!FONT_EXTS.has(ext)) {
      throw new ControllerError('字体格式不支持，请使用 TTF、OTF、WOFF 或 WOFF2 文件', 400);
    }
    let b64 = String(body.dataBase64 || '');
    b64 = b64.replace(/^data:[^;]+;base64,/, '').trim();
    if (!b64) throw new ControllerError('缺少字体文件内容', 400);
    let buffer;
    try {
      buffer = Buffer.from(b64, 'base64');
    } catch {
      throw new ControllerError('字体文件数据无效', 400);
    }
    if (buffer.length < 16) throw new ControllerError('字体文件无效或为空', 400);
    if (buffer.length > MAX_FONT_BYTES) throw new ControllerError('字体文件过大（上限 50 MB）', 400);
    const head = buffer.subarray(0, 4).toString('latin1');
    const magicOk = ext === '.woff2' ? head === 'wOF2'
      : ext === '.woff' ? head === 'wOFF'
        : ext === '.otf' ? head === 'OTTO'
          : head === '\x00\x01\x00\x00' || head === 'true' || head === 'ttcf';
    if (!magicOk) throw new ControllerError('文件内容不是有效的字体（请确认格式与扩展名一致）', 400);

    const fonts = Array.isArray(configStore.config.customFonts) ? configStore.config.customFonts : [];
    const id = crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 8);
    const existing = fonts.find((f) => f.id === id) || null;
    if (!existing && fonts.length >= 20) throw new ControllerError('自定义字体数量已达上限（20 个），请先删除不用的字体', 400);
    const family = `LSUser-${id}`;
    const fileName = `${id}${ext}`;
    const displayName = path.basename(originalName, ext).replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 32) || '自定义字体';
    fs.mkdirSync(paths.FONTS_DIR, { recursive: true });
    fs.writeFileSync(path.join(paths.FONTS_DIR, fileName), buffer);
    const entry = {
      id,
      family,
      name: displayName,
      fileName,
      ext,
      size: buffer.length,
      addedAt: existing?.addedAt || Date.now(),
    };
    configStore.config.customFonts = [...fonts.filter((f) => f.id !== id), entry];
    configStore.save();
    logger.info('fonts', `已添加自定义字体「${displayName}」（${fileName}，${(buffer.length / 1024).toFixed(0)} KB）`);
    broadcastSkin({ reload: true });
    const fontsNow = customFontsPublic();
    res.json({ ok: true, font: fontsNow.find((f) => f.id === id) || null, fonts: fontsNow });
  }));

  app.delete('/api/fonts/:id', wrap(async (req, res) => {
    const id = String(req.params.id || '');
    const fonts = Array.isArray(configStore.config.customFonts) ? configStore.config.customFonts : [];
    const target = fonts.find((f) => f.id === id);
    if (!target) throw new ControllerError('字体不存在或已被删除', 404);
    // 若某些皮肤的参数正在使用该字体，自动回退到该参数的默认字体，避免留下无效字体栈。
    const removedValue = `'${target.family}', 'Microsoft YaHei', sans-serif`;
    for (const saved of Object.values(configStore.config.skinSettings || {})) {
      if (!saved || !saved.params || typeof saved.params !== 'object' || Array.isArray(saved.params)) continue;
      for (const [key, value] of Object.entries(saved.params)) {
        if (String(value) === removedValue) delete saved.params[key];
      }
    }
    configStore.config.customFonts = fonts.filter((f) => f.id !== id);
    configStore.save();
    try { fs.rmSync(path.join(paths.FONTS_DIR, target.fileName), { force: true }); } catch {}
    logger.info('fonts', `已删除自定义字体「${target.name}」（${target.fileName}）`);
    broadcastSkin({ reload: true });
    res.json({ ok: true, removed: id, fonts: customFontsPublic() });
  }));

  // ── OBS ───────────────────────────────────────────────────────────────
  app.get('/api/obs/config', (req, res) => {
    res.json({ ok: true, config: obsPublicConfig() });
  });

  app.put('/api/obs/config', wrap(async (req, res) => {
    const body = req.body || {};
    configStore.setObs({
      ...(body.host !== undefined ? { host: body.host } : {}),
      ...(body.port !== undefined ? { port: body.port } : {}),
      ...(body.password !== undefined ? { password: body.password } : {}),
      ...(body.scene !== undefined ? { scene: body.scene } : {}),
      ...(body.sourceName !== undefined ? { sourceName: body.sourceName } : {}),
    });
    logger.info('obs', `OBS 连接配置已更新：${configStore.config.obs.host}:${configStore.config.obs.port}`);
    res.json({ ok: true, config: obsPublicConfig() });
  }));

  app.post('/api/obs/test', wrap(async (req, res) => {
    const result = await obs.testConnection({ obsConfig: configStore.config.obs });
    logger.info('obs', `OBS 连接成功：OBS ${result.obsVersion || '?'} / WebSocket ${result.obsWebSocketVersion || '?'}`);
    res.json(result);
  }));

  app.post('/api/obs/add-source', wrap(async (req, res) => {
    const body = req.body || {};
    const url = overlayUrl();
    const result = await obs.addBrowserSource({
      obsConfig: configStore.config.obs,
      url,
      scene: typeof body.scene === 'string' ? body.scene : '',
      sourceName: typeof body.sourceName === 'string' && body.sourceName.trim() ? body.sourceName : '',
      width: body.width !== undefined ? body.width : undefined,
      height: body.height !== undefined ? body.height : undefined,
    });
    try {
      configStore.setObs({ scene: result.scene, sourceName: result.sourceName });
    } catch {}
    logger.info('obs', `已向 OBS 场景「${result.scene}」添加浏览器源「${result.sourceName}」→ ${url}`);
    res.json(result);
  }));

  // ── 扩展 / 日志 / 外部推流 ────────────────────────────────────────────
  app.post('/api/plugins/reload', wrap(async (req, res) => {
    const plugins = await pluginManager.reload();
    res.json({ ok: true, plugins });
  }));

  app.get('/api/logs', (req, res) => {
    const limit = Math.max(1, Math.min(1000, Number(req.query.limit) || 200));
    const level = typeof req.query.level === 'string' ? req.query.level : null;
    res.json({ ok: true, logs: logger.snapshot({ limit, level }) });
  });

  app.post('/api/ingest', wrap(async (req, res) => {
    const state = await controller.ingest(req.body);
    res.json({ ok: true, state });
  }));

  // 允许跨域读取少量公开信息，方便外部脚本探测是否运行（写操作不开放 CORS 预检）。
  app.options('/api/health', (req, res) => res.sendStatus(204));

  app.use('/api', (req, res) => {
    res.status(404).json({ error: '接口不存在' });
  });

  // 控制台静态资源（放在 API 之后，避免未知 /api 路径落入 SPA 首页）
  app.use('/admin', express.static(paths.ADMIN_DIR, {
    index: 'index.html',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  }));
  app.get('/admin', (req, res) => res.redirect('/admin/'));
  app.use('/lite', express.static(path.join(paths.PUBLIC_DIR, 'lite'), {
    index: 'index.html',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  }));
  app.get('/lite', (req, res) => res.redirect('/lite/'));
  app.use('/about', express.static(path.join(paths.PUBLIC_DIR, 'about'), {
    index: 'index.html',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  }));
  app.get('/about', (req, res) => res.redirect('/about/'));
  // 默认打开极简页面；完整控制台仍在 /admin/
  app.get('/', (req, res) => res.redirect('/lite/'));

  // 404（页面）
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: '接口不存在' });
    res.status(404).type('text/plain; charset=utf-8').send('404 · 页面不存在。极简控制页：/lite/ · 高级控制台：/admin/');
  });

  // 统一错误处理
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    let status = Number(err?.status) || 500;
    let message = String(err?.message || '服务器内部错误');
    if (err?.type === 'entity.too.large') {
      status = 413;
      message = '请求内容过大（上限约 70 MB）';
    } else if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      status = 400;
      message = '请求体不是有效的 JSON';
    }
    if (status >= 500) {
      logger.error('api', `${req.method} ${req.path} 失败：${message}`, { stack: err?.stack ? String(err.stack).split('\n').slice(0, 4).join(' | ') : undefined });
    }
    if (res.headersSent) return;
    res.status(status).json({ error: message });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  /* OBS 浏览器源里的 /overlay 会通过 WS 上报自身视口宽高；极简页据此核对「舞台像素」。
   * 预览 iframe（?preview=1）上报 preview:true，不计入 OBS 实际像素。 */
  const overlayViewports = new Map();
  let observedViewport = null;

  function refreshObservedViewport() {
    let latest = null;
    for (const vp of overlayViewports.values()) {
      if (!latest || vp.updatedAt > latest.updatedAt) latest = vp;
    }
    const next = latest ? { width: latest.width, height: latest.height } : null;
    const changed = (next?.width || 0) !== (observedViewport?.width || 0)
      || (next?.height || 0) !== (observedViewport?.height || 0);
    if (!changed) return;
    observedViewport = next;
    broadcast({ type: 'overlay-viewport', viewport: observedViewport });
  }

  function broadcast(payload) {
    const data = JSON.stringify(payload);
    for (const ws of wss.clients) {
      if (ws.readyState === 1) {
        try { ws.send(data); } catch {}
      }
    }
  }

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, url));
  });

  wss.on('connection', (ws, req, url) => {
    const roleParam = url?.searchParams?.get('role');
    ws.role = ['overlay', 'admin', 'external'].includes(roleParam) ? roleParam : 'external';
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});
    ws.on('message', (raw) => {
      // 预留：支持简单 ping/pong；其余客户端消息忽略。
      try {
        const msg = JSON.parse(String(raw));
        if (msg?.type === 'ping') ws.send(JSON.stringify({ type: 'pong', serverTime: Date.now() }));
        else if (msg?.type === 'viewport' && ws.role === 'overlay' && msg.preview !== true) {
          const width = Math.round(Number(msg.width));
          const height = Math.round(Number(msg.height));
          if (Number.isFinite(width) && Number.isFinite(height)
            && width >= 160 && height >= 90 && width <= 16384 && height <= 16384) {
            overlayViewports.set(ws, { width, height, updatedAt: Date.now() });
            refreshObservedViewport();
          }
        } else if (msg?.type === 'preview-params' && ws.role === 'admin') {
          /* 极简页拖动时的临时预览广播（不写配置、不落盘）：只接受当前皮肤的
           * 位置/整体偏移数值参数，按 manifest 范围 clamp 后转发给所有叠加页。 */
          const active = skins.getActiveId();
          const entry = active ? skins.get(active) : null;
          if (active && entry && msg.skinId === active && msg.params && typeof msg.params === 'object') {
            const allowed = new Map(
              (entry.manifest.params || [])
                .filter((p) => p.type === 'range' && (String(p.key).startsWith('pos') || String(p.key).startsWith('offset')))
                .map((p) => [p.key, p]),
            );
            const preview = {};
            for (const [k, v] of Object.entries(msg.params)) {
              const def = allowed.get(k);
              if (!def) continue;
              const n = Number(v);
              if (!Number.isFinite(n)) continue;
              preview[k] = Math.min(Number(def.max), Math.max(Number(def.min), Math.round(n)));
            }
            if (Object.keys(preview).length) broadcast({ type: 'preview-params', skinId: active, params: preview });
          }
        }
      } catch {}
    });
    ws.on('close', () => {
      if (overlayViewports.delete(ws)) refreshObservedViewport();
    });
    const now = Date.now();
    try {
      ws.send(JSON.stringify({ type: 'hello', role: ws.role, version: pkg.version, serverTime: now }));
      ws.send(JSON.stringify({ type: 'state', state: controller.getState(), serverTime: Date.now() }));
      const active = skins.getActiveId();
      if (active) ws.send(JSON.stringify({ type: 'skin', skinId: active, settings: skins.getSettings(active), serverTime: Date.now() }));
      ws.send(JSON.stringify({ type: 'overlay-viewport', viewport: observedViewport }));
    } catch {}
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        try { ws.terminate(); } catch {}
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, 30000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  controller.on('state', (state) => {
    broadcast({ type: 'state', state, serverTime: Date.now(), overlay: { viewport: observedViewport } });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  listenPort = server.address().port;
  logger.info('app', `极简模式：${liteUrl()}  ·  高级控制台：${adminUrl()}  ·  OBS 浏览器源：${overlayUrl()}`);
  if (skins.errors.length) {
    for (const e of skins.errors) logger.warn('skins', e.message);
  }
  const providers = providerList().map((p) => `${p.name}${p.available ? '' : '（不可用）'}`);
  logger.info('app', `可用歌词来源：${providers.join('、') || '无'}`);
  logger.info('app', `已加载皮肤：${skins.list().map((s) => s.name).join('、') || '无'}`);

  await controller.start().catch((err) => logger.error('controller', `控制器启动异常：${err.message}`));

  const shouldOpen = options.open !== undefined ? options.open : (!process.env.LYRICSTAGE_NO_OPEN && !process.argv.includes('--no-open'));
  if (shouldOpen) openBrowser(liteUrl());

  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    clearInterval(heartbeat);
    for (const ws of wss.clients) {
      try { ws.close(1001, 'server shutting down'); } catch {}
    }
    await new Promise((resolve) => {
      server.close(() => resolve());
      // 兜底：避免长连接阻止退出
      setTimeout(resolve, 800).unref?.();
    });
    try { await controller.stop(); } catch {}
  }

  return {
    app,
    server,
    wss,
    controller,
    skins,
    pluginManager,
    logger,
    configStore,
    listenPort,
    overlayUrl,
    adminUrl,
    close,
  };
}

if (require.main === module) {
  let runtime = null;
  const shutdown = async (code = 0) => {
    try { await runtime?.close(); } catch {}
    process.exit(code);
  };
  process.on('SIGINT', () => { shutdown(0); });
  process.on('SIGTERM', () => { shutdown(0); });
  process.on('unhandledRejection', (err) => {
    try { (runtime?.logger || console).error('process', `未处理的异步错误：${err?.message || err}`); } catch {}
  });
  startServer().then((r) => {
    runtime = r;
  }).catch((err) => {
    console.error('LyricStage 启动失败：', err?.stack || err);
    process.exitCode = 1;
  });
}

module.exports = { startServer };

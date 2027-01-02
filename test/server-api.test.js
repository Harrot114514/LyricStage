'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { before, after } = require('node:test');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const AdmZip = require('adm-zip');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..');

let child;
let base;
let tmpDir;
let port;
let ws;
let wsMessages = [];
let serverLogs = '';
const waiters = [];

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitFor(fn, { timeout = 5000, interval = 30 } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`waitFor 超时（最后：${last instanceof Error ? last.message : JSON.stringify(last)}）`);
}

async function api(method, urlPath, body) {
  const res = await fetch(base + urlPath, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

function waitForWs(predicate, timeout = 4000) {
  const found = wsMessages.find(predicate);
  if (found) return Promise.resolve(found);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = waiters.findIndex((w) => w.resolve === resolve);
      if (idx >= 0) waiters.splice(idx, 1);
      reject(new Error('等待 WS 消息超时'));
    }, timeout);
    waiters.push({ predicate, resolve: (msg) => { clearTimeout(timer); resolve(msg); } });
  });
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-api-'));
  port = await getFreePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      LYRICSTAGE_NO_OPEN: '1',
      LYRICSTAGE_NO_SMTC: '1',
      LYRICSTAGE_DATA_DIR: tmpDir,
      LYRICSTAGE_LOG_LEVEL: 'info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.on('data', (d) => { serverLogs += d.toString(); });
  child.stderr.on('data', (d) => { serverLogs += d.toString(); });
  child.on('exit', (code) => { if (code && code !== 0) serverLogs += `\n[server exited ${code}]`; });
  try {
    await waitFor(async () => (await api('GET', '/api/health')).json?.ok === true, { timeout: 15000 });
  } catch (err) {
    throw new Error(`服务启动失败：${err.message}\n${serverLogs}`);
  }
  ws = new WebSocket(`ws://127.0.0.1:${port}/ws?role=external`);
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    wsMessages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].predicate(msg)) {
        const w = waiters.splice(i, 1)[0];
        w.resolve(msg);
      }
    }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  await waitForWs((m) => m.type === 'state', 3000);
});

after(async () => {
  try { ws?.close(); } catch {}
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 1500);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('健康检查、bootstrap、overlay 组装与静态资源安全', async () => {
  const health = await api('GET', '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
    assert.equal(health.json.version, '1.0.1');

  const boot = await api('GET', '/api/bootstrap');
  assert.equal(boot.status, 200);
  assert.deepEqual(boot.json.skins.map((s) => s.id), ['pure', 'aurora', 'cinema', 'neon', 'paper']);
  assert.ok(boot.json.skins.every((s) => s.params.length >= 12));
  assert.ok(boot.json.providers.some((p) => p.id === 'netease'));
  assert.ok(boot.json.providers.some((p) => p.id === 'lrclib'));
  assert.equal(boot.json.demos.length, 2);
  assert.equal(boot.json.config.activeSkin, 'pure');
  assert.equal(boot.json.config.sourceMode, 'auto');
  assert.equal(boot.json.config.obs.passwordSet, false);
  assert.equal(boot.json.app.overlayUrl, `${base.replace('127.0.0.1', '127.0.0.1')}/overlay`);

  const overlay = await api('GET', '/overlay');
  assert.equal(overlay.status, 200);
  assert.match(overlay.text, /__LYRICSTAGE_BOOT__/);
  assert.match(overlay.text, /paramsSchema/);
  assert.match(overlay.text, /\/overlay-runtime\.js/);
  assert.match(overlay.text, /data-skin="pure"/);
  assert.match(overlay.text, /color-scheme/);
  const runtime = await api('GET', '/overlay-runtime.js');
  assert.equal(runtime.status, 200);
  assert.ok(runtime.text.length > 10000);

  // 关于页 + 极简页/控制台入口
  const about = await api('GET', '/about/');
  assert.equal(about.status, 200);
  assert.match(about.text, /LyricStage/);
  assert.match(about.text, /https:\/\/github\.com\/Harrot114514\/LyricStage/);
  assert.match(about.text, /MIT License/);
  assert.match(about.text, /\/api\/health/);
  const aboutRedirect = await fetch(`${base}/about`, { redirect: 'manual' });
  assert.ok([301, 302].includes(aboutRedirect.status), '静态目录自带的 /about → /about/ 跳转');
  assert.equal(aboutRedirect.headers.get('location'), '/about/');
  const litePage = await api('GET', '/lite/');
  assert.equal(litePage.status, 200);
  assert.match(litePage.text, /href="\/about\/"/);
  const adminPage = await api('GET', '/admin/');
  assert.equal(adminPage.status, 200);
  assert.match(adminPage.text, /href="\/about\/"/);

  // 路径穿越与未知皮肤资源
  const trav = await fetch(`${base}/skin-assets/aurora/..%2F..%2Fdata%2Fconfig.json`);
  assert.equal(trav.status, 404);
  const missingAsset = await api('GET', '/skin-assets/does-not-exist/style.css');
  assert.equal(missingAsset.status, 404);
  // 未知 API 返回 JSON 404
  const nope = await api('GET', '/api/does-not-exist');
  assert.equal(nope.status, 404);
  assert.ok(nope.json.error);
  // 文档与示例插件说明
  assert.equal((await api('GET', '/examples/plugins/README.md')).status, 200);
  assert.equal((await api('GET', '/docs/PLUGIN_API.md')).status, 200);
});

test('点歌台、WS 实时推送、暂停/seek/偏移与 overlay 状态', async () => {
  wsMessages = [];
  const play = await api('POST', '/api/stage/play', { demo: 'starlight' });
  assert.equal(play.status, 200);
  assert.equal(play.json.state.sourceMode, 'stage');
  assert.equal(play.json.state.nowPlaying.track.title, '星河入梦');
  assert.equal(play.json.state.lyrics.status, 'ready');
  assert.equal(play.json.state.lyrics.lines.length, 17);
  const pushed = await waitForWs((m) => m.type === 'state' && m.state?.nowPlaying?.track?.key === 'demo:starlight');
  assert.equal(pushed.type, 'state');
  assert.ok(typeof pushed.serverTime === 'number');

  const pause = await api('POST', '/api/stage/toggle', {});
  assert.equal(pause.json.state.nowPlaying.status, 'paused');
  const seek = await api('POST', '/api/stage/seek', { positionMs: 47000 });
  assert.ok(seek.json.state.nowPlaying.positionMs >= 47000 && seek.json.state.nowPlaying.positionMs < 47500);
  const offset = await api('POST', '/api/lyrics/offset', { offsetMs: 300 });
  assert.equal(offset.json.state.lyrics.offsetMs, 300);
  const stateAfter = await api('GET', '/api/state');
  assert.equal(stateAfter.json.state.lyrics.offsetMs, 300);
  await api('POST', '/api/lyrics/offset', { offsetMs: 0 });

  const overlay = await api('GET', '/overlay');
  assert.match(overlay.text, /demo:starlight/);
  assert.match(overlay.text, /offsetMs\\":0|offsetMs":0/);
  await assert.rejects(() => api('POST', '/api/stage/seek', { positionMs: 'abc' }).then((r) => { if (r.status === 400) throw new Error('400'); return r; }));
});

test('外观参数：PATCH 实时广播并持久化，恢复默认；皮肤切换广播', async () => {
  wsMessages = [];
  // 高级控制台默认测试极光夜航（新安装默认是纯歌词）
  await api('POST', '/api/skin', { id: 'aurora' });
  const before = await api('GET', '/api/bootstrap');
  const originalAccent = before.json.skins.find((s) => s.id === 'aurora').settings.params.accent;

  const patch = await api('PATCH', '/api/skin/params', {
    params: { accent: '#ff3300', showGrain: false },
    customCss: '.current { letter-spacing: 2px; }',
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.json.settings.params.accent, '#ff3300');
  assert.equal(patch.json.settings.params.showGrain, false);
  assert.equal(patch.json.settings.customCss, '.current { letter-spacing: 2px; }');
  const skinMsg = await waitForWs((m) => m.type === 'skin' && m.settings?.params?.accent === '#ff3300');
  assert.equal(skinMsg.skinId, 'aurora');
  assert.equal(skinMsg.settings.customCss, '.current { letter-spacing: 2px; }');
  const overlay = await api('GET', '/overlay');
  assert.match(overlay.text, /#ff3300/);
  assert.match(overlay.text, /letter-spacing: 2px/);
  const afterPatch = await api('GET', '/api/bootstrap');
  assert.equal(afterPatch.json.skins.find((s) => s.id === 'aurora').settings.params.accent, '#ff3300');
  // 写入磁盘
  const disk = JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8'));
  assert.equal(disk.skinSettings.aurora.params.accent, '#ff3300');

  const reset = await api('POST', '/api/skin/params/reset', {});
  assert.equal(reset.json.settings.params.accent, originalAccent);
  assert.equal(reset.json.settings.customCss, '');

  wsMessages = [];
  const sw = await api('POST', '/api/skin', { id: 'cinema' });
  assert.equal(sw.status, 200);
  assert.equal(sw.json.activeSkin, 'cinema');
  const swMsg = await waitForWs((m) => m.type === 'skin' && m.skinId === 'cinema');
  assert.equal(swMsg.type, 'skin');
  // boot 应随激活皮肤变化
  const ov2 = await api('GET', '/overlay');
  assert.match(ov2.text, /data-skin="cinema"/);
  assert.match(ov2.text, /\/skin-assets\/cinema\/style\.css/);
  await api('POST', '/api/skin', { id: 'aurora' });
  await assert.rejects(() => api('POST', '/api/skin', { id: 'ghost' }).then((r) => { if (r.status === 404) throw new Error('404'); return r; }));
});

test('皮肤包：导入示例、激活、导出（带 preset）、删除回退与错误处理', async () => {
  const examplePath = path.join(ROOT, 'public', 'examples', 'lyricstage-radio.lskin');
  assert.ok(fs.existsSync(examplePath), '示例皮肤包应存在');
  const buf = fs.readFileSync(examplePath);

  wsMessages = [];
  const imp = await api('POST', '/api/skins/import', { filename: 'lyricstage-radio.lskin', dataBase64: buf.toString('base64') });
  assert.equal(imp.status, 200, JSON.stringify(imp.json));
  assert.equal(imp.json.activeSkin, 'radio');
  assert.equal(imp.json.skin.source, 'user');
  assert.ok(imp.json.skin.params.length >= 5);
  const msg = await waitForWs((m) => m.type === 'skin' && m.skinId === 'radio');
  assert.equal(msg.type, 'skin');
  const ov = await api('GET', '/overlay');
  assert.match(ov.text, /data-skin="radio"/);
  assert.match(ov.text, /\/skin-assets\/radio\//);
  const boot = await api('GET', '/api/bootstrap');
  assert.ok(boot.json.skins.some((s) => s.id === 'radio' && s.source === 'user'));
  assert.equal(boot.json.config.activeSkin, 'radio');

  const exp = await fetch(`${base}/api/skins/radio/export`);
  assert.equal(exp.status, 200);
  assert.match(exp.headers.get('content-disposition') || '', /radio\.lskin/);
  const zipBuf = Buffer.from(await exp.arrayBuffer());
  const zip = new AdmZip(zipBuf);
  const names = zip.getEntries().map((e) => e.entryName);
  assert.ok(names.includes('skin.json'));
  assert.ok(names.includes('preset.json'));
  const preset = JSON.parse(zip.readAsText('preset.json'));
  assert.ok(preset.params && typeof preset.customCss === 'string');

  const del = await api('DELETE', '/api/skins/radio');
  assert.equal(del.status, 200);
  assert.equal(del.json.activeSkin, 'pure');
  const bootAfter = await api('GET', '/api/bootstrap');
  assert.ok(!bootAfter.json.skins.some((s) => s.id === 'radio'));
  // 内置不能删除
  const delBuiltin = await api('DELETE', '/api/skins/aurora');
  assert.equal(delBuiltin.status, 400);
  // 非法 base64 / 空数据
  const bad = await api('POST', '/api/skins/import', { filename: 'x.lskin', dataBase64: '' });
  assert.equal(bad.status, 400);
  assert.ok(bad.json.error);
});

test('外部推流 API、本地 LRC、歌词来源偏好与输入校验', async () => {
  wsMessages = [];
  const ing = await api('POST', '/api/ingest', {
    title: '外部推流测试', artist: '脚本', positionMs: 1200, durationMs: 30000, status: 'playing',
    lyrics: '[00:00.00]外部一\n[00:02.00]外部二\n[00:04.00]外部三',
  });
  assert.equal(ing.status, 200);
  assert.equal(ing.json.state.sourceMode, 'external');
  assert.equal(ing.json.state.nowPlaying.track.title, '外部推流测试');
  assert.equal(ing.json.state.lyrics.lines.length, 3);
  const extMsg = await waitForWs((m) => m.type === 'state' && m.state?.nowPlaying?.track?.key?.startsWith('external:'));
  assert.equal(extMsg.state.sourceMode, 'external');
  assert.ok((await api('POST', '/api/ingest', {})).status === 400);
  assert.ok((await api('POST', '/api/ingest', { title: 'x', status: 'dancing' })).json.state.nowPlaying.status === 'playing');

  const badLrc = await api('POST', '/api/lyrics/local', { lrc: '   ' });
  assert.equal(badLrc.status, 400);
  const local = await api('POST', '/api/lyrics/local', {
    lrc: '[ti:本地小样]\n[ar:本地歌手]\n[00:00.50]本地一\n[00:02.50]本地二',
    filename: 'demo.lrc', applyTo: 'stage',
  });
  assert.equal(local.status, 200);
  assert.equal(local.json.state.sourceMode, 'stage');
  assert.equal(local.json.state.nowPlaying.track.title, '本地小样');
  assert.equal(local.json.state.lyrics.provider, 'local');
  assert.equal(local.json.state.lyrics.lines.length, 2);

  // 歌词来源偏好
  assert.equal((await api('PUT', '/api/settings', { preferredProvider: 'ghost' })).status, 400);
  const set = await api('PUT', '/api/settings', { preferredProvider: 'lrclib' });
  assert.equal(set.status, 200);
  assert.equal(set.json.config.preferredProvider, 'lrclib');
  const boot = await api('GET', '/api/bootstrap');
  assert.equal(boot.json.config.preferredProvider, 'lrclib');
  await api('PUT', '/api/settings', { preferredProvider: 'auto' });

  const searchNoQ = await api('GET', '/api/lyrics/search?provider=netease');
  assert.equal(searchNoQ.status, 400);
  const badProvider = await api('GET', '/api/lyrics/search?q=test&provider=ghost');
  assert.equal(badProvider.status, 400);

  // 回到舞台演示，避免遗留外部模式
  await api('POST', '/api/source/mode', { mode: 'stage' });
  await api('POST', '/api/stage/play', { demo: 'evening-letter' });
});

test('自定义字体：上传、作为皮肤字体选项、应用到参数、overlay 注入 @font-face、删除回退与校验', async () => {
  const fontPath = path.join(ROOT, 'public', 'fonts', 'manrope', 'manrope-latin-wght-normal.woff2');
  const fontBase64 = fs.readFileSync(fontPath).toString('base64');

  // 非法格式 / 非字体内容 / 缺少数据
  assert.equal((await api('POST', '/api/fonts', { filename: 'evil.exe', dataBase64: fontBase64 })).status, 400);
  assert.equal((await api('POST', '/api/fonts', { filename: 'fake.woff2', dataBase64: Buffer.from('not-a-font-file-at-all').toString('base64') })).status, 400);
  assert.equal((await api('POST', '/api/fonts', { filename: 'empty.ttf', dataBase64: '' })).status, 400);

  const up = await api('POST', '/api/fonts', { filename: 'Test Manrope.woff2', dataBase64: fontBase64 });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  assert.equal(up.json.fonts.length, 1);
  assert.equal(up.json.font.name, 'Test Manrope');
  assert.match(up.json.font.family, /^LSUser-[a-f0-9]{8}$/);
  assert.match(up.json.font.url, /^\/user-fonts\/[a-f0-9]{8}\.woff2$/);
  assert.match(up.json.font.value, /^'LSUser-[a-f0-9]{8}', 'Microsoft YaHei', sans-serif$/);
  const fontFile = await fetch(base + up.json.font.url);
  assert.equal(fontFile.status, 200);
  assert.equal(Buffer.from(await fontFile.arrayBuffer()).length, fs.statSync(fontPath).size);

  const boot = await api('GET', '/api/bootstrap');
  assert.equal(boot.json.fonts.length, 1);
  const pure = boot.json.skins.find((s) => s.id === 'pure');
  const customOptions = pure.params.find((p) => p.key === 'fontFamily').options.filter((o) => /LSUser-/.test(o.value));
  assert.equal(customOptions.length, 1);
  assert.match(customOptions[0].label, /自定义/);

  // 应用到歌词字体
  const patch = await api('PATCH', '/api/skin/params', { id: 'pure', params: { fontFamily: up.json.font.value } });
  assert.equal(patch.status, 200);
  assert.equal(patch.json.settings.params.fontFamily, up.json.font.value);
  assert.equal(patch.json.settings.params.fontSize, boot.json.skins.find((s) => s.id === 'pure').defaults.fontSize, '未修改的字段保持默认');
  const ov = await api('GET', '/overlay');
  assert.match(ov.text, new RegExp(`@font-face\\{font-family:'${up.json.font.family}'`));
  assert.match(ov.text, new RegExp(`/user-fonts/${up.json.font.id}\\.woff2`));
  assert.match(ov.text, /LSUser-/);

  // 删除字体后参数与 overlay 自动回退
  const del = await api('DELETE', `/api/fonts/${up.json.font.id}`);
  assert.equal(del.status, 200);
  assert.equal(del.json.fonts.length, 0);
  const after = await api('GET', '/api/bootstrap');
  assert.equal(after.json.fonts.length, 0);
  assert.equal(after.json.skins.find((s) => s.id === 'pure').settings.params.fontFamily, pure.defaults.fontFamily);
  const ov2 = await api('GET', '/overlay');
  assert.doesNotMatch(ov2.text, /LSUser-/);
  assert.equal((await fetch(base + up.json.font.url)).status, 404);
  assert.equal((await api('DELETE', `/api/fonts/${up.json.font.id}`)).status, 404);
});

test('OBS 实际像素：overlay 上报视口 → 极简页可核对；预览不计入、断开后清空', async () => {
  const overlay = new WebSocket(`ws://127.0.0.1:${port}/ws?role=overlay`);
  await new Promise((resolve, reject) => {
    overlay.once('open', resolve);
    overlay.once('error', reject);
  });
  try {
    // 预览 iframe 上报 preview:true → 不算 OBS 实际像素
    overlay.send(JSON.stringify({ type: 'viewport', width: 800, height: 450, preview: true }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await api('GET', '/api/state')).json.overlay.viewport, null);

    // 正式 /overlay 上报
    overlay.send(JSON.stringify({ type: 'viewport', width: 2560, height: 1440, preview: false }));
    await waitFor(async () => (await api('GET', '/api/state')).json.overlay?.viewport?.width === 2560);
    assert.deepEqual((await api('GET', '/api/state')).json.overlay.viewport, { width: 2560, height: 1440 });
    assert.equal((await api('GET', '/api/bootstrap')).json.overlay.viewport.width, 2560);

    // 异常尺寸忽略
    overlay.send(JSON.stringify({ type: 'viewport', width: 0, height: 0 }));
    overlay.send(JSON.stringify({ type: 'viewport', width: 'x', height: 1440 }));
    overlay.send(JSON.stringify({ type: 'viewport', width: 99999, height: 1440 }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await api('GET', '/api/state')).json.overlay.viewport.width, 2560);

    // 断开连接 → 清空，极简页回到“还没收到上报”
    await new Promise((resolve) => {
      overlay.once('close', resolve);
      overlay.close();
    });
    await waitFor(async () => (await api('GET', '/api/state')).json.overlay?.viewport === null);
  } finally {
    try { overlay.close(); } catch {}
  }
});

test('拖动临时预览：admin 广播位置/整体偏移（校验与 clamp、不落盘），非 admin 或非当前皮肤忽略', async () => {
  const before = await api('GET', '/api/bootstrap');
  if (before.json.config.activeSkin !== 'pure') await api('POST', '/api/skin', { id: 'pure' });
  const posBefore = before.json.skins.find((s) => s.id === 'pure').settings.params.posCurrentX;

  const admin = new WebSocket(`ws://127.0.0.1:${port}/ws?role=admin`);
  await new Promise((resolve, reject) => {
    admin.once('open', resolve);
    admin.once('error', reject);
  });
  try {
    const seen = wsMessages.filter((m) => m.type === 'preview-params').length;
    admin.send(JSON.stringify({
      type: 'preview-params',
      skinId: 'pure',
      params: { posCurrentX: 1234, posCurrentY: -50, offsetX: 12, fontSize: 999, hacked: 1 },
    }));
    const msg = await waitForWs((m) => m.type === 'preview-params' && m.params?.posCurrentX === 1234, 3000);
    assert.equal(msg.skinId, 'pure');
    assert.equal(msg.params.posCurrentX, 1234);
    assert.equal(msg.params.posCurrentY, 0, '按 manifest 范围 clamp');
    assert.equal(msg.params.offsetX, 12);
    assert.equal(msg.params.fontSize, undefined, '只接受位置/整体偏移参数');
    assert.equal(msg.params.hacked, undefined);
    assert.equal(wsMessages.filter((m) => m.type === 'preview-params').length, seen + 1);

    // 非当前皮肤 / 非法数值 / 非 admin 角色：都不应广播
    admin.send(JSON.stringify({ type: 'preview-params', skinId: 'aurora', params: { posCurrentX: 1 } }));
    admin.send(JSON.stringify({ type: 'preview-params', skinId: 'pure', params: { posCurrentX: 'abc', fontSize: 88 } }));
    ws.send(JSON.stringify({ type: 'preview-params', skinId: 'pure', params: { posTitleX: 55 } }));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(wsMessages.filter((m) => m.type === 'preview-params').length, seen + 1);

    // 临时预览不写配置
    const after = await api('GET', '/api/bootstrap');
    assert.equal(after.json.skins.find((s) => s.id === 'pure').settings.params.posCurrentX, posBefore);
    const overlay = await api('GET', '/overlay');
    assert.doesNotMatch(overlay.text, /posCurrentX":1234/);
  } finally {
    try { admin.close(); } catch {}
  }
});

test('OBS 配置脱敏与校验、日志、插件重载、404 与错误 JSON', async () => {
  const put = await api('PUT', '/api/obs/config', {
    host: '127.0.0.1', port: 4455, password: 'super-secret', scene: '测试场景', sourceName: 'LyricStage 测试源',
  });
  assert.equal(put.status, 200);
  assert.equal(put.json.config.passwordSet, true);
  assert.equal(JSON.stringify(put.json).includes('super-secret'), false, 'OBS 密码不能回传');
  const get = await api('GET', '/api/obs/config');
  assert.equal(get.json.config.passwordSet, true);
  assert.equal(JSON.stringify(get.json).includes('super-secret'), false);
  // 未显式覆盖密码时保留
  const keep = await api('PUT', '/api/obs/config', { port: 4455 });
  assert.equal(keep.json.config.passwordSet, true);
  // 空字符串清空
  const clear = await api('PUT', '/api/obs/config', { password: '' });
  assert.equal(clear.json.config.passwordSet, false);
  assert.equal((await api('PUT', '/api/obs/config', { port: 0 })).status, 400);
  assert.equal((await api('PUT', '/api/obs/config', { host: 'bad host!' })).status, 400);
  const boot = await api('GET', '/api/bootstrap');
  assert.equal(boot.json.config.obs.scene, '测试场景');
  assert.equal(JSON.stringify(boot.json).includes('super-secret'), false);

  const logs = await api('GET', '/api/logs?limit=20');
  assert.equal(logs.status, 200);
  assert.ok(Array.isArray(logs.json.logs));
  assert.ok(logs.json.logs.length > 0);
  assert.equal(JSON.stringify(logs.json).includes('super-secret'), false, '日志不能泄露密码');

  const plug = await api('POST', '/api/plugins/reload', {});
  assert.equal(plug.status, 200);
  assert.deepEqual(plug.json.plugins, []);

  // 非法 JSON → 统一错误体
  const raw = await fetch(base + '/api/stage/seek', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad json' });
  assert.equal(raw.status, 400);
  const err = await raw.json();
  assert.ok(err.error);
  // 错误的方法/路由
  const no = await api('POST', '/api/nothing', {});
  assert.equal(no.status, 404);
  assert.ok(no.json.error);
});

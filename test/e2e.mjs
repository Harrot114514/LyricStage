// LyricStage 端到端测试：真实服务 + Edge + 控制台 + /overlay + 皮肤包导入导出 + 外部推流。
// 运行：npm run test:e2e
// 说明：会启动一个临时端口与临时数据目录，不触碰正式配置与 OBS。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const SCREEN_DIR = path.join(ROOT, 'screenshots');
const ONLINE = process.env.LYRICSTAGE_E2E_ONLINE === '1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function waitFor(fn, { timeout = 8000, interval = 60, label = '条件' } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}（最后值：${last instanceof Error ? last.message : JSON.stringify(last)}）`);
}

let child;
let tmpDir;
let base;
let browser;
let page;
let logs = '';
const steps = [];

async function api(method, urlPath, body) {
  const res = await fetch(base + urlPath, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  if (!res.ok) throw new Error(`${method} ${urlPath} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}

async function state() {
  return (await api('GET', '/api/state')).state;
}

function step(name) {
  steps.push(name);
  console.log(`  ✓ ${name}`);
}

function overlayFrame() {
  const frames = page.frames().filter((f) => f.url().includes('/overlay'));
  return frames[frames.length - 1] || null;
}

async function waitOverlayReady({ skin = 'aurora', hasTrack = true } = {}) {
  return waitFor(async () => {
    const frame = overlayFrame();
    if (!frame) return false;
    try {
      const ok = await frame.evaluate(({ skin: wantSkin, hasTrack: wantTrack }) => {
        const root = document.documentElement;
        return root.getAttribute('data-skin') === wantSkin &&
          (!wantTrack || root.getAttribute('data-has-track') === 'true') &&
          root.getAttribute('data-live') === 'true';
      }, { skin, hasTrack });
      return ok ? frame : false;
    } catch {
      return false;
    }
  }, { timeout: 12000, label: `预览 iframe 就绪（${skin}）` });
}

async function gotoRoute(route) {
  await page.locator(`a[data-route="${route}"]`).first().click();
  await page.waitForFunction((r) => location.hash.startsWith(`#/${r}`), route);
  await sleep(450);
}

async function run() {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-e2e-'));
  const port = await getFreePort();
  base = `http://127.0.0.1:${port}`;
  fs.mkdirSync(SCREEN_DIR, { recursive: true });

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
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  await waitFor(async () => (await api('GET', '/api/health')).ok, { timeout: 15000, label: '服务启动' });
  // 本组用例验证完整高级控制台与多套皮肤；新安装默认是「纯歌词」，这里先切到极光夜航，
  // 末尾会另行验证极简页面与纯歌词默认体验。
  await api('POST', '/api/skin', { id: 'aurora' });

  browser = await chromium.launch({
    executablePath: EDGE,
    headless: true,
    args: [
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--force-color-profile=srgb',
    ],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base }).catch(() => {});
  page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`console: ${m.text()}`); });

  // ── 1. 控制台首屏与演示播放 ─────────────────────────────────────────
  await page.goto(base + '/admin/', { waitUntil: 'domcontentloaded' });
  await page.locator('a[data-route="stage"]').first().waitFor({ timeout: 15000 });
  await waitFor(async () => (await page.locator('iframe').count()) > 0, { label: '舞台预览 iframe 出现' });
  step('控制台首屏加载，舞台预览 iframe 出现');

  await page.getByRole('button', { name: /播放演示/ }).first().click();
  await waitFor(async () => {
    const s = await state();
    return s.sourceMode === 'stage' && s.nowPlaying.track?.key === 'demo:starlight' && s.lyrics.status === 'ready';
  }, { label: 'UI 点击播放演示' });
  let frame = await waitOverlayReady({ skin: 'aurora', hasTrack: true });
  await waitFor(async () => {
    try {
      const txt = await frame.locator('[data-lyric="current"]').textContent();
      return txt && txt.trim().length > 0;
    } catch { return false; }
  }, { timeout: 12000, label: '预览出现歌词文本' });
  let previewInfo = null;
  await waitFor(async () => {
    try {
      const info = await frame.evaluate(() => {
        const stage = document.querySelector('#ls-stage');
        const r = stage.getBoundingClientRect();
        return {
          skin: document.documentElement.getAttribute('data-skin'),
          title: document.querySelector('[data-lyric="title"]')?.textContent,
          current: document.querySelector('[data-lyric="current"]')?.textContent,
          stageW: Math.round(r.width), stageH: Math.round(r.height),
          viewportW: innerWidth, viewportH: innerHeight,
          bodyBg: getComputedStyle(document.body).backgroundColor,
          scrollW: document.documentElement.scrollWidth,
        };
      });
      if (Math.abs(info.stageW - info.viewportW) > 2 || Math.abs(info.stageH - info.viewportH) > 2) return false;
      previewInfo = info;
      return true;
    } catch { return false; }
  }, { timeout: 5000, label: '预览舞台等比缩放就绪' });
  if (previewInfo.skin !== 'aurora') throw new Error(`预览皮肤异常：${previewInfo.skin}`);
  if (previewInfo.title !== '星河入梦') throw new Error(`预览曲目异常：${previewInfo.title}`);
  if (!previewInfo.current || !previewInfo.current.trim()) throw new Error('预览当前歌词为空');
  if (previewInfo.bodyBg !== 'rgba(0, 0, 0, 0)') throw new Error(`预览画布未透明：${previewInfo.bodyBg}`);
  if (Math.abs(previewInfo.stageW - previewInfo.viewportW) > 2 || Math.abs(previewInfo.stageH - previewInfo.viewportH) > 2) {
    throw new Error(`1920 舞台缩放异常：${JSON.stringify(previewInfo)}`);
  }
  step(`舞台预览真渲染：${previewInfo.title} · ${previewInfo.current} · 透明/等比缩放正常`);

  // 播放推进
  const posBefore = (await state()).nowPlaying.positionMs;
  await sleep(900);
  const posAfter = (await state()).nowPlaying.positionMs;
  if (posAfter <= posBefore) throw new Error('点歌台播放进度未前进');
  step('点歌台虚拟时钟推进');

  // ── 2. 外观：拖动参数实时生效并持久化 ─────────────────────────────
  await gotoRoute('appearance');
  await page.locator('input[aria-label$="十六进制颜色"]').first().waitFor({ timeout: 15000 });
  frame = await waitOverlayReady({ skin: 'aurora', hasTrack: true });
  const hex = page.locator('input[aria-label$="十六进制颜色"]').first();
  await hex.fill('#ff5a36');
  await waitFor(async () => {
    const boot = await api('GET', '/api/bootstrap');
    return boot.skins.find((s) => s.id === 'aurora').settings.params.accent === '#ff5a36';
  }, { label: '外观颜色 PATCH 落盘' });
  await waitFor(async () => {
    try {
      const accent = await frame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase());
      return accent === '#ff5a36';
    } catch { return false; }
  }, { label: '预览实时接收参数' });
  step('外观参数从 UI → API → WS → overlay 实时生效并持久化');

  // 偏移 UI 快捷按钮
  await page.getByRole('button', { name: '+100 ms' }).first().click();
  await waitFor(async () => (await state()).lyrics.offsetMs === 100, { label: '歌词偏移 +100ms' });
  await page.getByRole('button', { name: '归零' }).first().click();
  await waitFor(async () => (await state()).lyrics.offsetMs === 0, { label: '歌词偏移归零' });
  step('歌词偏移快捷按钮生效');

  // 恢复默认（通过 UI 按钮 + 确认弹窗）
  const resetButton = page.getByRole('button', { name: /恢复默认外观/ }).first();
  if (await resetButton.count()) {
    await resetButton.click();
    await page.locator('#modal[open]').waitFor({ timeout: 3000 });
    const confirmBtn = page.locator('#modal button').filter({ hasText: /恢复默认|确认|恢复/ }).last();
    await confirmBtn.click();
    await waitFor(async () => {
      const boot = await api('GET', '/api/bootstrap');
      return boot.skins.find((s) => s.id === 'aurora').settings.params.accent !== '#ff5a36';
    }, { label: '恢复默认外观' });
    step('恢复默认外观（UI 确认弹窗）');
  } else {
    await api('POST', '/api/skin/params/reset', {});
    step('恢复默认外观（API 兜底）');
  }

  // ── 3. 皮肤：应用、导入、导出、删除 ────────────────────────────────
  await gotoRoute('skins');
  await page.locator('.skin-card[data-skin-id="cinema"]').waitFor({ timeout: 10000 });
  await page.locator('.skin-card[data-skin-id="cinema"] .skin-card__apply').click();
  await waitFor(async () => (await api('GET', '/api/bootstrap')).config.activeSkin === 'cinema', { label: '应用 cinema' });
  frame = await waitOverlayReady({ skin: 'cinema', hasTrack: true });
  const cinemaTitle = await frame.locator('[data-lyric="title"]').textContent();
  if (cinemaTitle !== '星河入梦') throw new Error('切换皮肤后预览内容异常');
  step('皮肤库一键应用《胶片情书》，OBS 叠加页热切换');

  const examplePath = path.join(ROOT, 'public', 'examples', 'lyricstage-radio.lskin');
  await page.locator('.page-head input[type="file"]').setInputFiles(examplePath);
  await waitFor(async () => (await api('GET', '/api/bootstrap')).config.activeSkin === 'radio', { timeout: 10000, label: '导入 radio 示例皮肤' });
  await page.locator('.skin-card[data-skin-id="radio"]').waitFor({ timeout: 8000 });
  frame = await waitOverlayReady({ skin: 'radio', hasTrack: true });
  const radioCurrent = await frame.locator('[data-lyric="current"]').textContent();
  if (!radioCurrent || !radioCurrent.trim()) throw new Error('radio 皮肤未显示歌词');
  await waitFor(async () => {
    try { return await page.locator('.skin-card[data-skin-id="radio"] .skin-card__img.is-loaded').count() > 0; } catch { return false; }
  }, { label: 'radio 预览图加载' });
  step('UI 导入 .lskin 示例皮肤包并自动激活（含预览图）');

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 12000 }),
    page.locator('.export-strip__action button').first().click(),
  ]);
  if (!/radio.*\.lskin$/i.test(download.suggestedFilename())) throw new Error(`导出文件名异常：${download.suggestedFilename()}`);
  const dlPath = path.join(tmpDir, 'exported-radio.lskin');
  await download.saveAs(dlPath);
  if (fs.statSync(dlPath).size < 10000) throw new Error('导出的 .lskin 过小');
  step(`UI 导出当前外观 .lskin（${download.suggestedFilename()}）`);

  // 删除用户皮肤（确认弹窗）→ 回退到默认内置 pure
  await page.locator('.skin-card[data-skin-id="radio"] .skin-card__delete').click();
  await page.locator('#modal[open]').waitFor({ timeout: 4000 });
  await page.locator('#modal button').filter({ hasText: /删除皮肤/ }).click();
  await waitFor(async () => {
    const boot = await api('GET', '/api/bootstrap');
    return boot.config.activeSkin === 'pure' && !boot.skins.some((s) => s.id === 'radio');
  }, { timeout: 10000, label: '删除用户皮肤并回退' });
  step('UI 删除用户皮肤，自动回退至默认纯歌词');
  await waitFor(async () => {
    try {
      const f = overlayFrame();
      return f && (await f.evaluate(() => document.documentElement.getAttribute('data-skin'))) === 'pure';
    } catch { return false; }
  }, { timeout: 10000, label: '预览回到 pure' });

  // ── 4. 音源：模式切换、搜索/换词、外部推流 ─────────────────────────
  await gotoRoute('sources');
  await page.locator('[data-mode="external"]').waitFor({ timeout: 10000 });
  await page.locator('[data-mode="external"]').click();
  await waitFor(async () => (await state()).sourceMode === 'external', { label: '切到外部推流' });
  const ing = await api('POST', '/api/ingest', {
    title: 'E2E 外部曲目', artist: '端到端测试', positionMs: 1000, durationMs: 30000, status: 'playing',
    lyrics: '[00:00.00]E2E 第一句\n[00:02.00]E2E 第二句\n[00:04.00]E2E 第三句',
  });
  if (ing.state.lyrics.lines.length !== 3) throw new Error('外部推流歌词未生效');
  await waitFor(async () => (await page.locator('body').innerText()).includes('E2E 外部曲目'), { label: '音源页显示外部推流曲目' });
  step('外部推流 API 接入并被 UI 实时显示');

  await page.locator('[data-mode="stage"]').click();
  await waitFor(async () => {
    const s = await state();
    return s.sourceMode === 'stage' && s.nowPlaying.track?.key === 'demo:starlight' && s.lyrics.status === 'ready';
  }, { label: '切回点歌台自动播放演示' });
  step('音源页切回点歌台，自动恢复演示播放');

  if (ONLINE) {
    await page.locator('input[aria-label="搜索歌词"]').fill('晴天 周杰伦');
    await page.locator('.search-submit').click();
    await waitFor(async () => (await page.locator('body').innerText()).includes('周杰伦'), { timeout: 20000, label: '网易云搜索结果显示' });
    step('在线歌词搜索 UI 返回结果');
  }

  // ── 5. OBS 页面：地址、复制、配置字段 ─────────────────────────────
  await gotoRoute('obs');
  await page.locator('.obs-copy').first().waitFor({ timeout: 10000 });
  const overlayInput = page.locator('input[aria-label="OBS 浏览器源地址"]');
  await overlayInput.waitFor({ timeout: 5000 });
  const overlayAddr = await overlayInput.inputValue();
  if (overlayAddr !== `${base}/overlay`) throw new Error(`OBS 页 overlay 地址异常：${overlayAddr}`);
  await page.locator('.obs-copy').first().click();
  await waitFor(async () => (await page.locator('body').innerText()).includes('已复制') || (await page.locator('.toast').count()) > 0, { timeout: 3000, label: '复制地址反馈' });
  try {
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    if (clip !== `${base}/overlay`) throw new Error(`剪贴板地址异常：${clip}`);
  } catch (err) {
    if (/剪贴板地址异常/.test(err.message)) throw err;
    // 某些环境不允许读剪贴板，UI 已出现复制成功反馈即可
  }
  const hostVal = await page.locator('#obs-host').inputValue();
  const portVal = await page.locator('#obs-port').inputValue();
  if (hostVal !== '127.0.0.1' || portVal !== '4455') throw new Error(`OBS 表单默认值异常：${hostVal}:${portVal}`);
  step('OBS 联动页：地址、复制、默认连接表单正常');

  // ── 6. 开发者页：日志/插件/接口速查 ────────────────────────────────
  await gotoRoute('dev');
  await waitFor(async () => (await page.locator('body').innerText()).includes('/api/ingest'), { timeout: 8000, label: '开发者页加载' });
  await waitFor(async () => (await page.locator('body').innerText()).includes('LyricStage') || (await page.locator('.log').count()) > 0, { label: '日志面板' });
  const reloadBtn = page.getByRole('button', { name: /重新加载/ }).first();
  if (await reloadBtn.count()) {
    await reloadBtn.click();
    await sleep(500);
  }
  step('开发者页：接口速查、日志、插件重载可用');

  // ── 7. 独立 overlay（1920×1080）+ 时钟/暂停/热参数/换肤/外部推流 ──
  // 这一段验证带时间绑定的完整皮肤（纯歌词不显示时间/进度）；随后极简页会再切回纯歌词。
  await api('POST', '/api/skin', { id: 'aurora' });
  const overlay = await context.newPage();
  await overlay.setViewportSize({ width: 1920, height: 1080 });
  const overlayErrors = [];
  overlay.on('pageerror', (e) => overlayErrors.push(e.message));
  await overlay.goto(base + '/overlay', { waitUntil: 'domcontentloaded' });
  await waitFor(async () => {
    try {
      return await overlay.evaluate(() => {
        const root = document.documentElement;
        const stage = document.querySelector('#ls-stage')?.getBoundingClientRect();
        return root.getAttribute('data-live') === 'true' && root.getAttribute('data-has-track') === 'true' &&
          stage && Math.round(stage.width) === 1920 && Math.round(stage.height) === 1080 &&
          document.querySelector('[data-lyric="current"]')?.textContent?.trim().length > 0;
      });
    } catch { return false; }
  }, { timeout: 12000, label: '独立 overlay 首屏' });
  step('独立 /overlay：1920×1080 精确铺满并连接实时状态');

  await api('POST', '/api/stage/toggle', {});
  await waitFor(async () => overlay.evaluate(() => document.documentElement.getAttribute('data-playing') === 'false'), { label: 'overlay 暂停态' });
  const t1 = await overlay.locator('[data-lyric="time"]').textContent();
  await sleep(900);
  const t2 = await overlay.locator('[data-lyric="time"]').textContent();
  if (t1 !== t2) throw new Error(`暂停后时间仍在变化：${t1} → ${t2}`);
  step('overlay 暂停后进度冻结');
  await api('POST', '/api/stage/toggle', {});
  await waitFor(async () => overlay.evaluate(() => document.documentElement.getAttribute('data-playing') === 'true'), { label: 'overlay 恢复播放' });

  await api('PATCH', '/api/skin/params', { params: { accent: '#36d6ff' } });
  await waitFor(async () => {
    try {
      return (await overlay.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase())) === '#36d6ff';
    } catch { return false; }
  }, { timeout: 4000, label: 'overlay 实时接收参数' });
  step('overlay 实时接收参数更新（无需刷新）');

  await api('POST', '/api/skin', { id: 'cinema' });
  await waitFor(async () => {
    try { return await overlay.evaluate(() => document.documentElement.getAttribute('data-skin') === 'cinema' && document.documentElement.getAttribute('data-live') === 'true'); } catch { return false; }
  }, { timeout: 12000, label: 'overlay 跟随换肤重载' });
  await api('POST', '/api/skin', { id: 'aurora' });
  await waitFor(async () => {
    try { return await overlay.evaluate(() => document.documentElement.getAttribute('data-skin') === 'aurora' && document.documentElement.getAttribute('data-live') === 'true'); } catch { return false; }
  }, { timeout: 12000, label: 'overlay 回到 aurora' });
  step('overlay 换肤自动重载并保持实时同步');

  await api('POST', '/api/ingest', {
    title: 'Overlay 外部曲目', artist: 'E2E', status: 'playing', positionMs: 2000, durationMs: 20000,
    lyrics: '[00:00.00]第一行测试\n[00:02.00]第二行测试\n[00:06.00]第三行测试',
  });
  await waitFor(async () => {
    try {
      const txt = await overlay.locator('[data-lyric="current"]').textContent();
      return txt === '第一行测试' || txt === '第二行测试' || txt === '第三行测试';
    } catch { return false; }
  }, { timeout: 6000, label: 'overlay 外部推流歌词' });
  const overlayMode = await overlay.evaluate(() => document.documentElement.getAttribute('data-source-mode'));
  if (overlayMode !== 'external') throw new Error(`overlay 来源模式异常：${overlayMode}`);
  step('overlay 实时显示外部推流歌词与来源状态');
  if (overlayErrors.length) throw new Error(`overlay 页面错误：${overlayErrors.join(' | ')}`);

  // 页面错误汇总（忽略浏览器扩展/网络偶发 favicon 等无关项）
  const relevantErrors = pageErrors.filter((e) => !/favicon|ERR_ABORTED|Failed to load resource: the server responded with a status of 404/i.test(e));
  if (relevantErrors.length) throw new Error(`控制台页面错误：${relevantErrors.join(' | ')}`);
  step('控制台与 overlay 无脚本错误');

  await overlay.close();

  // ── 8. 极简模式：默认入口 /lite/、纯歌词皮肤、少量参数 ─────────────
  const lite = await context.newPage();
  await lite.setViewportSize({ width: 1440, height: 900 });
  const liteErrors = [];
  lite.on('pageerror', (e) => liteErrors.push(e.message));
  lite.on('console', (m) => { if (m.type() === 'error') liteErrors.push(m.text()); });
  await lite.goto(base + '/', { waitUntil: 'domcontentloaded' });
  await waitFor(async () => lite.url().endsWith('/lite/'), { timeout: 8000, label: '根路径重定向到极简页' });
  await lite.locator('#controls #lite-fontSize').waitFor({ timeout: 12000 });
  await waitFor(async () => (await api('GET', '/api/bootstrap')).config.activeSkin === 'pure', { timeout: 8000, label: '极简页切换到纯歌词皮肤' });
  await waitFor(async () => (await lite.locator('#controls .field').count()) >= 6, { label: '极简页渲染少量参数' });
  step('默认入口进入极简页，自动使用「纯歌词」皮肤');

  // 当前处于外部推流模式 → 点「播放演示」开始演示
  await waitFor(async () => (await lite.locator('#demoBtn').textContent()) === '播放演示', { label: '极简页演示按钮就绪' });
  await lite.locator('#demoBtn').click();
  await waitFor(async () => {
    const s = await state();
    return s.sourceMode === 'stage' && s.nowPlaying.track?.key === 'demo:starlight' && s.lyrics.status === 'ready';
  }, { label: '极简页播放演示' });
  const liteFrame = await waitFor(async () => {
    const f = lite.frames().find((fr) => fr.url().includes('/overlay'));
    if (!f) return false;
    try {
      const ok = await f.evaluate(() => (
        document.documentElement.getAttribute('data-skin') === 'pure' &&
        document.documentElement.getAttribute('data-has-track') === 'true' &&
        document.documentElement.getAttribute('data-live') === 'true' &&
        document.querySelector('[data-lyric="current"]')?.textContent?.trim().length > 0
      ));
      return ok ? f : false;
    } catch { return false; }
  }, { timeout: 12000, label: '极简页纯歌词预览就绪' });
  const pureInfo = await liteFrame.evaluate(() => ({
    current: document.querySelector('[data-lyric="current"]')?.textContent || '',
    translation: document.querySelector('[data-lyric="translation"]')?.textContent || '',
    hasTitle: Boolean(document.querySelector('[data-lyric="title"]')),
    hasArtist: Boolean(document.querySelector('[data-lyric="artist"]')),
    hasArt: Boolean(document.querySelector('[data-lyric="albumArt"]')),
    hasTime: Boolean(document.querySelector('[data-lyric="time"]')),
    stageW: Math.round(document.querySelector('#ls-stage').getBoundingClientRect().width),
    classes: Array.from(document.querySelector('.pure')?.classList || []),
  }));
  if (!pureInfo.current.trim()) throw new Error('纯歌词预览没有当前歌词');
  if (!pureInfo.hasTitle || !pureInfo.hasArtist) throw new Error('纯歌词默认应显示标题和歌手');
  if (pureInfo.hasArt) throw new Error('纯歌词皮肤不应包含专辑封面');
  if (!pureInfo.hasTime) throw new Error('纯歌词默认应显示进度线');
  if (pureInfo.stageW < 600) throw new Error(`极简页预览缩放异常：${pureInfo.stageW}`);
  step('纯歌词默认显示标题、歌手、当前歌词与细进度线（无封面/卡片）');

  // 默认主题的占位状态可见性：取词中/未找到/出错时不能整屏清空，只有无曲目才全部隐藏
  const placeholderVis = await liteFrame.evaluate(() => {
    const root = document.documentElement;
    const prev = root.getAttribute('data-placeholder');
    // 预览 iframe 的 ls-preview-perf 会给所有元素加 0.001s 全属性过渡，
    // 同步读取会拿到过渡前的值；测最终样式时先临时关掉过渡。
    const noTrans = document.createElement('style');
    noTrans.textContent = ':root, :root * { transition: none !important; }';
    document.head.appendChild(noTrans);
    const names = ['title', 'artist', 'current', 'translation', 'progress'];
    const read = () => Object.fromEntries(names.map((name) => {
      const el = document.querySelector(`.pure__slot--${name}`);
      return [name, el ? getComputedStyle(el).visibility : 'missing'];
    }));
    const out = { normal: read(), states: {} };
    for (const ph of ['loading', 'missing', 'error', 'no-track']) {
      root.setAttribute('data-placeholder', ph);
      out.states[ph] = read();
    }
    if (prev === null) root.removeAttribute('data-placeholder');
    else root.setAttribute('data-placeholder', prev);
    noTrans.remove();
    return out;
  });
  if (placeholderVis.normal.title !== 'visible' || placeholderVis.normal.current !== 'visible') {
    throw new Error(`纯歌词正常播放时应显示标题和歌词：${JSON.stringify(placeholderVis.normal)}`);
  }
  for (const ph of ['loading', 'missing', 'error']) {
    const v = placeholderVis.states[ph];
    if (v.title !== 'visible' || v.artist !== 'visible' || v.progress !== 'visible') {
      throw new Error(`纯歌词在 ${ph} 状态不应隐藏标题/歌手/进度：${JSON.stringify(v)}`);
    }
    if (v.current !== 'hidden' || v.translation !== 'hidden') {
      throw new Error(`纯歌词在 ${ph} 状态应隐藏歌词/翻译槽：${JSON.stringify(v)}`);
    }
  }
  const noTrackVis = placeholderVis.states['no-track'];
  if (Object.values(noTrackVis).some((v) => v !== 'hidden')) {
    throw new Error(`纯歌词无曲目时应隐藏全部组件：${JSON.stringify(noTrackVis)}`);
  }
  step('纯歌词：取词中/未找到/出错时保留标题、歌手与进度，只有无曲目才隐藏全部');

  // 舞台像素：默认 2560×1440，五个组件都有独立定位槽
  const layoutDefaults = await liteFrame.evaluate(() => ({
    stageW: getComputedStyle(document.documentElement).getPropertyValue('--stageWidth').trim(),
    stageH: getComputedStyle(document.documentElement).getPropertyValue('--stageHeight').trim(),
    slots: Array.from(document.querySelectorAll('.pure__slot')).map((el) => el.getAttribute('data-ls-comp')),
  }));
  if (layoutDefaults.stageW !== '2560px' || layoutDefaults.stageH !== '1440px') {
    throw new Error(`舞台像素默认值异常：${layoutDefaults.stageW} × ${layoutDefaults.stageH}`);
  }
  for (const name of ['title', 'artist', 'current', 'translation', 'progress']) {
    if (!layoutDefaults.slots.includes(name)) throw new Error(`缺少可定位组件：${name}`);
  }
  const liteFieldTypes = await lite.evaluate(() => ({
    pos: document.getElementById('lite-posCurrentX')?.type,
    posNum: document.getElementById('lite-posCurrentX-num')?.type,
    offset: document.getElementById('lite-offsetX')?.type,
    offsetNum: document.getElementById('lite-offsetX-num')?.type,
    stage: document.getElementById('lite-stageWidth')?.type,
  }));
  if (liteFieldTypes.pos !== 'range' || liteFieldTypes.posNum !== 'number'
    || liteFieldTypes.offset !== 'range' || liteFieldTypes.offsetNum !== 'number'
    || liteFieldTypes.stage !== 'number') {
    throw new Error(`极简页字段类型异常：${JSON.stringify(liteFieldTypes)}`);
  }
  step('舞台像素默认 2560×1440，五个组件都有独立定位槽');

  // 打开一个 2560×1440 的 /overlay 页面充当 OBS 浏览器源 → 极简页应提示“一致”
  const obsCheck = await context.newPage();
  try {
    await obsCheck.setViewportSize({ width: 2560, height: 1440 });
    await obsCheck.goto(base + '/overlay', { waitUntil: 'domcontentloaded' });
    await waitFor(async () => {
      const text = await lite.locator('#stageObserved').textContent();
      return text.includes('2560 × 1440') && text.includes('一致');
    }, { timeout: 8000, label: '极简页收到 OBS 实际像素并与舞台一致' });
  } finally {
    await obsCheck.close();
  }
  await waitFor(async () => (await lite.locator('#stageObserved').textContent()).includes('还没收到上报'), {
    timeout: 8000,
    label: 'OBS 叠加页断开后清空实际像素',
  });
  step('OBS 实际像素上报：与舞台像素核对一致，预览不计入、断开清空');

  // 预览拖动歌词：位置按舞台像素换算、保存，数字框同步
  await lite.locator('.tabs__btn[data-tab="lyrics"]').click();
  const beforeDrag = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
  const dragMap = await lite.evaluate(() => {
    const f = document.querySelector('#preview');
    const fr = f.getBoundingClientRect();
    const win = f.contentWindow;
    const doc = f.contentDocument;
    const sr = doc.getElementById('ls-stage').getBoundingClientRect();
    const r = doc.querySelector('.pure__slot[data-ls-comp="current"]').getBoundingClientRect();
    const kx = fr.width / win.innerWidth;
    const ky = fr.height / win.innerHeight;
    return {
      x: fr.left + (r.left + r.width / 2) * kx,
      y: fr.top + (r.top + r.height / 2) * ky,
      stageWpx: sr.width * kx,
      stageHpx: sr.height * ky,
      kx,
      ky,
      slotX: r.left,
      slotY: r.top,
    };
  });
  await lite.mouse.move(dragMap.x, dragMap.y);
  await lite.mouse.down();
  await lite.mouse.move(dragMap.x - 60, dragMap.y - 30, { steps: 6 });
  // 鼠标还没松开：预览里的歌词应该已经跟着指针移动了（拖动时实时预览）
  const midDragRect = await liteFrame.evaluate(() => {
    const r = document.querySelector('.pure__slot[data-ls-comp="current"]').getBoundingClientRect();
    return { x: r.left, y: r.top };
  });
  if (Math.abs(midDragRect.x - (dragMap.slotX - 60 / dragMap.kx)) > 3
    || Math.abs(midDragRect.y - (dragMap.slotY - 30 / dragMap.ky)) > 3) {
    throw new Error(`拖动过程中预览未实时跟随：${JSON.stringify(midDragRect)} vs ${JSON.stringify({ x: dragMap.slotX, y: dragMap.slotY })}`);
  }
  await lite.mouse.up();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.posCurrentX !== beforeDrag.posCurrentX || p.posCurrentY !== beforeDrag.posCurrentY;
  }, { timeout: 5000, label: '预览拖动歌词后保存位置' });
  const afterDrag = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
  const expDragX = Math.round(beforeDrag.posCurrentX - (60 / dragMap.stageWpx) * beforeDrag.stageWidth);
  const expDragY = Math.round(beforeDrag.posCurrentY - (30 / dragMap.stageHpx) * beforeDrag.stageHeight);
  if (Math.abs(afterDrag.posCurrentX - expDragX) > 2 || Math.abs(afterDrag.posCurrentY - expDragY) > 2) {
    throw new Error(`拖动换算偏差：X=${afterDrag.posCurrentX}（期望 ${expDragX}）Y=${afterDrag.posCurrentY}（期望 ${expDragY}）`);
  }
  await waitFor(async () => {
    try {
      return (await liteFrame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--posCurrentX').trim())) === `${afterDrag.posCurrentX}px`;
    } catch { return false; }
  }, { label: 'overlay 实时应用拖动后的 X' });
  if ((await lite.locator('#lite-posCurrentX-num').inputValue()) !== String(afterDrag.posCurrentX)) {
    throw new Error('拖动后数字框未同步 X');
  }
  if ((await lite.locator('#lite-posCurrentY-num').inputValue()) !== String(afterDrag.posCurrentY)) {
    throw new Error('拖动后数字框未同步 Y');
  }
  step('预览里拖动歌词：拖动过程中预览实时跟随，松手按舞台像素保存，数字框同步');

  // 恢复默认位置 → 数字输入 → 舞台像素预设等比缩放
  await lite.locator('.tabs__btn[data-tab="layout"]').click();
  await lite.locator('#resetPositionsBtn').click();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.posCurrentX === 1280 && p.posCurrentY === 1148 && p.posTitleX === 1280;
  }, { timeout: 5000, label: '恢复默认位置' });
  await lite.locator('.tabs__btn[data-tab="title"]').click();
  await lite.locator('#lite-posTitleX-num').fill('900');
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.posTitleX === 900, {
    timeout: 5000,
    label: '数字输入标题 X 保存',
  });
  await waitFor(async () => {
    try {
      return (await liteFrame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--posTitleX').trim())) === '900px';
    } catch { return false; }
  }, { label: 'overlay 应用数字输入的 X' });
  step('组件 X / Y 也可直接填像素数字，精确到 1px 并实时生效');

  // 切换文字对齐：X 基准在 中心/左边缘/右边缘 之间变化，组件视觉位置不跳
  await lite.locator('.tabs__btn[data-tab="layout"]').click();
  const titleRectBefore = await liteFrame.evaluate(() => {
    const r = document.querySelector('.pure__slot[data-ls-comp="title"]').getBoundingClientRect();
    return { x: r.x, y: r.y };
  });
  // 对齐选项顺序：居中(0) / 左对齐(1) / 右对齐(2)
  await lite.locator('.tab-panel[data-tab="layout"] .seg__btn').nth(1).click();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.align === 'left' && p.posTitleX < 900;
  }, { timeout: 5000, label: '切换为左对齐并按左边缘换算 X' });
  await waitFor(async () => {
    try {
      const r = await liteFrame.evaluate(() => {
        const b = document.querySelector('.pure__slot[data-ls-comp="title"]').getBoundingClientRect();
        return { x: b.x, y: b.y };
      });
      return Math.abs(r.x - titleRectBefore.x) < 2.5 && Math.abs(r.y - titleRectBefore.y) < 2.5;
    } catch { return false; }
  }, { timeout: 5000, label: '左对齐后标题视觉位置不跳' });
  await lite.locator('.tab-panel[data-tab="layout"] .seg__btn').nth(0).click();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.align === 'center' && Math.abs(p.posTitleX - 900) <= 2;
  }, { timeout: 5000, label: '切回居中并恢复 X 基准' });
  step('切换文字对齐时自动换算 X，组件视觉位置保持不跳');

  await lite.locator('.tabs__btn[data-tab="layout"]').click();
  await lite.locator('#stagePreset1920').click();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.stageWidth === 1920 && p.stageHeight === 1080 && p.fontSize === 76
      && p.posTitleX === 675 && p.posCurrentY === 861 && p.posProgressY === 960;
  }, { timeout: 6000, label: '舞台像素预设 1920×1080 并等比缩放字号/坐标' });
  await lite.locator('#stagePreset2560').click();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.stageWidth === 2560 && p.stageHeight === 1440 && p.fontSize === 101
      && p.posTitleX === 900 && p.posCurrentY === 1148 && p.posProgressY === 1280;
  }, { timeout: 6000, label: '舞台像素预设 2560×1440 并等比缩放回原值' });
  await waitFor(async () => {
    try {
      return (await liteFrame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--stageWidth').trim())) === '2560px';
    } catch { return false; }
  }, { label: 'overlay 应用舞台像素 2560×1440' });
  await lite.locator('#resetPositionsBtn').click();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.posTitleX === 1280 && p.posCurrentY === 1148;
  }, { timeout: 5000, label: '预设测试后复位位置' });
  step('舞台像素预设 1920×1080 / 2560×1440：字号与像素坐标自动等比缩放');

  // 舞台像素宽高可直接手填（不点预设）
  await lite.locator('.tabs__btn[data-tab="layout"]').click();
  await lite.locator('#lite-stageWidth').fill('1920');
  await lite.locator('#lite-stageHeight').fill('1080');
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.stageWidth === 1920 && p.stageHeight === 1080 && p.fontSize === 76
      && p.posTitleX === 960 && p.posTitleY === 708 && p.posCurrentY === 861 && p.posProgressY === 960;
  }, { timeout: 6000, label: '手填舞台宽高 1920×1080 并等比换算' });
  await lite.locator('#lite-stageWidth').fill('2560');
  await lite.locator('#lite-stageHeight').fill('1440');
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.stageWidth === 2560 && p.stageHeight === 1440 && p.fontSize === 101
      && p.posTitleX === 1280 && p.posTitleY === 944 && p.posCurrentY === 1148 && p.posProgressY === 1280;
  }, { timeout: 6000, label: '手填舞台宽高 2560×1440 并换算回原值' });
  step('舞台像素宽高可直接手填，字号与坐标按方向等比换算');

  // 整体位置：手填 X/Y + 在预览里整组拖动
  const layoutRects = async () => liteFrame.evaluate(() => {
    const t = document.querySelector('.pure__slot[data-ls-comp="title"]').getBoundingClientRect();
    const p = document.querySelector('.pure__slot[data-ls-comp="progress"]').getBoundingClientRect();
    const cs = getComputedStyle(document.documentElement);
    const stage = document.getElementById('ls-stage').getBoundingClientRect();
    const pick = (k) => cs.getPropertyValue(k).trim();
    return {
      tx: t.x, ty: t.y, px: p.x, py: p.y,
      stageW: pick('--stageWidth'), stageH: pick('--stageHeight'), stageDisplayW: stage.width,
      titleX: pick('--posTitleX'), titleY: pick('--posTitleY'), progressX: pick('--posProgressX'), progressY: pick('--posProgressY'),
      fontSize: pick('--fontSize'), offsetX: pick('--offsetX'), offsetY: pick('--offsetY'),
    };
  });
  // 等预览真正回到 2560×1440 + 默认位置/字号，再记录基线（避免手填后 overlay 尚未应用完）
  await waitFor(async () => {
    try {
      return await liteFrame.evaluate(() => {
        const cs = getComputedStyle(document.documentElement);
        const st = document.getElementById('ls-stage');
        const g = (k) => cs.getPropertyValue(k).trim();
        return g('--stageWidth') === '2560px' && g('--stageHeight') === '1440px'
          && g('--fontSize') === '101px' && g('--posTitleX') === '1280px' && g('--posTitleY') === '944px'
          && g('--posProgressX') === '1280px' && g('--posProgressY') === '1280px'
          && g('--offsetX') === '0px' && g('--offsetY') === '0px'
          && st.style.width === '2560px' && st.style.height === '1440px';
      });
    } catch { return false; }
  }, { timeout: 6000, label: '手填舞台宽高后 overlay 完全回到 2560×1440 默认布局' });
  await sleep(180);
  const rectBeforeOffset = await layoutRects();
  await lite.locator('#lite-offsetX-num').fill('160');
  await lite.locator('#lite-offsetY-num').fill('-40');
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.offsetX === 160 && p.offsetY === -40 && p.posTitleX === 1280;
  }, { timeout: 5000, label: '手填整体位置 X/Y 保存' });
  let offsetCheckOk = false;
  let lastOffsetCheck = null;
  for (let i = 0; i < 50 && !offsetCheckOk; i++) {
    try {
      const r = await layoutRects();
      const d = await lite.evaluate(() => {
        const f = document.querySelector('#preview');
        const fr = f.getBoundingClientRect();
        const win = f.contentWindow;
        const doc = f.contentDocument;
        const sr = doc.getElementById('ls-stage').getBoundingClientRect();
        const kx = fr.width / win.innerWidth;
        const ky = fr.height / win.innerHeight;
        const cs = win.getComputedStyle(doc.documentElement);
        return {
          dx: (160 / 2560) * sr.width * kx,
          dy: (-40 / 1440) * sr.height * ky,
          srW: sr.width, srH: sr.height, kx, ky,
          offsetX: cs.getPropertyValue('--offsetX').trim(),
          offsetY: cs.getPropertyValue('--offsetY').trim(),
        };
      });
      lastOffsetCheck = { r, d, before: rectBeforeOffset };
      offsetCheckOk = r.offsetX === '160px' && r.offsetY === '-40px'
        && r.titleX === '1280px' && r.stageW === '2560px'
        && Math.abs((r.tx - rectBeforeOffset.tx) - d.dx) < 3
        && Math.abs((r.ty - rectBeforeOffset.ty) - d.dy) < 3;
    } catch (err) {
      lastOffsetCheck = { error: String(err && err.message || err) };
    }
    if (!offsetCheckOk) await sleep(100);
  }
  if (!offsetCheckOk) throw new Error(`整体位置让所有组件同步偏移失败：${JSON.stringify(lastOffsetCheck)}`);

  await lite.locator('#groupDragBtn').click();
  if ((await lite.locator('#groupDragBtn').getAttribute('aria-checked')) !== 'true') {
    throw new Error('整体拖动开关未打开');
  }
  const groupMap = await lite.evaluate(() => {
    const f = document.querySelector('#preview');
    const fr = f.getBoundingClientRect();
    const win = f.contentWindow;
    const doc = f.contentDocument;
    const sr = doc.getElementById('ls-stage').getBoundingClientRect();
    const kx = fr.width / win.innerWidth;
    const ky = fr.height / win.innerHeight;
    return {
      x: fr.left + (sr.left + sr.width * 0.5) * kx,
      y: fr.top + (sr.top + sr.height * 0.25) * ky,
    };
  });
  const rectBeforeGroupDrag = await layoutRects();
  await lite.mouse.move(groupMap.x, groupMap.y);
  await lite.mouse.down();
  await lite.mouse.move(groupMap.x + 50, groupMap.y + 25, { steps: 5 });
  const midGroupRect = await layoutRects();
  if (Math.abs(midGroupRect.tx - rectBeforeGroupDrag.tx) < 3 || Math.abs(midGroupRect.ty - rectBeforeGroupDrag.ty) < 3) {
    throw new Error('整体拖动过程中预览未实时移动');
  }
  await lite.mouse.up();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.offsetX !== 160 || p.offsetY !== -40;
  }, { timeout: 5000, label: '整体拖动后保存整体位置' });
  const afterGroupDrag = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
  if (afterGroupDrag.posTitleX !== 1280 || afterGroupDrag.posCurrentX !== 1280) {
    throw new Error('整体拖动不应改写单个组件坐标');
  }
  await lite.locator('#groupDragBtn').click();
  await lite.locator('#resetPositionsBtn').click();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.offsetX === 0 && p.offsetY === 0 && p.posTitleX === 1280 && p.posCurrentY === 1148;
  }, { timeout: 5000, label: '恢复默认位置（含整体位置归零）' });
  step('整体位置：可手填 X/Y、可在预览里整组拖动，恢复默认时一并归零');

  // 字号 slider
  await lite.evaluate(() => {
    const el = document.querySelector('#lite-fontSize');
    el.value = '84';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await waitFor(async () => {
    const b = await api('GET', '/api/bootstrap');
    return b.skins.find((s) => s.id === 'pure').settings.params.fontSize === 84;
  }, { label: '极简页字号保存' });
  await waitFor(async () => {
    try {
      return (await liteFrame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--fontSize').trim())) === '84px';
    } catch { return false; }
  }, { label: '纯歌词字号实时生效' });

  // 滑杆旁的数字框：可直接手填像素值，输入时预览立即更新
  await lite.locator('.tabs__btn[data-tab="lyrics"]').click();
  await lite.locator('#lite-fontSize-num').fill('90');
  await waitFor(async () => {
    try {
      return (await liteFrame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--fontSize').trim())) === '90px';
    } catch { return false; }
  }, { label: '手填字号后预览立即更新' });
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.fontSize === 90, {
    timeout: 5000,
    label: '手填字号保存',
  });
  step('字号 / 进度条宽度 / 底衬浓度等滑杆旁数字框可直接手填，预览实时生效');

  // 每个数值字段标题栏的 ↺：只把该字段恢复默认值
  await lite.locator('#reset-fontSize').click();
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.fontSize === 101, {
    timeout: 5000,
    label: '字号 ↺ 恢复默认 101',
  });
  await waitFor(async () => {
    try {
      return (await liteFrame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--fontSize').trim())) === '101px';
    } catch { return false; }
  }, { label: '恢复默认字号后预览生效' });
  if ((await lite.locator('#lite-fontSize-num').inputValue()) !== '101') throw new Error('字号恢复默认后数字框未同步');
  await lite.locator('.tabs__btn[data-tab="title"]').click();
  await lite.locator('#lite-posTitleX-num').fill('700');
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.posTitleX === 700, {
    timeout: 5000,
    label: '标题 X 手填 700',
  });
  await lite.locator('#reset-posTitleX').click();
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.posTitleX === 1280, {
    timeout: 5000,
    label: '标题 X ↺ 恢复默认 1280',
  });
  await waitFor(async () => {
    try {
      return (await liteFrame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--posTitleX').trim())) === '1280px';
    } catch { return false; }
  }, { label: '恢复默认标题 X 后预览生效' });
  if ((await lite.locator('#lite-posTitleX-num').inputValue()) !== '1280') throw new Error('标题 X 恢复默认后数字框未同步');
  step('每个数值字段都能单独点 ↺ 恢复默认：字号、X/Y、舞台像素、整体位置等');

  // 颜色字段也能单独 ↺ 恢复默认（极简页）
  await lite.evaluate(() => {
    const el = document.querySelector('#lite-titleColor');
    el.value = '#ff0000';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.titleColor === '#ff0000', {
    timeout: 5000,
    label: '极简页标题颜色改为 #ff0000',
  });
  await waitFor(async () => {
    try {
      return (await liteFrame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--titleColor').trim().toLowerCase())) === '#ff0000';
    } catch { return false; }
  }, { label: '标题颜色实时预览' });
  await lite.locator('#reset-titleColor').click();
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.titleColor === '#f7f3e8', {
    timeout: 5000,
    label: '标题颜色 ↺ 恢复默认 #f7f3e8',
  });
  await waitFor(async () => {
    try {
      return (await liteFrame.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--titleColor').trim().toLowerCase())) === '#f7f3e8';
    } catch { return false; }
  }, { label: '恢复默认标题颜色后预览生效' });
  if ((await lite.locator('#lite-titleColor').inputValue()).toLowerCase() !== '#f7f3e8') throw new Error('标题颜色恢复默认后颜色选择器未同步');
  step('颜色字段也能单独点 ↺ 恢复默认：标题颜色回到 #F7F3E8，预览立即生效');

  // 默认位置按当前对齐方式：左对齐 → 左边缘（187），居中 → 中心（1280）
  await lite.locator('.tabs__btn[data-tab="layout"]').click();
  await lite.locator('.tab-panel[data-tab="layout"] .seg__btn').nth(1).click();
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.align === 'left', {
    timeout: 5000,
    label: '切到左对齐',
  });
  await lite.locator('#resetPositionsBtn').click();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.posTitleX === 187 && p.posArtistX === 187 && p.posCurrentX === 187 && p.posTranslationX === 187 && p.posProgressX === 187
      && p.posTitleY === 944 && p.posCurrentY === 1148 && p.posProgressY === 1280 && p.offsetX === 0 && p.offsetY === 0;
  }, { timeout: 5000, label: '左对齐恢复默认位置回到左边缘 X=187' });
  await waitFor(async () => {
    try {
      const r = await liteFrame.evaluate(() => {
        const t = document.querySelector('.pure__slot[data-ls-comp="title"]').getBoundingClientRect();
        const st = document.getElementById('ls-stage').getBoundingClientRect();
        return { dx: t.left - st.left, expected: (187 / 2560) * st.width };
      });
      return Math.abs(r.dx - r.expected) < 2.5;
    } catch { return false; }
  }, { timeout: 5000, label: '左对齐标题视觉上位于左边缘 187px' });
  await lite.locator('.tabs__btn[data-tab="title"]').click();
  await lite.locator('#lite-posTitleX-num').fill('600');
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.posTitleX === 600, {
    timeout: 5000,
    label: '左对齐时把标题 X 改成 600',
  });
  await lite.locator('#reset-posTitleX').click();
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.posTitleX === 187, {
    timeout: 5000,
    label: '左对齐时单字段 ↺ 也回到左边缘 187',
  });
  await lite.locator('.tabs__btn[data-tab="layout"]').click();
  await lite.locator('.tab-panel[data-tab="layout"] .seg__btn').nth(0).click();
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.align === 'center', {
    timeout: 5000,
    label: '切回居中',
  });
  await lite.locator('#resetPositionsBtn').click();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.posTitleX === 1280 && p.posCurrentX === 1280 && p.posProgressX === 1280;
  }, { timeout: 5000, label: '居中恢复默认位置回到中心 1280' });
  step('默认位置按对齐方式：左对齐 ↺ 回左边缘 X=187，居中回中心 X=1280');

  // 翻译开关（纯歌词默认只显示当前歌词，翻译默认关闭）
  await lite.locator('.tabs__btn[data-tab="translation"]').click();
  await lite.locator('#lite-showTranslation').waitFor({ state: 'visible', timeout: 3000 });
  const initialTranslationHidden = await liteFrame.evaluate(() => getComputedStyle(document.querySelector('.pure__translation')).display === 'none');
  if (!initialTranslationHidden) throw new Error('纯歌词默认不应显示翻译');
  await lite.locator('#lite-showTranslation').click();
  await waitFor(async () => {
    const b = await api('GET', '/api/bootstrap');
    return b.skins.find((s) => s.id === 'pure').settings.params.showTranslation === true;
  }, { label: '极简页打开翻译' });
  await waitFor(async () => {
    try {
      return await liteFrame.evaluate(() => getComputedStyle(document.querySelector('.pure__translation')).display !== 'none');
    } catch { return false; }
  }, { label: '打开翻译后 overlay 显示译文' });
  await lite.locator('#lite-showTranslation').click();
  await waitFor(async () => {
    const b = await api('GET', '/api/bootstrap');
    return b.skins.find((s) => s.id === 'pure').settings.params.showTranslation === false;
  }, { label: '极简页关闭翻译' });
  const transHidden = await liteFrame.evaluate(() => getComputedStyle(document.querySelector('.pure__translation')).display === 'none');
  if (!transHidden) throw new Error('关闭翻译后纯歌词翻译仍显示');
  step('极简页默认只显示歌词；字号与翻译开关实时同步 overlay 并落盘');

  // 自定义字体：上传 → 应用 → 删除并回退
  await lite.locator('.tabs__btn[data-tab="lyrics"]').click();
  await lite.locator('#lite-fontFamily').waitFor({ state: 'visible', timeout: 3000 });
  const fontFilePath = path.join(ROOT, 'public', 'fonts', 'manrope', 'manrope-latin-wght-normal.woff2');
  await lite.locator('#fontFile').setInputFiles(fontFilePath);
  await waitFor(async () => (await api('GET', '/api/fonts')).fonts.length === 1, { timeout: 8000, label: '上传自定义字体' });
  await waitFor(async () => {
    const b = await api('GET', '/api/bootstrap');
    return String(b.skins.find((s) => s.id === 'pure').settings.params.fontFamily || '').includes('LSUser-');
  }, { timeout: 8000, label: '自定义字体应用到歌词' });
  await waitFor(async () => {
    const f = lite.frames().find((fr) => fr.url().includes('/overlay'));
    if (!f) return false;
    try {
      return await f.evaluate(() => (
        document.documentElement.getAttribute('data-live') === 'true' &&
        getComputedStyle(document.documentElement).getPropertyValue('--fontFamily').includes('LSUser-')
      ));
    } catch { return false; }
  }, { timeout: 12000, label: 'overlay 使用自定义字体' });
  const fontTrayVisible = await lite.locator('.font-chip__remove').first().isVisible();
  if (!fontTrayVisible) throw new Error('上传后未显示自定义字体管理项');
  await lite.locator('.font-chip__remove').first().click();
  await waitFor(async () => (await api('GET', '/api/fonts')).fonts.length === 0, { timeout: 8000, label: '删除自定义字体' });
  await waitFor(async () => {
    const b = await api('GET', '/api/bootstrap');
    return !String(b.skins.find((s) => s.id === 'pure').settings.params.fontFamily || '').includes('LSUser-');
  }, { timeout: 8000, label: '删除字体后回退默认字体' });
  await waitFor(async () => {
    const f = lite.frames().find((fr) => fr.url().includes('/overlay'));
    if (!f) return false;
    try {
      return await f.evaluate(() => (
        document.documentElement.getAttribute('data-live') === 'true' &&
        !getComputedStyle(document.documentElement).getPropertyValue('--fontFamily').includes('LSUser-')
      ));
    } catch { return false; }
  }, { timeout: 12000, label: 'overlay 恢复默认字体' });
  step('极简页上传本地字体 → 应用到歌词 → 删除并回退，overlay 自动重载');

  // 暂停 / 继续
  await lite.locator('#demoBtn').click();
  await waitFor(async () => (await state()).nowPlaying.status === 'paused', { label: '极简页暂停演示' });
  await waitFor(async () => (await lite.locator('#demoBtn').textContent()) === '继续播放', { label: '极简页继续按钮' });
  const pausedPure = await waitFor(async () => {
    const f = lite.frames().find((fr) => fr.url().includes('/overlay'));
    if (!f) return false;
    try {
      const info = await f.evaluate(() => {
        const root = document.documentElement;
        const vis = {};
        for (const name of ['title', 'artist', 'current', 'progress']) {
          const el = document.querySelector(`.pure__slot--${name}`);
          vis[name] = el ? getComputedStyle(el).visibility : 'missing';
        }
        return {
          placeholder: root.getAttribute('data-placeholder'),
          hasTrack: root.getAttribute('data-has-track'),
          status: root.getAttribute('data-status'),
          current: document.querySelector('[data-lyric="current"]')?.textContent || '',
          vis,
        };
      });
      return info.hasTrack === 'true' && info.current.trim() && info.vis.title === 'visible' && info.vis.current === 'visible' ? info : false;
    } catch { return false; }
  }, { timeout: 8000, label: '纯歌词暂停后仍显示标题/歌词/进度' });
  if (pausedPure.placeholder === 'no-track') throw new Error(`纯歌词暂停后不应回落到 no-track：${JSON.stringify(pausedPure)}`);
  if (pausedPure.status !== 'paused') throw new Error(`纯歌词暂停状态异常：${JSON.stringify(pausedPure)}`);
  for (const name of ['title', 'artist', 'current', 'progress']) {
    if (pausedPure.vis[name] !== 'visible') throw new Error(`纯歌词暂停后 ${name} 不可见：${JSON.stringify(pausedPure)}`);
  }
  await lite.locator('#demoBtn').click();
  await waitFor(async () => (await state()).nowPlaying.status === 'playing', { label: '极简页继续演示' });
  step('极简页暂停 / 继续演示，暂停时纯歌词标题/歌词/进度保持显示');

  // 复制 OBS 地址
  await lite.locator('#copyBtn').click();
  await waitFor(async () => (await lite.locator('#copyLabel').textContent()).includes('已复制'), { timeout: 3000, label: '极简页复制反馈' });
  const advHref = await lite.locator('.top__link[href="/admin/#/stage"]').getAttribute('href');
  if (advHref !== '/admin/#/stage') throw new Error('极简页高级控制台入口异常');
  step('极简页复制 OBS 地址，并保留高级控制台入口');

  // 关于页：极简页 / 高级控制台都有入口；内容含版本与 GitHub 仓库链接
  if ((await lite.locator('a[href="/about/"]').count()) < 1) throw new Error('极简页缺少关于入口');
  if ((await page.locator('a[href="/about/"]').count()) < 1) throw new Error('高级控制台缺少关于入口');
  const aboutPage = await context.newPage();
  const aboutErrors = [];
  aboutPage.on('pageerror', (e) => aboutErrors.push(`pageerror: ${e.message}`));
  aboutPage.on('console', (m) => { if (m.type() === 'error') aboutErrors.push(`console: ${m.text()}`); });
  await aboutPage.goto(base + '/about/', { waitUntil: 'domcontentloaded' });
  await aboutPage.waitForFunction(() => document.getElementById('appVersion')?.textContent?.trim() === '1.0.1', null, { timeout: 8000 });
  const aboutInfo = await aboutPage.evaluate(() => ({
    title: document.title,
    github: Boolean(document.querySelector('a[href="https://github.com/Harrot114514/LyricStage"]')),
    issues: Boolean(document.querySelector('a[href="https://github.com/Harrot114514/LyricStage/issues"]')),
    liteLink: Boolean(document.querySelector('a[href="/"], a[href="/lite/"]')),
    adminLink: Boolean(document.querySelector('a[href^="/admin/"]')),
    version: document.getElementById('appVersion')?.textContent?.trim() || '',
  }));
    if (!aboutInfo.title.includes('关于') || !aboutInfo.github || !aboutInfo.issues || !aboutInfo.liteLink || !aboutInfo.adminLink || aboutInfo.version !== '1.0.1') {
    throw new Error(`关于页内容异常：${JSON.stringify(aboutInfo)}`);
  }
  const aboutRelevantErrors = aboutErrors.filter((e) => !/favicon|Failed to load resource: the server responded with a status of 404/i.test(e));
  if (aboutRelevantErrors.length) throw new Error(`关于页脚本错误：${aboutRelevantErrors.join(' | ')}`);
  await aboutPage.close();
  step('关于页：版本、GitHub 仓库/问题反馈链接与返回入口正常，极简页与高级控制台均有入口');

  // ── 高级控制台「外观」页：与极简页同一套能力（纯歌词） ────────────────
  await page.goto(base + '/admin/#/appearance', { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.preview-dragbar').waitFor({ timeout: 12000 });
  const adminFrame = () => page.frames().find((fr) => fr.url().includes('/overlay'));
  await waitFor(async () => {
    try {
      const f = adminFrame();
      if (!f) return false;
      return await f.evaluate(() => (
        document.documentElement.getAttribute('data-skin') === 'pure' &&
        document.documentElement.getAttribute('data-has-track') === 'true' &&
        document.querySelector('[data-lyric="current"]')?.textContent?.trim().length > 0
      ));
    } catch { return false; }
  }, { timeout: 15000, label: '高级控制台外观页预览就绪（纯歌词）' });
  const adminUi = await page.evaluate(() => ({
    res: document.querySelector('.monitor__res')?.textContent?.trim() || '',
    nums: document.querySelectorAll('.param-num').length,
    resets: document.querySelectorAll('.param-reset').length,
    posType: document.getElementById('ap-posCurrentX')?.type || '',
    posNumType: document.getElementById('ap-posCurrentX-num')?.type || '',
    offsetType: document.getElementById('ap-offsetX')?.type || '',
    stageType: document.getElementById('ap-stageWidth-num')?.type || '',
    dragbarHidden: Boolean(document.querySelector('.preview-dragbar')?.hidden),
  }));
  if (adminUi.dragbarHidden) throw new Error('高级控制台没有显示拖动工具条');
  if (adminUi.res !== '舞台 2560 × 1440') throw new Error(`高级控制台舞台分辨率显示异常：${adminUi.res}`);
  if (adminUi.nums < 20 || adminUi.resets < 20) throw new Error(`高级控制台数值手填/↺ 数量不足：${JSON.stringify(adminUi)}`);
  if (adminUi.posType !== 'range' || adminUi.posNumType !== 'number' || adminUi.offsetType !== 'range' || adminUi.stageType !== 'number') {
    throw new Error(`高级控制台字段类型异常：${JSON.stringify(adminUi)}`);
  }
  step('高级控制台外观页（纯歌词）：舞台分辨率、数值手填框、单字段 ↺、位置滑杆齐备');

  await page.locator('#ap-fontSize-num').fill('90');
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.fontSize === 90, {
    timeout: 6000,
    label: '高级控制台手填字号保存',
  });
  await waitFor(async () => {
    try {
      return (await adminFrame().evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--fontSize').trim())) === '90px';
    } catch { return false; }
  }, { timeout: 6000, label: '高级控制台手填字号实时预览' });
  await page.locator('.param-reset[data-reset="fontSize"]').click();
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.fontSize === 101, {
    timeout: 6000,
    label: '高级控制台 ↺ 恢复默认字号 101',
  });
  step('高级控制台：字号等数值可直接手填并实时预览，单字段 ↺ 恢复默认');

  await page.locator('.param-field', { hasText: '文字对齐' }).locator('.seg__btn[data-value="left"]').click();
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.align === 'left', {
    timeout: 6000,
    label: '高级控制台切到左对齐',
  });
  await page.locator('.preview-dragbar__reset').click();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.posTitleX === 187 && p.posCurrentX === 187 && p.posProgressX === 187 && p.offsetX === 0;
  }, { timeout: 6000, label: '高级控制台左对齐恢复默认位置（X=187）' });
  await page.locator('#ap-posTitleX-num').fill('600');
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.posTitleX === 600, {
    timeout: 6000,
    label: '高级控制台手填标题 X=600',
  });
  await page.locator('.param-reset[data-reset="posTitleX"]').click();
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.posTitleX === 187, {
    timeout: 6000,
    label: '高级控制台左对齐单字段 ↺ 回左边缘 187',
  });
  step('高级控制台：左对齐时恢复默认位置 / 单字段 ↺ 都回左边缘（X=187）');

  const adminDragMap = await page.evaluate(() => {
    const f = document.querySelector('.preview-card iframe');
    const fr = f.getBoundingClientRect();
    const win = f.contentWindow;
    const doc = f.contentDocument;
    const sr = doc.getElementById('ls-stage').getBoundingClientRect();
    const r = doc.querySelector('.pure__slot[data-ls-comp="current"]').getBoundingClientRect();
    const kx = fr.width / win.innerWidth;
    const ky = fr.height / win.innerHeight;
    return {
      x: fr.left + (r.left + r.width / 2) * kx,
      y: fr.top + (r.top + r.height / 2) * ky,
      kx, ky, slotX: r.left, slotY: r.top,
      stageWpx: sr.width * kx, stageHpx: sr.height * ky,
    };
  });
  const beforeAdminDrag = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
  await page.mouse.move(adminDragMap.x, adminDragMap.y);
  await page.mouse.down();
  await page.mouse.move(adminDragMap.x + 30, adminDragMap.y + 15, { steps: 5 });
  const midAdminDrag = await adminFrame().evaluate(() => {
    const r = document.querySelector('.pure__slot[data-ls-comp="current"]').getBoundingClientRect();
    return { x: r.left, y: r.top };
  });
  if (Math.abs(midAdminDrag.x - (adminDragMap.slotX + 30 / adminDragMap.kx)) > 3
    || Math.abs(midAdminDrag.y - (adminDragMap.slotY + 15 / adminDragMap.ky)) > 3) {
    throw new Error(`高级控制台拖动过程中预览未实时跟随：${JSON.stringify(midAdminDrag)}`);
  }
  await page.mouse.up();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.posCurrentX !== beforeAdminDrag.posCurrentX || p.posCurrentY !== beforeAdminDrag.posCurrentY;
  }, { timeout: 6000, label: '高级控制台拖动后保存位置' });
  const afterAdminDrag = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
  const expAdminX = Math.round(beforeAdminDrag.posCurrentX + (30 / adminDragMap.stageWpx) * beforeAdminDrag.stageWidth);
  const expAdminY = Math.round(beforeAdminDrag.posCurrentY + (15 / adminDragMap.stageHpx) * beforeAdminDrag.stageHeight);
  if (Math.abs(afterAdminDrag.posCurrentX - expAdminX) > 3 || Math.abs(afterAdminDrag.posCurrentY - expAdminY) > 3) {
    throw new Error(`高级控制台拖动换算偏差：${afterAdminDrag.posCurrentX},${afterAdminDrag.posCurrentY} 期望 ${expAdminX},${expAdminY}`);
  }

  await page.locator('.preview-dragbar__toggle').click();
  if ((await page.locator('.preview-dragbar__toggle').getAttribute('aria-pressed')) !== 'true') throw new Error('高级控制台整体拖动开关未打开');
  const adminGroupMap = await page.evaluate(() => {
    const f = document.querySelector('.preview-card iframe');
    const fr = f.getBoundingClientRect();
    const win = f.contentWindow;
    const doc = f.contentDocument;
    const sr = doc.getElementById('ls-stage').getBoundingClientRect();
    const kx = fr.width / win.innerWidth;
    const ky = fr.height / win.innerHeight;
    return { x: fr.left + (sr.left + sr.width * 0.5) * kx, y: fr.top + (sr.top + sr.height * 0.25) * ky };
  });
  const beforeAdminGroup = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
  await page.mouse.move(adminGroupMap.x, adminGroupMap.y);
  await page.mouse.down();
  await page.mouse.move(adminGroupMap.x + 24, adminGroupMap.y + 12, { steps: 4 });
  await page.mouse.up();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.offsetX !== beforeAdminGroup.offsetX || p.offsetY !== beforeAdminGroup.offsetY;
  }, { timeout: 6000, label: '高级控制台整体拖动后保存整体位置' });
  const afterAdminGroup = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
  if (afterAdminGroup.posCurrentX !== afterAdminDrag.posCurrentX || afterAdminGroup.posTitleX !== 187) {
    throw new Error('高级控制台整体拖动不应改写单个组件坐标');
  }
  await page.locator('.preview-dragbar__toggle').click();
  await page.locator('.preview-dragbar__reset').click();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.offsetX === 0 && p.offsetY === 0 && p.posTitleX === 187 && p.posCurrentX === 187;
  }, { timeout: 6000, label: '高级控制台恢复默认位置（含整体位置归零）' });
  step('高级控制台：预览里拖动组件/整体拖动实时预览并保存，恢复默认位置归零');

  await page.locator('#ap-stageWidth-num').fill('1920');
  await page.locator('#ap-stageHeight-num').fill('1080');
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.stageWidth === 1920 && p.stageHeight === 1080 && p.fontSize === 76 && p.posTitleX === 140 && p.posTitleY === 708;
  }, { timeout: 8000, label: '高级控制台手填舞台 1920×1080 并等比换算' });
  await waitFor(async () => {
    try { return (await page.locator('.monitor__res').textContent()).trim() === '舞台 1920 × 1080'; } catch { return false; }
  }, { timeout: 5000, label: '高级控制台分辨率标签同步' });
  await page.locator('.param-reset[data-reset="stageWidth"]').click();
  await page.locator('.param-reset[data-reset="stageHeight"]').click();
  await waitFor(async () => {
    const p = (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params;
    return p.stageWidth === 2560 && p.stageHeight === 1440 && p.fontSize === 101 && p.posTitleX === 187 && p.posTitleY === 944;
  }, { timeout: 8000, label: '高级控制台 ↺ 恢复舞台 2560×1440 并换算回原值' });
  step('高级控制台：舞台宽高手填/↺ 自动等比换算字号与位置，分辨率标签同步');

  // 高级控制台也能上传/删除自定义字体（与极简页一致）
  if ((await page.locator('.font-add').count()) < 3) throw new Error('高级控制台缺少字体上传按钮');
  if ((await page.locator('.custom-fonts').count()) < 1) throw new Error('高级控制台缺少自定义字体区域');
  const adminFontPath = path.join(ROOT, 'public', 'fonts', 'manrope', 'manrope-latin-wght-normal.woff2');
  await page.locator('.font-add[aria-label="为歌词字体添加本地字体"]').click();
  await page.locator('#ap-font-file').setInputFiles(adminFontPath);
  await waitFor(async () => (await api('GET', '/api/fonts')).fonts.length === 1, { timeout: 8000, label: '高级控制台上传自定义字体' });
  await waitFor(async () => String((await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.fontFamily || '').includes('LSUser-'), {
    timeout: 8000,
    label: '高级控制台应用新字体到歌词',
  });
  await waitFor(async () => (await page.locator('.custom-fonts .font-chip').count()) === 1, { timeout: 5000, label: '高级控制台自定义字体列表出现新字体' });
  if ((await page.locator('.custom-fonts').getAttribute('open')) === null) throw new Error('新增字体后自定义字体列表未展开');
  if (!(await page.locator('#ap-fontFamily').inputValue()).includes('LSUser-')) throw new Error('高级控制台字体下拉未选中新字体');
  await page.locator('.custom-fonts .font-chip__remove').first().click();
  await waitFor(async () => (await api('GET', '/api/fonts')).fonts.length === 0, { timeout: 8000, label: '高级控制台删除自定义字体' });
  await waitFor(async () => !String((await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.fontFamily || '').includes('LSUser-'), {
    timeout: 8000,
    label: '删除字体后回退默认字体',
  });
  await waitFor(async () => (await page.locator('.custom-fonts .font-chip').count()) === 0, { timeout: 5000, label: '高级控制台字体列表清空' });
  step('高级控制台：字体下拉旁「＋ 字体」上传并自动应用，自定义字体列表可删除并回退');

  // 颜色字段 ↺ 恢复默认（高级控制台）
  await page.locator('input[aria-label="标题颜色 十六进制颜色"]').fill('#ff0000');
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.titleColor === '#ff0000', {
    timeout: 6000,
    label: '高级控制台标题颜色改为 #ff0000',
  });
  await page.locator('.param-reset[data-reset="titleColor"]').click();
  await waitFor(async () => (await api('GET', '/api/bootstrap')).skins.find((s) => s.id === 'pure').settings.params.titleColor === '#f7f3e8', {
    timeout: 6000,
    label: '高级控制台标题颜色 ↺ 恢复默认 #f7f3e8',
  });
  await waitFor(async () => {
    try {
      return (await adminFrame().evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--titleColor').trim().toLowerCase())) === '#f7f3e8';
    } catch { return false; }
  }, { timeout: 6000, label: '高级控制台恢复默认标题颜色后预览生效' });
  if ((await page.locator('input[aria-label="标题颜色 十六进制颜色"]').inputValue()).toUpperCase() !== '#F7F3E8') {
    throw new Error('高级控制台标题颜色恢复默认后颜色输入框未同步');
  }
  step('高级控制台：颜色字段也有 ↺，一键恢复默认颜色并实时预览');

  const adminRelevantErrors = pageErrors.filter((e) => !/favicon|ERR_ABORTED|Failed to load resource: the server responded with a status of 404/i.test(e));
  if (adminRelevantErrors.length) throw new Error(`高级控制台脚本错误：${adminRelevantErrors.join(' | ')}`);

  const liteRelevantErrors = liteErrors.filter((e) => !/favicon|Failed to load resource: the server responded with a status of 404/i.test(e));
  if (liteRelevantErrors.length) throw new Error(`极简页脚本错误：${liteRelevantErrors.join(' | ')}`);
  await lite.close();
  console.log(`\nE2E 通过：${steps.length} 项步骤全部通过。`);
}

run().catch(async (err) => {
  console.error('\nE2E 失败：', err.message);
  try {
    if (page) await page.screenshot({ path: path.join(SCREEN_DIR, 'e2e-failure.png'), fullPage: false });
  } catch {}
  if (logs) console.error('--- server logs ---\n' + logs.split('\n').slice(-25).join('\n'));
  process.exitCode = 1;
}).finally(async () => {
  try { await browser?.close(); } catch {}
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 1500);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
  try { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

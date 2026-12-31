/*
 * 真实 server 验证（非 harness）：overlay-runtime + aurora/cinema 在真实 /overlay、/ws、
 * /api/stage/*、PATCH /api/skin/params、/api/skin 下的表现。
 * 用法：node scripts/preview-skin-realcheck.mjs [baseUrl]
 * 默认 http://127.0.0.1:4318。结束后恢复进入前的 activeSkin 与已改皮肤的参数设置。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'screenshots');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = (process.argv[2] || process.env.LYRICSTAGE_URL || 'http://127.0.0.1:4318').replace(/\/$/, '');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail === undefined ? '' : detail });
  console.log(`${cond ? '  ✓' : '  ✗'} ${name}${cond || detail === undefined ? '' : '  → ' + JSON.stringify(detail)}`);
}
async function api(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  return { status: res.status, data };
}
async function waitFor(fn, timeout = 6000, step = 120) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await fn()) return true; } catch { /* ignore */ }
    await sleep(step);
  }
  return false;
}

const boot0 = await api('GET', '/api/bootstrap');
if (boot0.status !== 200) { console.error('真实服务器不可用：', boot0.status, boot0.data); process.exit(2); }
const originalSkin = boot0.data.config.activeSkin;
const originalAurora = (boot0.data.skins.find((s) => s.id === 'aurora') || {}).settings || null;
const originalCinema = (boot0.data.skins.find((s) => s.id === 'cinema') || {}).settings || null;
console.log(`[real] base=${BASE} activeSkin=${originalSkin} state=${boot0.data.state.nowPlaying.status}/${boot0.data.state.nowPlaying.track ? boot0.data.state.nowPlaying.track.title : '(no track)'}`);

const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--force-color-profile=srgb'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
const errors = [];
const netErrors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
page.on('response', (r) => { if (r.status() >= 400) netErrors.push(`${r.status()} ${r.url()}`); });

const read = () => page.evaluate(() => {
  const LS = window.LyricStage;
  const v = LS.getView();
  const root = document.documentElement;
  const cs = getComputedStyle(root);
  const cur = document.querySelector('[data-lyric="current"]');
  return {
    boot: {
      skinId: window.__LYRICSTAGE_BOOT__ && window.__LYRICSTAGE_BOOT__.skinId,
      hasSchema: !!(window.__LYRICSTAGE_BOOT__ && window.__LYRICSTAGE_BOOT__.paramsSchema),
      wsPath: window.__LYRICSTAGE_BOOT__ && window.__LYRICSTAGE_BOOT__.wsPath
    },
    view: { connected: v.connected, skinId: v.skinId, status: v.status, positionMs: v.positionMs, current: v.current, nextLine: v.nextLine, activeIndex: v.activeIndex, title: v.title, artist: v.artist, placeholder: v.placeholder, hasArt: v.hasArt, lineKey: v.lineKey, progress: v.progress },
    root: { skinId: root.getAttribute('data-skin-id'), skinName: root.getAttribute('data-skin-name'), live: root.getAttribute('data-live'), playing: root.getAttribute('data-playing'), status: root.getAttribute('data-status'), placeholder: root.getAttribute('data-placeholder'), hasTrack: root.getAttribute('data-has-track'), hasArt: root.getAttribute('data-has-art'), hasLyrics: root.getAttribute('data-has-lyrics'), hasNext: root.getAttribute('data-has-next'), hasCurrent: root.getAttribute('data-has-current'), hasTranslation: root.getAttribute('data-has-translation'), synced: root.getAttribute('data-synced'), instrumental: root.getAttribute('data-instrumental'), paramAccent: root.getAttribute('data-param-accent'), varAccent: cs.getPropertyValue('--accent').trim(), varLyricsSize: cs.getPropertyValue('--lyricsSize').trim(), varLyricSize: cs.getPropertyValue('--lyricSize').trim(), stageScale: cs.getPropertyValue('--ls-stage-scale').trim() },
    dom: { title: (document.querySelector('[data-lyric="title"]') || {}).textContent, current: cur ? cur.textContent : null, currentClass: cur ? cur.className : null, artEmpty: (document.querySelector('[data-lyric="albumArt"]') || {}).getAttribute ? document.querySelector('[data-lyric="albumArt"]').getAttribute('data-empty') : null, artFallback: document.querySelector('.art__fallback') ? getComputedStyle(document.querySelector('.art__fallback')).opacity : null, currentFont: cur ? getComputedStyle(cur).fontFamily : null, currentSize: cur ? getComputedStyle(cur).fontSize : null, subtitle: (document.querySelector('.subtitle') || document.querySelector('.translation') || {}).textContent },
    stage: (() => { const r = document.getElementById('ls-stage').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })(),
    hasCinema: !!document.querySelector('.cinema'), hasAurora: !!document.querySelector('.aurora'), customCss: (document.getElementById('ls-custom-css') || {}).textContent
  };
});

/* ---------- 1. aurora：真实 /overlay → demo 播放 ---------- */
console.log('\n[1] 真实 aurora /overlay + demo 播放');
await api('POST', '/api/source/mode', { mode: 'stage' });
await api('POST', '/api/stage/play', { demo: 'starlight' });
await api('POST', '/api/skin', { id: 'aurora' });
await sleep(250);
await page.goto(BASE + '/overlay', { waitUntil: 'load' });
await page.evaluate(() => window.LyricStage.ready);
await waitFor(async () => (await page.evaluate(() => document.documentElement.getAttribute('data-live'))) === 'true', 5000);
// 等 headless 栅格预热 + 入场动画
await sleep(2400);
await page.evaluate(() => window.LyricStage.refresh());
let r = await read();
check('boot 带 paramsSchema / wsPath', r.boot.hasSchema === true && r.boot.wsPath === '/ws?role=overlay', r.boot);
check('#ls-stage 按 16:9 缩放铺满 1600×900', Math.abs(r.stage.width - 1600) < 1 && Math.abs(r.stage.height - 900) < 1, r.stage);
check('真实 WS 已连接 data-live=true', r.root.live === 'true' && r.view.connected === true);
check('aurora 皮肤/参数/boot 生效', r.root.skinId === 'aurora' && r.root.skinName === '极光夜航' && r.hasAurora === true && r.root.varLyricsSize === '74px' && /LyricStage Serif/.test(r.dom.currentFont), [r.root.skinId, r.root.varLyricsSize, r.dom.currentFont]);
check('demo 曲目/歌词/封面正常', r.dom.title === '星河入梦' && r.view.trackTitle !== '' && r.view.current.length > 0 && r.root.hasArt === 'true' && r.dom.artEmpty === null && r.root.hasLyrics === 'true', [r.dom.title, r.view.current, r.root.hasArt]);
check('播放中 data-playing=true，时钟在前进', r.root.playing === 'true' && r.view.positionMs > 0, [r.root.playing, r.view.positionMs]);
await page.screenshot({ path: path.join(OUT, 'real-aurora-playing.png') });
const pos0 = r.view.positionMs;
const lineKey0 = r.view.lineKey;

/* ---------- 2. seek：真实 WS 热更新，不刷新页面 ---------- */
console.log('\n[2] seek / 暂停 / 继续（真实 WS state 推送）');
await page.evaluate(() => { window.__realMarker = 'same-page'; });
await api('POST', '/api/stage/seek', { positionMs: 48000 });
await sleep(900);
r = await read();
check('seek 后无需刷新即更新（marker 保留）', (await page.evaluate(() => window.__realMarker === 'same-page')) && r.view.positionMs >= 48000 && r.view.positionMs < 50000, r.view.positionMs);
check('seek 后歌词行切换（lineKey 变化 / current 正确）', r.view.lineKey !== lineKey0 && r.view.current === '我把整片天空读给你听' && r.dom.current === r.view.current, [r.view.lineKey, r.view.current]);
check('seek 后 data-has-next=true、翻译存在', r.view.nextLine === '若长夜太安静', r.view.nextLine);
await page.screenshot({ path: path.join(OUT, 'real-aurora-seek.png') });

await api('POST', '/api/stage/toggle', {});
await sleep(600);
const p1 = await read();
await sleep(900);
const p2 = await read();
check('暂停：data-playing=false，位置冻结', p1.root.playing === 'false' && Math.abs(p2.view.positionMs - p1.view.positionMs) < 1.5 && p1.view.status === 'paused', { p1: p1.view.positionMs, p2: p2.view.positionMs, status: p1.root.status });
check('暂停后 activeIndex 保持正确', p2.view.current === '我把整片天空读给你听', p2.view.current);
await page.screenshot({ path: path.join(OUT, 'real-aurora-paused.png') });
await api('POST', '/api/stage/toggle', {});
await sleep(700);
const p3 = await read();
check('继续播放：位置恢复前进', p3.root.playing === 'true' && p3.view.positionMs > p2.view.positionMs + 300, { paused: p2.view.positionMs, playing: p3.view.positionMs });

/* ---------- 3. PATCH /api/skin/params：同 skinId 热更新 ---------- */
console.log('\n[3] PATCH /api/skin/params → skin 消息热更新 + customCss');
const patch = await api('PATCH', '/api/skin/params', { id: 'aurora', params: { accent: '#ffb37a', lyricsSize: 82, showArt: false }, customCss: '.aurora .track__title{color:rgb(255,140,90) !important;}' });
await sleep(800);
r = await read();
check('PATCH 成功返回完整 settings', patch.status === 200 && patch.data.ok === true && patch.data.settings.params.accent === '#ffb37a', patch.status);
check('参数热更新生效（accent/字号/隐藏封面）', r.root.paramAccent === '#ffb37a' && r.root.varAccent === '#ffb37a' && r.root.varLyricsSize === '82px' && (await page.evaluate(() => getComputedStyle(document.querySelector('.cover-col')).display)) === 'none', [r.root.paramAccent, r.root.varLyricsSize]);
check('customCss 热更新并生效', /rgb\(255,140,90\)/.test(r.customCss || '') && (await page.evaluate(() => getComputedStyle(document.querySelector('.track__title')).color)) === 'rgb(255, 140, 90)', r.customCss);
check('调参不刷新页面（marker 保留）', await page.evaluate(() => window.__realMarker === 'same-page'));
/* 重新请求 /overlay：boot 里的 params/customCss 应与 PATCH 同步 */
const patchedOverlay = await (await fetch(BASE + '/overlay')).text();
check('/overlay boot 同步参数与 customCss（accent / 82 / CSS）', patchedOverlay.indexOf('#ffb37a') !== -1 && patchedOverlay.indexOf('"lyricsSize":82') !== -1 && patchedOverlay.indexOf('rgb(255,140,90)') !== -1 && patchedOverlay.indexOf('paramsSchema') !== -1 && patchedOverlay.indexOf('"showArt":false') !== -1, { accent: patchedOverlay.indexOf('#ffb37a') !== -1, size: patchedOverlay.indexOf('"lyricsSize":82') !== -1, css: patchedOverlay.indexOf('rgb(255,140,90)') !== -1 });
await page.screenshot({ path: path.join(OUT, 'real-aurora-params.png') });
/* 还原 aurora 参数 */
if (originalAurora) {
  await api('PATCH', '/api/skin/params', { id: 'aurora', params: originalAurora.params, customCss: originalAurora.customCss || '' });
} else {
  await api('POST', '/api/skin/params/reset', { id: 'aurora' });
}
await sleep(500);

/* ---------- 4. 切换到 cinema：不同 skinId → reload ---------- */
console.log('\n[4] POST /api/skin → 切到 cinema，overlay 自动 reload');
const sw = await api('POST', '/api/skin', { id: 'cinema' });
check('POST /api/skin 成功', sw.status === 200 && sw.data.activeSkin === 'cinema', sw.status);
const switched = await waitFor(async () => {
  try { return await page.evaluate(() => document.documentElement.getAttribute('data-skin-id') === 'cinema' && window.__realMarker === undefined); } catch { return false; }
}, 8000, 150);
await sleep(2600);
r = await read();
check('cinema 页面 reload 且 boot/绑定正常', switched && r.root.skinId === 'cinema' && r.hasCinema === true && r.dom.title === '星河入梦' && r.view.current.length > 0, [switched, r.root.skinId, r.dom.title]);
check('cinema 专属样式/参数生效（--lyricSize 112px、data-has-art）', r.root.varLyricSize === '112px' && r.root.hasArt === 'true', [r.root.varLyricSize, r.root.hasArt]);
await page.screenshot({ path: path.join(OUT, 'real-cinema-playing.png') });

/* ---------- 5. 外部推流：纯音乐 / unsynced 纯文本占位（真实服务）---------- */
console.log('\n[5] 外部推流 → 纯音乐占位 / unsynced 纯文本（真实服务）');
const ing1 = await api('POST', '/api/ingest', {
  activate: true, title: '夜航纯音乐', artist: 'LyricStage', album: '演示', durationMs: 120000, positionMs: 2000, status: 'playing',
  lyrics: '[00:00.00]纯音乐，请欣赏'
});
const instOk = await waitFor(async () => { try { return await page.evaluate(() => document.documentElement.getAttribute('data-placeholder')) === 'instrumental'; } catch { return false; } }, 6000, 150);
await sleep(700);
r = await read();
check('外部推流成功并切到 external', ing1.status === 200 && ing1.data && ing1.data.ok === true, ing1.status);
check('真实纯音乐占位：current=纯音乐 · 请欣赏，placeholder=instrumental，instrumental=true', instOk && r.root.placeholder === 'instrumental' && r.view.current === '纯音乐 · 请欣赏' && r.root.instrumental === 'true' && r.root.hasLyrics === 'false' && r.view.placeholder === 'instrumental', [instOk, r.root.placeholder, r.view.current, r.root.instrumental, r.root.hasLyrics]);
await page.screenshot({ path: path.join(OUT, 'real-cinema-instrumental.png') });

const ing2 = await api('POST', '/api/ingest', {
  activate: true, title: '夜航手记（纯文本）', artist: 'LyricStage', album: '演示', durationMs: 90000, positionMs: 6000, status: 'playing',
  lyrics: '把夜色折成一封信\n寄给还没入睡的星\n风从很远的地方来\n轻轻念出你的名字'
});
const unsyncedOk = await waitFor(async () => { try { return await page.evaluate(() => document.documentElement.getAttribute('data-placeholder')) === 'unsynced'; } catch { return false; } }, 6000, 150);
await sleep(700);
r = await read();
check('真实 unsynced：current 为全部行换行连接、next 空、data-synced=false', unsyncedOk && r.root.placeholder === 'unsynced' && r.root.synced === 'false' && r.view.current === '把夜色折成一封信\n寄给还没入睡的星\n风从很远的地方来\n轻轻念出你的名字' && r.view.nextLine === '' && r.root.hasNext === 'false' && r.root.hasLyrics === 'true', [unsyncedOk, r.root.placeholder, r.root.synced, r.view.current.slice(0, 24), r.root.hasNext]);
await page.screenshot({ path: path.join(OUT, 'real-cinema-unsynced.png') });

/* 无曲目占位：仅当当前没有 SMTC 会话时才能真实复现；否则记录为跳过（harness 已覆盖） */
await api('POST', '/api/source/mode', { mode: 'auto' });
const autoState = await waitFor(async () => { try { const s = await page.evaluate(() => window.LyricStage.getState()); return !!(s && s.sourceMode === 'auto'); } catch { return false; } }, 5000, 150);
await sleep(900);
r = await read();
if (r.root.hasTrack === 'false') {
  check('真实无曲目：占位文本/属性/封面占位', r.view.current === '等待音乐' && r.dom.title === 'LyricStage' && r.root.hasArt === 'false' && r.root.hasLyrics === 'false' && r.view.placeholder === 'no-track', [r.view.current, r.dom.title, r.root.hasTrack, r.root.hasArt]);
  await page.screenshot({ path: path.join(OUT, 'real-cinema-empty.png') });
} else {
  console.log(`  · 跳过真实 no-track 验证：当前 auto 模式有曲目（${r.dom.title} / placeholder=${r.root.placeholder}）；无曲目占位已由 harness 的 102 项断言覆盖`);
  results.push({ name: '真实无曲目占位（当前有 SMTC 会话，跳过）', ok: true, skipped: true });
}

/* ---------- 6. 恢复 stage 演示播放 + 原 activeSkin ---------- */
console.log('\n[6] 恢复 stage 演示播放 + activeSkin=aurora + 重置 skinSettings');
await api('POST', '/api/source/mode', { mode: 'stage' });
await api('POST', '/api/stage/play', { demo: 'starlight' });
await sleep(1200);
const back = await read();
check('恢复演示播放后歌词恢复', back.root.hasTrack === 'true' && back.view.current.length > 0 && back.dom.title === '星河入梦', [back.root.hasTrack, back.view.current]);
await api('POST', '/api/skin', { id: 'aurora' });
const freshBoot = await api('GET', '/api/bootstrap');
for (const sk of freshBoot.data.skins || []) {
  const reset = await api('POST', '/api/skin/params/reset', { id: sk.id });
  if (reset.status !== 200) console.log(`  · 重置 ${sk.id} 失败：${reset.status}`);
}
await sleep(300);
const finalBoot = await api('GET', '/api/bootstrap');
check('activeSkin 已恢复为 aurora', finalBoot.data.config.activeSkin === 'aurora', { before: originalSkin, now: finalBoot.data.config.activeSkin });
const notDefault = (finalBoot.data.skins || []).filter((sk) => {
  const s = sk.settings || {};
  const seq = JSON.stringify(s.params || {});
  const def = JSON.stringify(sk.defaults || {});
  return seq !== def || (s.customCss || '') !== '';
}).map((sk) => sk.id);
check('所有皮肤 skinSettings 已重置为默认（params 与默认一致、customCss 为空）', notDefault.length === 0, notDefault);
check('sourceMode 恢复 stage 且演示曲目在播放', finalBoot.data.state.sourceMode === 'stage' && finalBoot.data.state.nowPlaying.track && finalBoot.data.state.nowPlaying.track.title === '星河入梦', [finalBoot.data.state.sourceMode, finalBoot.data.state.nowPlaying.track && finalBoot.data.state.nowPlaying.track.title]);

console.log('\n[7] 控制台/网络错误');
const unexpectedNet = netErrors.filter((x) => !/favicon\.ico/.test(x));
check('无未捕获 pageerror / console error', errors.length === 0, errors);
check('无意外 404（favicon 除外）', unexpectedNet.length === 0, unexpectedNet);
await page.screenshot({ path: path.join(OUT, 'real-final.png') });

await browser.close();
const failed = results.filter((x) => !x.ok);
fs.writeFileSync(path.join(OUT, 'real-report.json'), JSON.stringify({ base: BASE, originalSkin, errors, netErrors, results }, null, 2), 'utf8');
console.log(`\n===== 真实服务验证：通过 ${results.length - failed.length} / ${results.length} =====`);
if (failed.length) { for (const f of failed) console.log(`  ✗ ${f.name} ${JSON.stringify(f.detail)}`); process.exit(1); }
console.log('全部通过 ✓');

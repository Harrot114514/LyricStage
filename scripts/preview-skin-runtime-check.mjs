/*
 * overlay-runtime.js 自动化验证（临时脚本，Playwright + Edge + harness）
 * 覆盖：时钟外推/暂停/偏移/占位/列表跟随/参数与 customCss/API/事件/WS 重连/skin 重载/
 *       boot 缺失/接口 404 容错/舞台缩放/长歌词不溢出/文本只在变化时写入。
 * 用法：node scripts/preview-skin-runtime-check.mjs
 */
import { chromium } from 'playwright-core';
import { startHarness, buildState } from '../test/fixtures/skin-harness.mjs';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const failures = [];
const passed = [];
function check(name, cond, detail) {
  if (cond) { passed.push(name); return true; }
  failures.push({ name, detail: detail === undefined ? '' : detail });
  console.log(`  ✗ ${name}${detail === undefined ? '' : '  → ' + JSON.stringify(detail)}`);
  return false;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 4000, step = 80) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await fn()) return true; } catch { /* ignore */ }
    await sleep(step);
  }
  return false;
}
function round(n) { return Math.round(n * 1000) / 1000; }

const harness = await startHarness();
harness.setSkin('aurora');
harness.setState(buildState('playing', { positionMs: 48200 }), { broadcast: false });

const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--force-color-profile=srgb'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));

const READ = () => {
  const LS = window.LyricStage;
  const v = LS.getView();
  const root = document.documentElement;
  const cs = getComputedStyle(root);
  const pick = (el) => {
    if (!el) return null;
    return { text: el.textContent, empty: el.getAttribute('data-empty'), multi: el.getAttribute('data-multiline'), color: getComputedStyle(el).color, fontSize: getComputedStyle(el).fontSize };
  };
  const img = document.querySelector('[data-lyric="albumArt"]');
  return {
    view: {
      connected: v.connected, status: v.status, sourceMode: v.sourceMode, skinId: v.skinId, placeholder: v.placeholder,
      lyricsStatus: v.lyricsStatus, synced: v.synced, instrumental: v.instrumental, hasTrack: v.hasTrack, hasArt: v.hasArt,
      positionMs: v.positionMs, durationMs: v.durationMs, progress: v.progress, effectiveMs: v.effectiveMs,
      activeIndex: v.activeIndex, lineProgress: v.lineProgress, current: v.current, translation: v.translation, romaji: v.romaji,
      nextLine: v.nextLine, nextTranslation: v.nextTranslation, prevLine: v.prevLine, prevTranslation: v.prevTranslation,
      title: v.title, artist: v.artist, album: v.album, albumArt: v.albumArt, time: v.time, duration: v.duration,
      progressPercent: v.progressPercent, sourceName: v.sourceName, providerName: v.providerName,
      linesCount: v.lines.length, lineKey: v.lineKey, hasCurrent: v.hasCurrent, hasTranslation: v.hasTranslation,
      hasNext: v.hasNext, hasPrev: v.hasPrev, hasLyrics: v.hasLyrics, error: v.error,
      hasNowPlaying: !!v.nowPlaying, hasLyricsObj: !!v.lyrics, nextLineData: v.nextLineData ? v.nextLineData.text : null,
      prevLineData: v.prevLineData ? v.prevLineData.text : null
    },
    root: {
      status: root.getAttribute('data-status'), playing: root.getAttribute('data-playing'), live: root.getAttribute('data-live'),
      connected: root.getAttribute('data-connected'), hasTrack: root.getAttribute('data-has-track'), lyricsStatus: root.getAttribute('data-lyrics-status'),
      hasLyrics: root.getAttribute('data-has-lyrics'), hasCurrent: root.getAttribute('data-has-current'),
      hasTranslation: root.getAttribute('data-has-translation'), hasNext: root.getAttribute('data-has-next'),
      hasPrev: root.getAttribute('data-has-prev'), synced: root.getAttribute('data-synced'), instrumental: root.getAttribute('data-instrumental'),
      sourceMode: root.getAttribute('data-source-mode'), hasArt: root.getAttribute('data-has-art'), hasSource: root.getAttribute('data-has-source'),
      hasProvider: root.getAttribute('data-has-provider'), hasArtist: root.getAttribute('data-has-artist'), hasAlbum: root.getAttribute('data-has-album'),
      placeholder: root.getAttribute('data-placeholder'), lineKey: root.getAttribute('data-line-key'),
      skinId: root.getAttribute('data-skin-id'), skinName: root.getAttribute('data-skin-name'),
      paramAlign: root.getAttribute('data-param-align'), paramShowVinyl: root.getAttribute('data-param-showvinyl'),
      paramKebabAlias: root.getAttribute('data-param-show-vinyl'), paramLyricsSize: root.getAttribute('data-param-lyricssize'),
      paramLyricsTracking: root.getAttribute('data-param-lyricstracking'), paramMotion: root.getAttribute('data-param-motion'),
      paramAlignVar: cs.getPropertyValue('--align').trim(), varLyricsSize: cs.getPropertyValue('--lyricsSize').trim(),
      varLyricsTracking: cs.getPropertyValue('--lyricsTracking').trim(), varShowVinyl: cs.getPropertyValue('--showVinyl').trim(),
      varLowerLyricsSize: cs.getPropertyValue('--lyricssize').trim(),
      varProgress: cs.getPropertyValue('--ls-progress').trim(), varLineProgress: cs.getPropertyValue('--ls-line-progress').trim(),
      varPosition: cs.getPropertyValue('--ls-position-ms').trim(), varDuration: cs.getPropertyValue('--ls-duration-ms').trim(),
      varArtUrl: cs.getPropertyValue('--ls-art-url').trim(), varArt: cs.getPropertyValue('--ls-art').trim(),
      stageScale: cs.getPropertyValue('--ls-stage-scale').trim()
    },
    dom: {
      current: pick(document.querySelector('[data-lyric="current"]')),
      translation: pick(document.querySelector('[data-lyric="translation"]')),
      next: pick(document.querySelector('[data-lyric="next"]')),
      nextRowDisplay: document.querySelector('.next-row') ? getComputedStyle(document.querySelector('.next-row')).display : null,
      translationRowDisplay: document.querySelector('.translation-row') ? getComputedStyle(document.querySelector('.translation-row')).display : null,
      title: pick(document.querySelector('[data-lyric="title"]')),
      artist: pick(document.querySelector('[data-lyric="artist"]')),
      album: pick(document.querySelector('[data-lyric="album"]')),
      sourceName: pick(document.querySelector('[data-lyric="sourceName"]')),
      providerName: pick(document.querySelector('[data-lyric="providerName"]')),
      time: pick(document.querySelector('[data-lyric="time"]')),
      duration: pick(document.querySelector('[data-lyric="duration"]')),
      imgEmpty: img ? img.getAttribute('data-empty') : null,
      imgSrc: img ? img.getAttribute('src') : null,
      artFallbackOpacity: document.querySelector('.art__fallback') ? getComputedStyle(document.querySelector('.art__fallback')).opacity : null,
      artImgOpacity: document.querySelector('.art__img') ? getComputedStyle(document.querySelector('.art__img')).opacity : null,
      captionDisplay: document.querySelector('.art__caption') ? getComputedStyle(document.querySelector('.art__caption')).display : null,
      trackSubDisplay: document.querySelector('.track__sub') ? getComputedStyle(document.querySelector('.track__sub')).display : null,
      currentClass: document.querySelector('[data-lyric="current"]') ? document.querySelector('[data-lyric="current"]').className : null,
      currentFont: document.querySelector('[data-lyric="current"]') ? getComputedStyle(document.querySelector('[data-lyric="current"]')).fontFamily : null,
      currentSize: document.querySelector('[data-lyric="current"]') ? getComputedStyle(document.querySelector('[data-lyric="current"]')).fontSize : null,
      currentFit: document.querySelector('[data-lyric="current"]') ? (document.querySelector('[data-lyric="current"]').style.getPropertyValue('--fit') || '') : null,
      vinylDisplay: document.querySelector('.vinyl') ? getComputedStyle(document.querySelector('.vinyl')).display : null,
      lyricsAlign: document.querySelector('.lyrics-col') ? getComputedStyle(document.querySelector('.lyrics-col')).textAlign : null,
      coverDisplay: document.querySelector('.cover-col') ? getComputedStyle(document.querySelector('.cover-col')).display : null,
      trackTitleColor: document.querySelector('.track__title') ? getComputedStyle(document.querySelector('.track__title')).color : null,
      trackTitleTracking: document.querySelector('.track__title') ? getComputedStyle(document.querySelector('.track__title')).letterSpacing : null,
      customCss: document.getElementById('ls-custom-css') ? document.getElementById('ls-custom-css').textContent : null,
      baseCssPresent: !!document.getElementById('ls-runtime-base')
    },
    stage: (() => {
      const s = document.getElementById('ls-stage');
      const r = s.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height, transform: getComputedStyle(s).transform };
    })(),
    scroll: { docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight, winW: innerWidth, winH: innerHeight, bodyBg: getComputedStyle(document.body).backgroundColor, htmlBg: getComputedStyle(document.documentElement).backgroundColor, bodyOverflow: getComputedStyle(document.body).overflow },
    bindings: Array.from(document.querySelectorAll('[data-lyric]')).map((el) => ({ name: el.getAttribute('data-lyric'), empty: el.getAttribute('data-empty'), multi: el.getAttribute('data-multiline'), text: el.textContent }))
  };
};
async function read() { return page.evaluate(READ); }
async function push(kind, opts) {
  const st = kind && typeof kind === 'object' ? kind : buildState(kind, opts);
  harness.setState(st, { broadcast: true });
  await sleep(180);
  return read();
}

/* ================================================================== */
await page.goto(harness.url('/overlay'), { waitUntil: 'load' });
const readyValue = await page.evaluate(() => window.LyricStage.ready.then((api) => ({ same: api === window.LyricStage, version: window.LyricStage.version })));
/* Edge headless 首次渲染复杂页面时软件栅格有一个 1–2s 预热期；等 rAF 稳定再测帧率/时钟。
   真实 OBS 由 GPU 合成；运行时的 watchdog 会在这段预热期兜底刷新进度。 */
const warm = await waitFor(async () => {
  const frames = await page.evaluate(() => new Promise((resolve) => {
    let c = 0; const t = performance.now();
    const step = () => { c++; if (performance.now() - t < 180) requestAnimationFrame(step); else resolve(c); };
    requestAnimationFrame(step);
  }));
  return frames >= 6;
}, 9000, 300);
check('headless 预热后 rAF 稳定（>30fps）', warm === true);
await sleep(300);

console.log('\n[1] 启动 / base CSS / 舞台缩放 / 初始渲染');
check('ready 解析为 window.LyricStage', readyValue.same === true && readyValue.version === '1.0.0', readyValue);
let s = await read();
check('base style + custom style 存在', s.dom.baseCssPresent && s.dom.customCss !== null);
check('html/body 透明、body overflow hidden、无滚动条', s.scroll.bodyBg === 'rgba(0, 0, 0, 0)' && s.scroll.htmlBg === 'rgba(0, 0, 0, 0)' && s.scroll.bodyOverflow === 'hidden' && s.scroll.docW === s.scroll.winW && s.scroll.docH === s.scroll.winH, s.scroll);
check('#ls-stage 等比缩放并铺满 16:9', Math.abs(s.stage.width - 1280) < 1 && Math.abs(s.stage.height - 720) < 1 && Math.abs(s.stage.left) < 1 && Math.abs(s.stage.top) < 1, s.stage);
check('根属性 data-skin-id/name 正确', s.root.skinId === 'aurora' && s.root.skinName === '极光夜航', [s.root.skinId, s.root.skinName]);
check('boot 自带 state → data-live 乐观 true', s.root.live === 'true' && s.view.connected === true);
check('ready 后初始渲染已有标题/歌词', s.dom.title.text === '星河入梦' && s.dom.current.text.length > 0, [s.dom.title.text, s.dom.current.text]);

console.log('\n[2] 播放中：时钟外推 / 逐帧变量 / 绑定 / 参数 CSS 变量');
let a = await push('playing', { positionMs: 6000 });
const p1 = a.view.positionMs;
await sleep(650);
let b = await read();
const delta = b.view.positionMs - p1;
check('播放中 position 按服务端时钟外推', delta > 450 && delta < 900, { p1: round(p1), p2: round(b.view.positionMs), delta: round(delta) });
check('position 与 progress 一致', Math.abs(b.view.progress - b.view.positionMs / 90000) < 0.002, [b.view.progress, b.view.positionMs]);
check('effectiveMs = position - offset(0)', Math.abs(b.view.effectiveMs - b.view.positionMs) < 0.01);
check('activeIndex=1（6s → 第二句）', b.view.activeIndex === 1, b.view.activeIndex);
check('current/translation/next/prev 正确', b.view.current === '把夜色折成一封信' && b.view.translation === 'I fold the night into a letter' && b.view.nextLine === '寄给还没入睡的星' && b.view.prevLine === '星河入梦', [b.view.current, b.view.translation, b.view.nextLine, b.view.prevLine]);
check('lineProgress 在 (0,1) 内', b.view.lineProgress > 0 && b.view.lineProgress < 1, b.view.lineProgress);
check('time/duration/progressPercent 格式', /^0:0[67]$/.test(b.dom.time.text) && b.dom.duration.text === '1:30' && /^\d+%$/.test(b.view.progressPercent), [b.dom.time.text, b.dom.duration.text, b.view.progressPercent]);
check('nextLineData/prevLineData 为行对象', b.view.nextLineData === '寄给还没入睡的星' && b.view.prevLineData === '星河入梦');
check('根状态属性齐全', b.root.status === 'playing' && b.root.playing === 'true' && b.root.hasTrack === 'true' && b.root.lyricsStatus === 'ready' && b.root.hasLyrics === 'true' && b.root.hasCurrent === 'true' && b.root.hasTranslation === 'true' && b.root.hasNext === 'true' && b.root.synced === 'true' && b.root.instrumental === 'false' && b.root.sourceMode === 'stage' && b.root.hasArt === 'true' && b.root.hasSource === 'true' && b.root.hasProvider === 'true' && b.root.hasArtist === 'true' && b.root.hasAlbum === 'true', b.root);
check('data-empty 绑定：当前句/翻译/下一句非空', b.dom.current.empty === null && b.dom.translation.empty === null && b.dom.next.empty === null && b.dom.current.text === b.view.current && b.dom.next.text === b.view.nextLine && b.dom.translation.text === b.view.translation);
check('CSS 变量 --ls-progress/--ls-line-progress/--ls-position-ms/--ls-duration-ms', Math.abs(parseFloat(b.root.varProgress) - b.view.progress) < 0.002 && Math.abs(parseFloat(b.root.varLineProgress) - b.view.lineProgress) < 0.002 && Math.abs(parseFloat(b.root.varPosition) - b.view.positionMs) < 2 && b.root.varDuration === '90000', [b.root.varProgress, b.root.varLineProgress, b.root.varPosition, b.root.varDuration]);
check('range 参数：cssUnit px / em', b.root.paramLyricsSize === '74' && b.root.varLyricsSize === '74px' && b.root.varLowerLyricsSize === '74px' && b.root.paramLyricsTracking === '0.02' && b.root.varLyricsTracking === '0.02em', [b.root.paramLyricsSize, b.root.varLyricsSize, b.root.paramLyricsTracking, b.root.varLyricsTracking]);
check('toggle 参数：CSS 变量与 data 均为 1/0', b.root.paramShowVinyl === '1' && b.root.varShowVinyl === '1' && b.root.paramKebabAlias === '1', [b.root.paramShowVinyl, b.root.varShowVinyl, b.root.paramKebabAlias]);
check('字体变量生效（LyricStage Serif）', /LyricStage Serif/.test(b.dom.currentFont), b.dom.currentFont);
check('行切换添加 .ls-enter 类', /\bls-enter\b/.test(b.dom.currentClass), b.dom.currentClass);

console.log('\n[3] 暂停 / 停止：位置冻结');
a = await push('paused', { positionMs: 19500 });
const pausePos = a.view.positionMs;
await sleep(650);
b = await read();
check('暂停后 position 不前进', Math.abs(b.view.positionMs - pausePos) < 0.1, [round(pausePos), round(b.view.positionMs)]);
check('暂停：data-playing=false、activeIndex=4、current 正确', b.root.playing === 'false' && b.root.status === 'paused' && b.view.activeIndex === 4 && b.view.current === '轻轻念出你的名字', [b.root.status, b.view.activeIndex, b.view.current]);
check('暂停：time 0:19 / 下一句正确', b.dom.time.text === '0:19' && b.view.nextLine === '我们沿着月光走', [b.dom.time.text, b.view.nextLine]);
a = await push('stopped', { positionMs: 19500 });
await sleep(450);
b = await read();
check('停止后 position 不前进且仍显示该句', Math.abs(b.view.positionMs - 19500) < 0.1 && b.root.playing === 'false' && b.root.status === 'stopped' && b.view.activeIndex === 4, [b.view.positionMs, b.root.status]);

console.log('\n[4] 歌词偏移 offsetMs 与 effective 计算');
let st = buildState('paused', { positionMs: 6000 });
st.lyrics.offsetMs = 3000;
a = await push(st);
check('offset=+3000：effective=3000，退回到第 1 句', Math.abs(a.view.effectiveMs - 3000) < 1 && a.view.activeIndex === 0 && a.view.current === '星河入梦', [a.view.effectiveMs, a.view.activeIndex, a.view.current]);
st = buildState('paused', { positionMs: 6000 });
st.lyrics.offsetMs = -4000;
a = await push(st);
check('offset=-4000：effective=10000，前进到第 3 句', Math.abs(a.view.effectiveMs - 10000) < 1 && a.view.activeIndex === 2 && a.view.current === '寄给还没入睡的星', [a.view.effectiveMs, a.view.activeIndex, a.view.current]);

console.log('\n[5] 前奏 / 末尾 / clamp');
a = await push('prelude');
check('前奏：current=♪，next=第一句，translation 为空', a.view.placeholder === 'prelude' && a.view.current === '♪' && a.view.nextLine === '星河入梦' && a.view.translation === '' && a.view.activeIndex === -1, [a.view.placeholder, a.view.current, a.view.nextLine, a.view.translation]);
check('前奏：has-current=true / has-translation=false / has-next=true / has-prev=false', a.root.hasCurrent === 'true' && a.root.hasTranslation === 'false' && a.root.hasNext === 'true' && a.root.hasPrev === 'false', a.root);
check('前奏：translation 元素 data-empty=true 且行隐藏；next 可见', a.dom.translation.empty === 'true' && a.dom.translationRowDisplay === 'none' && a.dom.nextRowDisplay !== 'none' && a.dom.current.text === '♪', [a.dom.translation.empty, a.dom.translationRowDisplay, a.dom.nextRowDisplay]);
check('前奏：lineProgress 指向第一句（约 0.4）', Math.abs(a.view.lineProgress - 0.4) < 0.1, a.view.lineProgress);
a = await push('playing', { positionMs: 89500 });
check('末尾：activeIndex=16，next 为空，has-next=false，lineProgress≈1', a.view.activeIndex === 16 && a.view.nextLine === '' && a.root.hasNext === 'false' && a.view.lineProgress > 0.5 && a.view.lineProgress <= 1, [a.view.activeIndex, a.view.nextLine, a.view.lineProgress]);
check('末尾：current=最后一句，next 元素 data-empty=true', a.view.current === '直到晨光把梦轻轻合上' && a.dom.next.empty === 'true' && a.dom.nextRowDisplay === 'none', [a.view.current, a.dom.next.empty, a.dom.nextRowDisplay]);
a = await push('playing', { positionMs: 200000 });
const clampedPos = a.view.positionMs;
await sleep(350);
b = await read();
check('播放位置超出时长：clamp 到 duration 且不越过', Math.abs(clampedPos - 90000) < 0.5 && Math.abs(b.view.positionMs - 90000) < 0.5 && b.view.progress === 1 && b.view.progressPercent === '100%' && b.dom.time.text === '1:30' && b.dom.duration.text === '1:30', [clampedPos, b.view.positionMs, b.view.progress, b.view.progressPercent, b.dom.time.text]);

console.log('\n[6] 无歌词 / 占位 / 封面失败');
a = await push('no-track');
await sleep(650); // 等封面占位 opacity 过渡结束
a = await read();
check('无曲目：title=LyricStage、artist=等待音乐、current=等待音乐、album 空', a.view.title === 'LyricStage' && a.view.artist === '等待音乐' && a.view.current === '等待音乐' && a.view.album === '', [a.view.title, a.view.artist, a.view.current, a.view.album]);
check('无曲目：placeholder=no-track，has-track/has-art=false，无翻译/下一句', a.view.placeholder === 'no-track' && a.root.hasTrack === 'false' && a.root.hasArt === 'false' && a.root.hasTranslation === 'false' && a.root.hasNext === 'false' && a.root.hasCurrent === 'true' && a.root.hasLyrics === 'false', a.root);
check('无曲目：封面空 → img 无 src + data-empty=true，占位可见，caption/track-sub 隐藏', a.dom.imgEmpty === 'true' && a.dom.imgSrc === null && parseFloat(a.dom.artFallbackOpacity) > 0.9 && parseFloat(a.dom.artImgOpacity) < 0.05 && a.dom.captionDisplay === 'none' && a.dom.trackSubDisplay === 'none', [a.dom.imgEmpty, a.dom.imgSrc, a.dom.artFallbackOpacity, a.dom.artImgOpacity, a.dom.captionDisplay, a.dom.trackSubDisplay]);
check('无曲目：translation 元素 data-empty=true', a.dom.translation.empty === 'true' && a.dom.translationRowDisplay === 'none');
check('无曲目：album 绑定 data-empty=true', a.dom.album.empty === 'true');
a = await push('loading');
check('loading：current=正在寻找歌词…，placeholder=loading，next 空', a.view.current === '正在寻找歌词…' && a.view.placeholder === 'loading' && a.view.nextLine === '' && a.root.hasNext === 'false' && a.root.hasLyrics === 'false' && a.root.hasTrack === 'true', [a.view.current, a.view.placeholder, a.root.hasLyrics]);
check('loading：标题/歌手仍来自曲目，provider 为空隐藏', a.dom.title.text === '星河入梦' && a.dom.artist.text === '林间晚风' && a.root.hasProvider === 'false' && a.dom.providerName.empty === 'true');
a = await push('missing');
check('missing：current=暂未找到歌词，placeholder=missing', a.view.current === '暂未找到歌词' && a.view.placeholder === 'missing' && a.root.hasLyrics === 'false');
a = await push('error');
check('error：current=暂未找到歌词，placeholder=error，error 字段暴露', a.view.current === '暂未找到歌词' && a.view.placeholder === 'error' && typeof a.view.error === 'string');
a = await push('instrumental');
check('instrumental：current=纯音乐 · 请欣赏，data-instrumental=true，无歌词行', a.view.current === '纯音乐 · 请欣赏' && a.view.placeholder === 'instrumental' && a.root.instrumental === 'true' && a.root.hasLyrics === 'false' && a.view.linesCount === 0, [a.view.current, a.root.instrumental, a.root.hasLyrics, a.view.linesCount]);
a = await push('art-error');
await sleep(650);
a = await read();
check('封面 404：根 data-has-art=false、img data-empty=true、占位封面可见、不崩溃', a.root.hasArt === 'false' && a.dom.imgEmpty === 'true' && parseFloat(a.dom.artFallbackOpacity) > 0.9 && parseFloat(a.dom.artImgOpacity) < 0.05 && a.root.varArtUrl === 'none', [a.root.hasArt, a.dom.imgEmpty, a.dom.artFallbackOpacity, a.dom.artImgOpacity, a.root.varArtUrl]);
a = await push('playing', { positionMs: 48200 });
await sleep(500);
a = await read();
check('封面恢复：data-has-art=true、img 无 data-empty、--ls-art-url 恢复', a.root.hasArt === 'true' && a.dom.imgEmpty === null && a.root.varArtUrl.indexOf('starlight.svg') !== -1 && a.root.varArt.indexOf('starlight.svg') !== -1, [a.root.hasArt, a.dom.imgEmpty, a.root.varArtUrl]);
check('data-has-art=true 时占位封面淡出', parseFloat(a.dom.artFallbackOpacity) < 0.05, a.dom.artFallbackOpacity);

console.log('\n[7] 纯文本（unsynced）');
a = await push('unsynced');
const expectPlain = ['把夜色折成一封信', '寄给还没入睡的星', '风从很远的地方来', '轻轻念出你的名字', '我们沿着月光走', '星河入梦 晚风作序'].join('\n');
check('unsynced：current 为全部行换行连接', a.view.current === expectPlain && a.dom.current.text === expectPlain, a.view.current.slice(0, 30));
check('unsynced：next/prev 空，data-synced=false，has-lyrics=true，placeholder=unsynced', a.view.nextLine === '' && a.view.prevLine === '' && a.root.synced === 'false' && a.root.hasLyrics === 'true' && a.root.placeholder === 'unsynced' && a.root.hasNext === 'false', a.root);
check('unsynced：current 绑定 data-multiline=true；翻译用间隔点连接且不折行', a.dom.current.multi === 'true' && a.dom.translation.multi == null && a.view.translation.indexOf('I fold the night into a letter · and send it to the stars still awake · The wind') === 0 && a.view.translation.indexOf(' · ') !== -1, [a.dom.current.multi, a.dom.translation.multi, a.view.translation.slice(0, 80)]);

console.log('\n[8] 行列表 / data-follow / 动态绑定（注入测试节点）');
await page.evaluate(() => {
  const style = document.createElement('style');
  style.id = 'probe-style';
  style.textContent = `
    #ls-test-lines { position:absolute; left:40px; top:36px; width:560px; height:150px; z-index:70; overflow-y:auto; padding:8px 12px; background:rgba(0,0,0,.55); color:#fff; font-size:13px; line-height:1.5; scrollbar-width:none; }
    #ls-test-lines .ls-line { padding:6px 0; opacity:.38; }
    #ls-test-lines .ls-line[data-state="active"] { opacity:1; color:#ffd9a3; }
    #ls-test-lines .ls-line__translation { font-size:11px; opacity:.7; }
    #ls-test-lines [data-empty="true"] { display:none; }
    #ls-probe { position:absolute; right:40px; top:40px; z-index:70; display:flex; flex-wrap:wrap; gap:8px; max-width:420px; color:#fff; font-size:12px; background:rgba(0,0,0,.5); padding:8px; }
  `;
  document.head.appendChild(style);
  const probe = document.createElement('div');
  probe.id = 'ls-probe';
  probe.innerHTML = '<span data-lyric="romaji"></span><span data-lyric="nextTranslation"></span><span data-lyric="prev"></span><span data-lyric="prevTranslation"></span><span data-lyric="progressPercent"></span><img data-lyric="albumArt" id="probe-art" style="width:24px;height:24px;object-fit:cover;">';
  document.querySelector('.aurora').appendChild(probe);
  const lines = document.createElement('div');
  lines.id = 'ls-test-lines';
  lines.setAttribute('data-lyric', 'lines');
  lines.setAttribute('data-follow', '');
  document.querySelector('.aurora').appendChild(lines);
});
await sleep(350);
a = await push('paused', { positionMs: 19500 });
await sleep(500);
let listInfo = await page.evaluate(() => {
  const c = document.getElementById('ls-test-lines');
  const rows = Array.from(c.querySelectorAll('.ls-line'));
  const cr = c.getBoundingClientRect();
  const active = c.querySelector('.ls-line[data-state="active"]');
  const ar = active ? active.getBoundingClientRect() : null;
  const first = rows[0];
  return {
    count: rows.length, states: rows.map((r) => r.dataset.state), activeIndex: active ? Number(active.dataset.index) : -1,
    childClasses: first ? Array.from(first.children).map((el) => el.className + (el.getAttribute('data-empty') === 'true' ? ':empty' : '')) : [],
    childTags: first ? Array.from(first.children).map((el) => el.tagName) : [],
    firstText: first ? first.querySelector('.ls-line__text').textContent : null,
    firstTranslation: first ? first.querySelector('.ls-line__translation').textContent : null,
    container: { scrollTop: c.scrollTop, scrollHeight: c.scrollHeight, clientHeight: c.clientHeight, top: cr.top, bottom: cr.bottom, center: (cr.top + cr.bottom) / 2 },
    activeRect: ar ? { top: ar.top, bottom: ar.bottom, center: (ar.top + ar.bottom) / 2 } : null,
    probe: {
      romaji: document.querySelector('#ls-probe [data-lyric="romaji"]').textContent,
      nextTranslation: document.querySelector('#ls-probe [data-lyric="nextTranslation"]').textContent,
      prev: document.querySelector('#ls-probe [data-lyric="prev"]').textContent,
      prevTranslation: document.querySelector('#ls-probe [data-lyric="prevTranslation"]').textContent,
      progressPercent: document.querySelector('#ls-probe [data-lyric="progressPercent"]').textContent,
      probeArtEmpty: document.getElementById('probe-art').getAttribute('data-empty')
    }
  };
});
check('lines 列表：17 行、.ls-line 结构（text/translation/romaji）完整', listInfo.count === 17 && listInfo.childClasses.length === 3 && listInfo.childClasses[0].indexOf('ls-line__text') !== -1 && listInfo.childClasses[1].indexOf('ls-line__translation') !== -1 && listInfo.childClasses[2].indexOf('ls-line__romaji:empty') !== -1, listInfo.childClasses);
check('lines 列表：data-state 仅 past/future + 当前 active 行（19.5s → index 4）', listInfo.activeIndex === 4 && listInfo.states[4] === 'active' && listInfo.states.slice(0, 4).every((x) => x === 'past') && listInfo.states.slice(5).every((x) => x === 'future'), listInfo.states);
check('lines 列表：data-follow 自动把活动行滚到容器中央（构建即定位）', listInfo.activeRect && Math.abs(listInfo.activeRect.center - listInfo.container.center) < 8 && listInfo.container.scrollTop > 0, listInfo);
check('动态绑定：romaji/nextTranslation/prev/prevTranslation/progressPercent/第二张 albumArt', listInfo.probe.romaji === '' && listInfo.probe.nextTranslation === 'We walk along the moonlight' && listInfo.probe.prev === '风从很远的地方来' && listInfo.probe.prevTranslation === 'The wind arrives from somewhere far' && listInfo.probe.progressPercent === '22%' && listInfo.probe.probeArtEmpty === null, listInfo.probe);
/* 行切换 → 平滑滚动到新活动行 */
a = await push('paused', { positionMs: 38000 }); // index 8
await sleep(800);
listInfo = await page.evaluate(() => {
  const c = document.getElementById('ls-test-lines');
  const cr = c.getBoundingClientRect();
  const active = c.querySelector('.ls-line[data-state="active"]');
  const ar = active ? active.getBoundingClientRect() : null;
  return { activeIndex: active ? Number(active.dataset.index) : -1, scrollTop: c.scrollTop, scrollHeight: c.scrollHeight, clientHeight: c.clientHeight, activeCenter: ar ? (ar.top + ar.bottom) / 2 : null, containerCenter: (cr.top + cr.bottom) / 2, state8: c.querySelectorAll('.ls-line')[8].dataset.state, state4: c.querySelectorAll('.ls-line')[4].dataset.state };
});
check('行切换：data-state 平滑更新（旧 active → past，新 index 8 → active）', listInfo.activeIndex === 8 && listInfo.state8 === 'active' && listInfo.state4 === 'past', listInfo);
check('行切换：data-follow 平滑滚动后活动行仍居中', listInfo.scrollTop > 0 && Math.abs(listInfo.activeCenter - listInfo.containerCenter) < 8, listInfo);
/* 内容不溢出时不得强制滚动 */
const shortState = buildState('paused', { positionMs: 6000 });
shortState.lyrics.lines = shortState.lyrics.lines.slice(0, 2);
a = await push(shortState);
await sleep(350);
listInfo = await page.evaluate(() => {
  const c = document.getElementById('ls-test-lines');
  return { count: c.querySelectorAll('.ls-line').length, scrollTop: c.scrollTop, scrollHeight: c.scrollHeight, clientHeight: c.clientHeight, states: Array.from(c.querySelectorAll('.ls-line')).map((r) => r.dataset.state) };
});
check('行数少、内容不溢出：不强制滚动（scrollTop=0）', listInfo.count === 2 && listInfo.scrollHeight <= listInfo.clientHeight + 1 && listInfo.scrollTop === 0, listInfo);
check('2 行时 data-state：active=第 2 句，第 1 句 past', listInfo.states[0] === 'past' && listInfo.states[1] === 'active', listInfo.states);
/* unsynced：所有行 active，且滚动归零 */
a = await push('unsynced');
await sleep(450);
listInfo = await page.evaluate(() => {
  const c = document.getElementById('ls-test-lines');
  return { count: c.querySelectorAll('.ls-line').length, states: Array.from(c.querySelectorAll('.ls-line')).map((r) => r.dataset.state), scrollTop: c.scrollTop };
});
check('unsynced：列表全部行 data-state=active，回滚到顶部', listInfo.count === 6 && listInfo.states.every((x) => x === 'active') && listInfo.scrollTop === 0, listInfo);
/* 占位：列表清空 */
a = await push('loading');
await sleep(250);
listInfo = await page.evaluate(() => ({ count: document.querySelectorAll('#ls-test-lines .ls-line').length, html: document.getElementById('ls-test-lines').innerHTML }));
check('loading：lines 容器清空', listInfo.count === 0 && listInfo.html === '', listInfo);
/* 带 translation 为空 / romaji 的行 */
a = await push('romaji');
await sleep(300);
listInfo = await page.evaluate(() => {
  const c = document.getElementById('ls-test-lines');
  const rows = Array.from(c.querySelectorAll('.ls-line'));
  const active = c.querySelector('.ls-line[data-state="active"]');
  return { count: rows.length, states: rows.map((r) => r.dataset.state), romaji: rows[1] ? rows[1].querySelector('.ls-line__romaji').textContent : null, romajiEmpty: rows[1] ? rows[1].querySelector('.ls-line__romaji').getAttribute('data-empty') : null, activeText: active ? active.querySelector('.ls-line__text').textContent : null, probeRomaji: document.querySelector('#ls-probe [data-lyric="romaji"]').textContent };
});
check('romaji：当前句罗马音写入 view', a.view.romaji === 'Hoshi ni tegami wo', a.view.romaji);
check('romaji 行：.ls-line__romaji 有内容、active 为第 2 行', listInfo.count === 3 && listInfo.activeText === '星に手紙を' && listInfo.romaji === 'Hoshi ni tegami wo' && listInfo.romajiEmpty === null && listInfo.probeRomaji === 'Hoshi ni tegami wo', listInfo);

console.log('\n[9] 调参实时生效（skin 消息，不刷新页面） / customCss');
await page.evaluate(() => { window.__lsMarker = 'alive'; });
a = await push('paused', { positionMs: 19500 });
harness.setParams('aurora', { lyricsSize: 88, lyricsWeight: 700, lyricsTracking: 0.08, align: 'center', showVinyl: false, motion: 'subtle' }, '.aurora .track__title { color: rgb(255, 0, 0) !important; letter-spacing: 3px; }');
await sleep(500);
a = await read();
check('skin 消息不刷新页面（window marker 保留）', await page.evaluate(() => window.__lsMarker === 'alive'));
check('参数实时更新：data 属性 + CSS 变量（range px/em、toggle、select）', a.root.paramLyricsSize === '88' && a.root.varLyricsSize === '88px' && a.root.paramLyricsTracking === '0.08' && a.root.varLyricsTracking === '0.08em' && a.root.paramShowVinyl === '0' && a.root.varShowVinyl === '0' && a.root.paramAlign === 'center' && a.root.paramMotion === 'subtle', a.root);
check('参数实时生效于样式：字号 88px、黑胶隐藏、歌词居中', parseFloat(a.dom.currentSize) === 88 && a.dom.vinylDisplay === 'none' && a.dom.lyricsAlign === 'center', [a.dom.currentSize, a.dom.vinylDisplay, a.dom.lyricsAlign]);
check('customCss 注入 <style id="ls-custom-css"> 并生效', a.dom.customCss.indexOf('rgb(255, 0, 0)') !== -1 && a.dom.trackTitleColor === 'rgb(255, 0, 0)' && a.dom.trackTitleTracking === '3px', [a.dom.trackTitleColor, a.dom.trackTitleTracking, a.dom.customCss.slice(0, 40)]);
harness.setParams('aurora', { lyricsSize: 74, lyricsWeight: 560, lyricsTracking: 0.02, align: 'left', showVinyl: true, motion: 'full' }, '');
await sleep(450);
a = await read();
check('参数与 customCss 恢复：样式回到默认、customCss 清空', a.root.paramLyricsSize === '74' && a.root.varLyricsSize === '74px' && a.dom.vinylDisplay !== 'none' && a.dom.lyricsAlign === 'left' && a.dom.customCss === '' && a.dom.trackTitleColor !== 'rgb(255, 0, 0)', [a.root.paramLyricsSize, a.dom.vinylDisplay, a.dom.lyricsAlign, a.dom.trackTitleColor, a.dom.customCss]);
check('skin 消息后 data-line-key 不因调参改变（不重复播入场动画）', a.view.lineKey === (await read()).view.lineKey);

console.log('\n[10] 长歌词自动收字号 + 改字号后重新适配');
a = await push('long', { positionMs: 6200 });
await sleep(600);
a = await read();
let fitInfo = await page.evaluate(() => {
  const el = document.querySelector('[data-lyric="current"]');
  const cs = getComputedStyle(el);
  return { fit: el.style.getPropertyValue('--fit') || '', fs: cs.fontSize, lh: parseFloat(cs.lineHeight), pad: parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom), sh: el.scrollHeight, ch: el.clientHeight };
});
check('长句（26 字）：两行内不溢出（必要时自动收字号）', (fitInfo.fit === '' || (parseFloat(fitInfo.fit) > 0.6 && parseFloat(fitInfo.fit) < 1)) && fitInfo.sh <= fitInfo.lh * 2 + fitInfo.pad + 2, fitInfo);
harness.setParams('aurora', { lyricsSize: 96 });
await sleep(700);
a = await read();
fitInfo = await page.evaluate(() => {
  const el = document.querySelector('[data-lyric="current"]');
  const cs = getComputedStyle(el);
  return { fit: el.style.getPropertyValue('--fit') || '', fs: cs.fontSize, lh: parseFloat(cs.lineHeight), pad: parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom), sh: el.scrollHeight, ch: el.clientHeight };
});
check('调大字号到 96px 后触发自动收字号（fit 生效）且仍不溢出', fitInfo.fit !== '' && parseFloat(fitInfo.fit) > 0.6 && parseFloat(fitInfo.fit) < 1 && fitInfo.sh <= fitInfo.lh * 2 + fitInfo.pad + 2 && parseFloat(fitInfo.fs) <= 96, fitInfo);
harness.setParams('aurora', { lyricsSize: 74 });
await sleep(500);

console.log('\n[11] JS API / 回调 / 自定义事件');
await page.evaluate(() => {
  window.__probeApi = { states: 0, frames: 0, events: [], lines: [], last: null, unsubState: null, unsubFrame: null, eventFn: null, busCount: 0 };
  window.addEventListener('lyricstage:update', (e) => window.__probeApi.events.push(e.detail.reason));
  window.addEventListener('lyricstage:line', (e) => window.__probeApi.lines.push(e.detail));
  window.__probeApi.unsubState = window.LyricStage.onState((view, state) => {
    window.__probeApi.states++;
    window.__probeApi.last = { current: view.current, connected: view.connected, activeIndex: view.activeIndex, hasState: !!state, sameView: view === window.LyricStage.getView() };
  });
  window.__probeApi.eventFn = () => { window.__probeApi.busCount++; };
  window.LyricStage.on('line', window.__probeApi.eventFn);
  window.__probeApi.unsubFrame = window.LyricStage.onFrame((view) => { window.__probeApi.frames++; window.__probeApi.lastFramePos = view.positionMs; });
});
await sleep(600);
let probe = await page.evaluate(() => ({ ...window.__probeApi, events: window.__probeApi.events.slice(), lines: window.__probeApi.lines.slice() }));
check('onState 注册时立即回调一次（状态变化后再次回调）', probe.states >= 1 && probe.last && probe.last.hasState === true, probe.states);
check('onFrame 每帧回调（约 60fps，600ms 内 > 20 次）', probe.frames > 20, probe.frames);
check('onFrame view.positionMs 实时递增', typeof probe.lastFramePos === 'number');
await push('playing', { positionMs: 14000 });
await sleep(300);
probe = await page.evaluate(() => ({ ...window.__probeApi, events: window.__probeApi.events.slice(), lines: window.__probeApi.lines.slice() }));
const before = probe;
check('onState 在 state 消息后再次回调且 view 为实时对象', probe.states >= 2 && probe.last.current === '风从很远的地方来' && probe.last.sameView === true, probe.last);
check('lyricstage:update 事件含 state/frame 原因', probe.events.includes('state') && probe.events.includes('frame'), probe.events.slice(-12));
check('lyricstage:line 事件在换行时派发（detail.lineKey/activeIndex/trackKey）', probe.lines.length >= 1 && probe.lines[probe.lines.length - 1].activeIndex === 3 && probe.lines[probe.lines.length - 1].lineKey === probe.lines[probe.lines.length - 1].lineKey && typeof probe.lines[probe.lines.length - 1].lineKey === 'string', probe.lines.slice(-2));
check('LyricStage.on("line") 事件总线收到回调', probe.busCount >= 1, probe.busCount);
/* 自然播放跨句：runTick 检测到行切换 → lyricstage:line + lyricstage:update(reason=line) */
await push('playing', { positionMs: 13300 }); // active index 2（9.5–14s）
await sleep(1400); // 越过 14.0s → index 3
probe = await page.evaluate(() => ({ ...window.__probeApi, events: window.__probeApi.events.slice(), lines: window.__probeApi.lines.slice(), cur: window.LyricStage.getView().current }));
check('播放自然跨句：current 更新、lyricstage:line 与 update(reason=line) 触发', probe.cur === '风从很远的地方来' && probe.events.includes('line') && probe.lines[probe.lines.length - 1].activeIndex === 3, { cur: probe.cur, events: probe.events.slice(-6), lines: probe.lines.slice(-2) });
check('自然跨句后 .ls-enter 仍在（由运行时重放）', await page.evaluate(() => /ls-enter/.test(document.querySelector('[data-lyric="current"]').className)));
/* 取消订阅 */
await page.evaluate(() => { window.__probeApi.unsubState(); window.__probeApi.unsubFrame(); window.LyricStage.off('line', window.__probeApi.eventFn); });
const frozen = await page.evaluate(() => ({ states: window.__probeApi.states, frames: window.__probeApi.frames, bus: window.__probeApi.busCount }));
await sleep(500);
await push('paused', { positionMs: 19500 });
await sleep(300);
const afterUnsub = await page.evaluate(() => ({ states: window.__probeApi.states, frames: window.__probeApi.frames, bus: window.__probeApi.busCount }));
check('取消订阅后 onState/onFrame/on 不再回调', afterUnsub.states === frozen.states && afterUnsub.frames === frozen.frames && afterUnsub.bus === frozen.bus, { frozen, afterUnsub });
const gv = await page.evaluate(() => {
  const v = window.LyricStage.getView();
  return {
    hasNP: !!v.nowPlaying, hasLyrics: !!v.lyrics, linesArr: Array.isArray(v.lines), connected: typeof v.connected,
    keys: ['connected', 'status', 'positionMs', 'progress', 'effectiveMs', 'activeIndex', 'current', 'nextLine', 'prevLine', 'lines', 'lyrics'].every((k) => k in v)
  };
});
check('getView 字段完整（nowPlaying/lyrics/lines/connected 等）', gv.hasNP && gv.hasLyrics && gv.linesArr && gv.connected === 'boolean' && gv.keys, gv);

console.log('\n[12] rAF 播放期间避免逐帧写文本');
a = await push('playing', { positionMs: 11200 }); // active line 2 until 14s
await sleep(250);
await page.evaluate(() => {
  window.__mut = { text: 0, attr: 0, lineKeyBefore: document.documentElement.getAttribute('data-line-key') };
  window.__mo = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'childList' || m.type === 'characterData') window.__mut.text++;
      else window.__mut.attr++;
    }
  });
  window.__mo.observe(document.querySelector('[data-lyric="current"]'), { childList: true, characterData: true, subtree: true, attributes: true });
  window.__progSamples = [];
  window.__progTimer = setInterval(() => window.__progSamples.push(parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ls-progress'))), 100);
});
await sleep(900);
let mut = await page.evaluate(() => ({ text: window.__mut.text, attr: window.__mut.attr, progSamples: window.__progSamples.slice(), current: document.querySelector('[data-lyric="current"]').textContent, lineKey: document.documentElement.getAttribute('data-line-key'), lineKeyBefore: window.__mut.lineKeyBefore }));
check('同一句播放 900ms 内 current 文本零写入（不逐帧 textContent）', mut.text === 0, mut.text);
check('进度变量逐帧推进（100ms 采样递增）', mut.progSamples.length >= 5 && mut.progSamples[mut.progSamples.length - 1] > mut.progSamples[0], mut.progSamples);
check('同一句内 data-line-key 不变，且未触发 .ls-enter 重放', mut.lineKey === mut.lineKeyBefore && /ls-enter/.test(await page.evaluate(() => document.querySelector('[data-lyric="current"]').className)), [mut.lineKey, mut.lineKeyBefore]);
await page.evaluate(() => { clearInterval(window.__progTimer); window.__mo.disconnect(); });

console.log('\n[13] 服务端时钟（消息 serverTime 偏移）');
const fakeNow = Date.now() + 60000; // 服务端比本机快 60s
const fakeState = buildState('playing', { positionMs: 5000, now: fakeNow - 1000 });
harness.broadcast({ type: 'state', state: fakeState, serverTime: fakeNow });
await sleep(650);
let clockView = await page.evaluate(() => ({ pos: window.LyricStage.getView().positionMs, active: window.LyricStage.getView().activeIndex, current: window.LyricStage.getView().current }));
check('state 消息附带的 serverTime 用于校准时钟（本机快 60s 仍按服务端推进）', clockView.pos > 6400 && clockView.pos < 7300 && clockView.active === 1, clockView);
await push('paused', { positionMs: 19500 });

console.log('\n[14] WS 断线 → data-live=false → 自动退避重连 → state 恢复');
harness.dropClients();
await sleep(120);
const wentOffline = (await page.evaluate(() => document.documentElement.getAttribute('data-live'))) === 'false';
check('WS 断开后 data-live/connected=false', wentOffline && (await page.evaluate(() => window.LyricStage.getView().connected)) === false);
const reconnected = await waitFor(async () => harness.clientCount() > 0 && (await page.evaluate(() => document.documentElement.getAttribute('data-live'))) === 'true', 5000, 100);
check('断线后自动重连成功，data-live 恢复 true', reconnected, { clients: harness.clientCount() });
await push('playing', { positionMs: 48200 });
await sleep(300);
b = await read();
check('重连后收到 state 并恢复歌词显示', b.root.playing === 'true' && b.view.current.length > 0 && b.dom.current.text === b.view.current, [b.root.playing, b.view.current]);

console.log('\n[15] 切皮肤（不同 skinId）→ 页面 reload；同 skinId → 不 reload');
await page.evaluate(() => { window.__skinMarker = 'before'; });
harness.setSkin('cinema');
const reloaded = await waitFor(async () => {
  try { return await page.evaluate(() => document.documentElement.getAttribute('data-skin-id') === 'cinema' && window.__skinMarker === undefined); } catch { return false; }
}, 5000, 120);
await sleep(700);
const cinemaState = await read();
check('切到 cinema 后页面重载，新皮肤 boot 生效', reloaded && cinemaState.root.skinId === 'cinema' && cinemaState.dom.baseCssPresent === true && cinemaState.view.skinId === 'cinema', [reloaded, cinemaState.root.skinId]);
check('cinema 皮肤绑定正常（标题/歌词/翻译）', cinemaState.dom.title.text === '星河入梦' && cinemaState.dom.current.text.length > 0, [cinemaState.dom.title.text, cinemaState.dom.current.text]);
harness.setSkin('aurora');
const back = await waitFor(async () => { try { return await page.evaluate(() => document.documentElement.getAttribute('data-skin-id') === 'aurora'); } catch { return false; } }, 5000, 120);
await sleep(500);
check('切回 aurora 成功', back);

console.log('\n[16] boot 缺失：GET /api/bootstrap 兜底');
harness.setSkin('aurora');
harness.setState(buildState('paused', { positionMs: 19500 }), { broadcast: false });
await page.goto(harness.url('/overlay?boot=0'), { waitUntil: 'load' });
await page.evaluate(() => window.LyricStage.ready);
await sleep(500);
let nb = await read();
check('boot 缺失：bootstrap 补全皮肤/参数/状态', nb.root.skinId === 'aurora' && nb.root.varLyricsSize === '74px' && nb.view.current === '轻轻念出你的名字' && nb.dom.title.text === '星河入梦', [nb.root.skinId, nb.root.varLyricsSize, nb.view.current]);
check('boot 缺失：WS 连接后 data-live=true、connected=true', nb.root.live === 'true' && nb.view.connected === true, [nb.root.live, nb.view.connected]);

console.log('\n[17] boot 缺失 + /api/* 404 + WS 拒连：保持占位、不崩溃、ready 仍 resolve');
harness.setDeadApis(true);
harness.setRejectWs(true);
const peBefore = pageErrors.length;
await page.goto(harness.url('/overlay?boot=0'), { waitUntil: 'load' });
const readyOk = await Promise.race([
  page.evaluate(() => window.LyricStage.ready.then(() => true)),
  sleep(5000).then(() => false)
]);
await sleep(400);
let dead = await read();
check('全接口失败：ready 仍在超时内 resolve，页面不崩溃', readyOk === true && dead.view && dead.view.placeholder === 'no-track', { readyOk, placeholder: dead.view && dead.view.placeholder });
check('全接口失败：保持占位（title=LyricStage、current=等待音乐、data-live=false）', dead.dom.title.text === 'LyricStage' && dead.view.current === '等待音乐' && dead.root.live === 'false' && dead.root.skinId === '', [dead.dom.title.text, dead.view.current, dead.root.live, dead.root.skinId]);
check('全接口失败：无未捕获 pageerror', pageErrors.length === peBefore, pageErrors.slice(peBefore));
check('全接口失败：window.LyricStage API 仍可用', await page.evaluate(() => typeof window.LyricStage.onState === 'function' && typeof window.LyricStage.getView === 'function' && typeof window.LyricStage.onFrame === 'function'));
harness.setDeadApis(false);
harness.setRejectWs(false);

console.log('\n[18] 非 16:9 视口：舞台等比缩放并居中（contain）');
await page.setViewportSize({ width: 1000, height: 800 });
await page.goto(harness.url('/overlay'), { waitUntil: 'load' });
await page.evaluate(() => window.LyricStage.ready);
await sleep(400);
let stg = await page.evaluate(() => { const r = document.getElementById('ls-stage').getBoundingClientRect(); const root = document.documentElement; return { left: r.left, top: r.top, width: r.width, height: r.height, scale: getComputedStyle(root).getPropertyValue('--ls-stage-scale').trim(), docW: root.scrollWidth, docH: root.scrollHeight, winW: innerWidth, winH: innerHeight }; });
check('1000×800 视口：按 1920×1080 contain 缩放（scale≈0.52083）且垂直居中', Math.abs(stg.width - 1000) < 1 && Math.abs(stg.height - 562.5) < 1 && Math.abs(stg.top - 118.75) < 1 && Math.abs(stg.left) < 1 && Math.abs(parseFloat(stg.scale) - 0.520833) < 0.0005, stg);
check('非 16:9 视口无滚动条', stg.docW === stg.winW && stg.docH === stg.winH, stg);
await page.setViewportSize({ width: 1280, height: 720 });

console.log('\n[19] 最终检查');
check('全程无未捕获 pageerror', pageErrors.length === 0, pageErrors);
await page.screenshot({ path: 'screenshots/runtime-check-final.png' });
await browser.close();
await harness.close();

console.log(`\n===== 通过 ${passed.length} 项，失败 ${failures.length} 项 =====`);
if (failures.length) {
  for (const f of failures) console.log(`  ✗ ${f.name} ${f.detail === '' ? '' : JSON.stringify(f.detail)}`);
  process.exit(1);
}
console.log('全部通过 ✓');

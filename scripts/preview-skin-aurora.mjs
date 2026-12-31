/*
 * 极光夜航 · 浏览器截图审阅 / preview.png 生成 / 运行时自检（临时脚本）
 * 用法：node scripts/preview-skin-aurora.mjs [--no-preview] [--shots]
 * 依赖：playwright-core + Edge，测试用 harness（test/fixtures/skin-harness.mjs）。
 * 最终验收仍以真实 server 为准；本脚本用于视觉迭代与回归。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startHarness, buildState } from '../test/fixtures/skin-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const OUT = path.join(ROOT, 'screenshots');
const SKIN = 'aurora';
const args = new Set(process.argv.slice(2));
const wantPreview = !args.has('--no-preview');
const wantShots = args.has('--shots');

fs.mkdirSync(OUT, { recursive: true });
const harness = await startHarness();
harness.setSkin(SKIN);
harness.setState(buildState('playing'), { broadcast: false });

const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--force-color-profile=srgb'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
const errors = [];
const missing404 = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => {
  if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text());
});
page.on('response', (res) => { if (res.status() >= 400) missing404.push(`${res.status()} ${res.url()}`); });

await page.goto(harness.url('/overlay'), { waitUntil: 'load' });
await page.evaluate(() => window.LyricStage.ready);
await page.waitForTimeout(1500); // 字体 + 入场动画

/* 透明叠加截图：确认透明画布与自带柔和阴影（omitBackground） */
await page.screenshot({ path: path.join(OUT, 'aurora-playing-transparent.png'), omitBackground: true });

/* 预览用夜航场景：以真实演示封面铺满视口作“直播画面”，再加一层夜色压暗 */
const BG = 'linear-gradient(180deg, rgba(3,7,14,.22) 0%, rgba(3,7,14,.4) 46%, rgba(3,7,14,.9) 100%), radial-gradient(1000px 560px at 72% 20%, rgba(84,120,160,.28), transparent 66%), #060a12 url("/demo/starlight.svg") 50% 30% / cover no-repeat';
async function setBg(css) {
  await page.evaluate((value) => {
    let el = document.getElementById('preview-bg');
    if (!el) { el = document.createElement('style'); el.id = 'preview-bg'; document.head.appendChild(el); }
    el.textContent = value;
  }, css);
}
const nightBg = `html { background: ${BG} !important; }`;
await setBg(nightBg);
await page.waitForTimeout(450);
const previewPath = path.join(ROOT, 'skins', SKIN, 'preview.png');
if (wantPreview) await page.screenshot({ path: previewPath });

/* 运行时 DOM 自检（真实布局在 #ls-stage 设计稿坐标内） */
const audit = await page.evaluate(() => {
  const stage = document.getElementById('ls-stage');
  const sr = stage.getBoundingClientRect();
  const scale = sr.width / 1920;
  const rel = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      x: Math.round((r.left - sr.left) / scale),
      y: Math.round((r.top - sr.top) / scale),
      w: Math.round(r.width / scale),
      h: Math.round(r.height / scale),
      bottom: Math.round((r.bottom - sr.top) / scale),
      right: Math.round((r.right - sr.left) / scale)
    };
  };
  const current = document.querySelector('[data-lyric="current"]');
  const root = document.documentElement;
  return {
    stage: { w: sr.width, h: sr.height, scale: Math.round(scale * 10000) / 10000 },
    root: {
      status: root.dataset.status, placeholder: root.dataset.placeholder, hasArt: root.dataset.hasArt,
      synced: root.dataset.synced, progressVar: getComputedStyle(root).getPropertyValue('--ls-progress').trim(),
      lineProgressVar: getComputedStyle(root).getPropertyValue('--ls-line-progress').trim(),
      lyricsSize: getComputedStyle(root).getPropertyValue('--lyricsSize').trim(),
      lyricsFont: getComputedStyle(root).getPropertyValue('--lyricsFont').trim()
    },
    fit: current ? current.style.getPropertyValue('--fit') || '(none)' : null,
    current: current ? { text: current.textContent, clientH: current.clientHeight, scrollH: current.scrollHeight } : null,
    rects: {
      card: rel('.card'), art: rel('.art'), vinyl: rel('.vinyl'), title: rel('.track__title'),
      current: rel('.current'), translation: rel('.translation'), next: rel('.next-row'),
      foot: rel('.card__foot'), stageCenter: null
    },
    overflow: {
      docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight,
      winW: innerWidth, winH: innerHeight, bodyOverflow: getComputedStyle(document.body).overflow
    },
    cardOpacity: getComputedStyle(document.querySelector('.card__bg')).opacity,
    textBindings: Array.from(document.querySelectorAll('[data-lyric]')).map((el) => ({ name: el.getAttribute('data-lyric'), empty: el.getAttribute('data-empty'), text: el.textContent.slice(0, 30) }))
  };
});

const report = { skin: SKIN, errors, preview: wantPreview ? previewPath : null, audit, states: [] };

async function shot(kind, opts = {}) {
  harness.setState(buildState(kind, opts), { broadcast: true });
  await page.waitForTimeout(1350);
  const file = path.join(OUT, `${SKIN}-${kind}.png`);
  await page.screenshot({ path: file });
  const info = await page.evaluate(() => {
    const root = document.documentElement;
    const stage = document.getElementById('ls-stage');
    const sr = stage.getBoundingClientRect();
    const scale = sr.width / 1920;
    const cur = document.querySelector('.current');
    let fit = null;
    let over = null;
    let card = null;
    const c = document.querySelector('.card');
    if (cur) {
      fit = cur.style.getPropertyValue('--fit') || '';
      over = { clientH: cur.clientHeight, scrollH: cur.scrollHeight };
    }
    if (c) {
      const r = c.getBoundingClientRect();
      card = { top: Math.round((r.top - sr.top) / scale), bottom: Math.round((r.bottom - sr.top) / scale), left: Math.round((r.left - sr.left) / scale), right: Math.round((r.right - sr.left) / scale) };
    }
    return {
      placeholder: root.dataset.placeholder, hasTrack: root.dataset.hasTrack, hasLyrics: root.dataset.hasLyrics,
      hasCurrent: root.dataset.hasCurrent, hasTranslation: root.dataset.hasTranslation, hasNext: root.dataset.hasNext,
      hasArt: root.dataset.hasArt, synced: root.dataset.synced, instrumental: root.dataset.instrumental,
      current: cur ? cur.textContent : '', translation: (document.querySelector('.translation') || {}).textContent || '',
      next: (document.querySelector('[data-lyric="next"]') || {}).textContent || '',
      title: (document.querySelector('[data-lyric="title"]') || {}).textContent || '',
      time: (document.querySelector('[data-lyric="time"]') || {}).textContent || '',
      fit, over, card
    };
  });
  report.states.push({ kind, file, info });
  return info;
}

if (wantShots) {
  for (const kind of ['paused', 'evening', 'long', 'prelude', 'no-track', 'loading', 'missing', 'instrumental', 'unsynced', 'art-error']) {
    await shot(kind);
  }
  /* 调参实时生效（不刷新页面）：skin 消息 → CSS 变量 / data-param */
  harness.setState(buildState('playing'), { broadcast: true });
  await page.waitForTimeout(900);
  harness.setParams(SKIN, { align: 'center', showArt: false, glassOpacity: 0.78 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(OUT, `${SKIN}-variant-centered-noart.png`) });
  const live = await page.evaluate(() => {
    const root = document.documentElement;
    const card = document.querySelector('.card').getBoundingClientRect();
    const stage = document.getElementById('ls-stage').getBoundingClientRect();
    return {
      align: root.getAttribute('data-param-align'),
      showArt: root.getAttribute('data-param-showart'),
      showArtKebabAlias: root.getAttribute('data-param-show-art'),
      glassOpacityVar: getComputedStyle(root).getPropertyValue('--glassOpacity').trim(),
      coverDisplay: getComputedStyle(document.querySelector('.cover-col')).display,
      cardLeft: Math.round((card.left - stage.left) / (stage.width / 1920)),
      cardRight: Math.round((card.right - stage.left) / (stage.width / 1920)),
      lineKey: root.getAttribute('data-line-key')
    };
  });
  report.variantLive = live;

  harness.setParams(SKIN, { accent: '#f29b6d', accentWarm: '#ffe2b8', glassOpacity: 0.9, radius: 10, cardWidth: 1600, align: 'left', showArt: true });
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(OUT, `${SKIN}-variant-warm.png`) });

  harness.setParams(SKIN, { accent: '#7fe6d2', accentWarm: '#f0cf9a', glassOpacity: 0.68, radius: 30, cardWidth: 1728, showArt: true, showTranslation: false, showNext: false, showProgress: false, showGlow: false, motion: 'off' });
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(OUT, `${SKIN}-variant-minimal.png`) });
  harness.resetParams(SKIN);
}

report.consoleErrors = errors;
report.missing404 = missing404;
fs.writeFileSync(path.join(OUT, `aurora-report.json`), JSON.stringify(report, null, 2), 'utf8');
console.log(`[aurora] preview=${wantPreview ? previewPath : '(skipped)'} errors=${errors.length} 404s=[${missing404.join(', ')}]`);
console.log('[aurora] audit=' + JSON.stringify(audit.root));
if (report.states.length) {
  for (const s of report.states) {
    console.log(`  ${s.kind.padEnd(12)} ph=${String(s.info.placeholder).padEnd(12)} cur="${s.info.current.slice(0, 18)}" fit=${s.info.fit || '-'} card=${s.info.card ? s.info.card.top + '..' + s.info.card.bottom : '-'} over=${s.info.over ? s.info.over.scrollH + '/' + s.info.over.clientH : '-'}`);
  }
  console.log('  live=' + JSON.stringify(report.variantLive));
}
if (errors.length) console.log('ERRORS:\n' + errors.join('\n'));

await browser.close();
await harness.close();
process.exit(errors.length ? 1 : 0);

/*
 * 胶片情书 · 浏览器截图审阅 / preview.png 生成 / 运行时自检（临时脚本）
 * 用法：node scripts/preview-skin-cinema.mjs [--no-preview] [--shots]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startHarness, buildState } from '../test/fixtures/skin-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const OUT = path.join(ROOT, 'screenshots');
const SKIN = 'cinema';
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
await page.waitForTimeout(1700);

async function setBg(css) {
  await page.evaluate((value) => {
    let el = document.getElementById('preview-bg');
    if (!el) { el = document.createElement('style'); el.id = 'preview-bg'; document.head.appendChild(el); }
    el.textContent = value;
  }, css);
}
const starry = 'linear-gradient(180deg, rgba(3,7,14,.22) 0%, rgba(3,7,14,.4) 46%, rgba(3,7,14,.9) 100%), radial-gradient(1000px 560px at 72% 20%, rgba(84,120,160,.28), transparent 66%), #060a12 url("/demo/starlight.svg") 50% 30% / cover no-repeat';
await setBg('html { background: #050403 !important; }');
await page.waitForTimeout(350);
await page.screenshot({ path: path.join(OUT, 'cinema-playing-transparent.png'), omitBackground: true });

const previewPath = path.join(ROOT, 'skins', SKIN, 'preview.png');
if (wantPreview) await page.screenshot({ path: previewPath });

const audit = await page.evaluate(() => {
  const stage = document.getElementById('ls-stage');
  const sr = stage.getBoundingClientRect();
  const scale = sr.width / 1920;
  const rel = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      x: Math.round((r.left - sr.left) / scale), y: Math.round((r.top - sr.top) / scale),
      w: Math.round(r.width / scale), h: Math.round(r.height / scale),
      bottom: Math.round((r.bottom - sr.top) / scale), right: Math.round((r.right - sr.left) / scale)
    };
  };
  const root = document.documentElement;
  const cur = document.querySelector('[data-lyric="current"]');
  return {
    stage: { w: sr.width, h: sr.height, scale: Math.round(scale * 10000) / 10000 },
    root: {
      status: root.dataset.status, placeholder: root.dataset.placeholder, hasArt: root.dataset.hasArt,
      synced: root.dataset.synced, progressVar: getComputedStyle(root).getPropertyValue('--ls-progress').trim(),
      backdropStyle: getComputedStyle(root).getPropertyValue('--backdropStyle').trim(),
      lyricSize: getComputedStyle(root).getPropertyValue('--lyricSize').trim()
    },
    current: cur ? { text: cur.textContent, clientH: cur.clientHeight, scrollH: cur.scrollHeight } : null,
    fit: cur ? (cur.style.getPropertyValue('--fit') || '(none)') : null,
    rects: {
      top: rel('.top'), center: rel('.lyric-stack'), current: rel('.current'), subtitle: rel('.subtitle-row'),
      next: rel('.neighbor--next'), prev: rel('.neighbor--prev'), ornament: rel('.ornament'),
      bottom: rel('.bottom'), progress: rel('.progress-row'), frame: rel('.cinema__frame')
    },
    overflow: { docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight, winW: innerWidth, winH: innerHeight }
  };
});

const report = { skin: SKIN, errors, preview: wantPreview ? previewPath : null, audit, states: [] };

async function shot(kind, opts = {}) {
  harness.setState(buildState(kind, opts), { broadcast: true });
  await page.waitForTimeout(1500);
  const file = path.join(OUT, `${SKIN}-${kind}.png`);
  await page.screenshot({ path: file });
  const info = await page.evaluate(() => {
    const root = document.documentElement;
    const stage = document.getElementById('ls-stage');
    const sr = stage.getBoundingClientRect();
    const scale = sr.width / 1920;
    const cur = document.querySelector('.current');
    const stack = document.querySelector('.lyric-stack').getBoundingClientRect();
    return {
      placeholder: root.dataset.placeholder, hasTrack: root.dataset.hasTrack, hasLyrics: root.dataset.hasLyrics,
      hasCurrent: root.dataset.hasCurrent, hasTranslation: root.dataset.hasTranslation, hasNext: root.dataset.hasNext,
      hasPrev: root.dataset.hasPrev, hasArt: root.dataset.hasArt, synced: root.dataset.synced,
      current: cur ? cur.textContent : '', translation: (document.querySelector('.subtitle') || {}).textContent || '',
      next: (document.querySelector('[data-lyric="next"]') || {}).textContent || '',
      prev: (document.querySelector('[data-lyric="prev"]') || {}).textContent || '',
      title: (document.querySelector('.top__title') || {}).textContent || '',
      time: (document.querySelector('.time') || {}).textContent || '',
      fit: cur ? (cur.style.getPropertyValue('--fit') || '') : '',
      curOver: cur ? { ch: cur.clientHeight, sh: cur.scrollHeight } : null,
      stack: { top: Math.round((stack.top - sr.top) / scale), bottom: Math.round((stack.bottom - sr.top) / scale) }
    };
  });
  report.states.push({ kind, file, info });
  return info;
}

if (wantShots) {
  for (const kind of ['paused', 'evening', 'long', 'prelude', 'no-track', 'loading', 'missing', 'instrumental', 'unsynced', 'art-error']) {
    await shot(kind);
  }

  harness.setState(buildState('playing'), { broadcast: true });
  await page.waitForTimeout(1100);

  harness.setParams(SKIN, { subtitleStyle: 'hand', translationSize: 30, lyricWeight: 480 });
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(OUT, `${SKIN}-variant-hand.png`) });
  const live = await page.evaluate(() => {
    const root = document.documentElement;
    return {
      subtitleStyle: root.getAttribute('data-param-subtitlestyle'),
      subtitleStyleAlias: root.getAttribute('data-param-subtitle-style'),
      translationSizeVar: getComputedStyle(root).getPropertyValue('--translationSize').trim(),
      subtitleFont: getComputedStyle(document.querySelector('.subtitle')).fontFamily,
      backdropStyle: root.getAttribute('data-param-backdropstyle')
    };
  });
  report.variantLive = live;

  harness.setParams(SKIN, { subtitleStyle: 'serif', translationSize: 27, lyricWeight: 520, backdropStyle: 'film', backdropOpacity: 0.96, grain: true });
  await page.waitForTimeout(1000);
  await page.screenshot({ path: path.join(OUT, `${SKIN}-variant-film.png`) });

  /* 纯透明模式：把直播间画面（演示封面铺底）放到 html 上，验证只留文字也清晰 */
  await setBg(`html { background: ${starry} !important; }`);
  harness.setParams(SKIN, { backdropStyle: 'none', grain: false });
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(OUT, `${SKIN}-variant-none.png`) });
  harness.resetParams(SKIN);
  await setBg('html { background: #050403 !important; }');
}

report.consoleErrors = errors;
report.missing404 = missing404;
fs.writeFileSync(path.join(OUT, 'cinema-report.json'), JSON.stringify(report, null, 2), 'utf8');
console.log(`[cinema] preview=${wantPreview ? previewPath : '(skipped)'} errors=${errors.length} 404s=[${missing404.join(', ')}]`);
console.log('[cinema] audit=' + JSON.stringify(audit.root) + ' rects=' + JSON.stringify(audit.rects));
if (report.states.length) {
  for (const s of report.states) {
    console.log(`  ${s.kind.padEnd(12)} ph=${String(s.info.placeholder).padEnd(12)} cur="${s.info.current.slice(0, 16)}" fit=${s.info.fit || '-'} stack=${s.info.stack.top}..${s.info.stack.bottom} over=${s.info.curOver ? s.info.curOver.sh + '/' + s.info.curOver.ch : '-'}`);
  }
  console.log('  live=' + JSON.stringify(report.variantLive));
}
if (errors.length) console.log('ERRORS:\n' + errors.join('\n'));

await browser.close();
await harness.close();
process.exit(errors.length ? 1 : 0);

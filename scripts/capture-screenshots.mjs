// 重新生成默认极简页截图（screenshots/lite.png）与纯歌词皮肤预览（skins/pure/preview.png）。
// 默认启动一个临时端口 + 临时数据目录，不影响正在运行的服务与配置；
// 如要截取正在运行的服务：LYRICSTAGE_URL=http://127.0.0.1:4318 node scripts/capture-screenshots.mjs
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
const OUT = path.join(ROOT, 'screenshots');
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

async function waitFor(fn, { timeout = 15000, interval = 100, label = '条件' } = {}) {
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
  throw new Error(`等待超时：${label}`);
}

async function main() {
  let child = null;
  let tmpDir = null;
  let base = process.env.LYRICSTAGE_URL ? process.env.LYRICSTAGE_URL.replace(/\/$/, '') : null;
  if (!base) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-shots-'));
    const port = await getFreePort();
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ['src/server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        LYRICSTAGE_NO_OPEN: '1',
        LYRICSTAGE_NO_SMTC: '1',
        LYRICSTAGE_DATA_DIR: tmpDir,
        LYRICSTAGE_LOG_LEVEL: 'warn',
      },
      stdio: 'ignore',
      windowsHide: true,
    });
    await waitFor(async () => (await fetch(base + '/api/health')).ok, { label: '临时服务启动' });
  }

  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then((r) => r.json());
  await post('/api/skin', { id: 'pure' });
  await post('/api/skin/params/reset', { id: 'pure' });
  await post('/api/stage/play', { demo: 'starlight' });
  await sleep(700);
  await post('/api/stage/seek', { positionMs: 46900 });

  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({
    executablePath: EDGE,
    headless: true,
    args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--force-color-profile=srgb'],
  });
  try {
    // 1) 极简页（1440×900）
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    await page.goto(base + '/lite/', { waitUntil: 'domcontentloaded' });
    await page.locator('#controls #lite-fontSize').waitFor({ timeout: 15000 });
    await page.waitForTimeout(3000);
    await page.screenshot({ path: path.join(OUT, 'lite.png') });
    console.log('captured screenshots/lite.png');
    await page.close();

    // 2) 纯歌词预览（直接截取极简页的 16:9 预览窗口，2x 像素）
    const prev = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    await prev.goto(base + '/lite/', { waitUntil: 'domcontentloaded' });
    await prev.locator('#controls #lite-fontSize').waitFor({ timeout: 15000 });
    await prev.waitForTimeout(3000);
    await prev.locator('.screen').screenshot({ path: path.join(ROOT, 'skins', 'pure', 'preview.png') });
    console.log('captured skins/pure/preview.png');
    await prev.close();
  } finally {
    await browser.close();
    if (child) {
      child.kill();
      await sleep(300);
    }
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
}

main().catch((err) => {
  console.error('截图失败：', err.message);
  process.exitCode = 1;
});

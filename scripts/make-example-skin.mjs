#!/usr/bin/env node
/**
 * LyricStage · 示例皮肤打包脚本
 * ---------------------------------------------------------------------------
 * 把 examples/skins/radio（深夜电台）源目录打包成可直接导入控制台的 .lskin：
 *   node scripts/make-example-skin.mjs
 *   node scripts/make-example-skin.mjs --src examples/skins/radio --out public/examples/lyricstage-radio.lskin
 *
 * 约定（见 docs/SKIN_FORMAT.md 与 docs/SKIN_PACK_GUIDE.md）：
 *   · .lskin 是 zip 包，skin.json / stage.html / style.css / skin.js / preset.json
 *     等文件必须直接位于 zip 根目录，不能多套一层文件夹；
 *   · preset.json = { params, customCss }，导入时由服务端应用到该皮肤并自动激活；
 *   · manifest 字段与参数在打包前用 src/skins.js 的 normalizeManifest 预校验。
 *
 * 不依赖网络与额外构建步骤（仅使用项目已有依赖 adm-zip）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const AdmZip = require('adm-zip');
const { normalizeManifest, coerceParams } = require('../src/skins.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--src' || a === '-s') out.src = argv[++i];
    else if (a === '--out' || a === '-o') out.out = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else if (!a.startsWith('-') && !out.src) out.src = a;
  }
  return out;
}

const args = parseArgs(process.argv);
if (args.help) {
  console.log('用法: node scripts/make-example-skin.mjs [--src examples/skins/radio] [--out public/examples/lyricstage-radio.lskin]');
  process.exit(0);
}

const srcDir = path.resolve(ROOT, args.src || 'examples/skins/radio');
const outFile = path.resolve(ROOT, args.out || 'public/examples/lyricstage-radio.lskin');
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');

if (!fs.existsSync(path.join(srcDir, 'skin.json'))) {
  console.error(`✗ 找不到皮肤源目录或 skin.json：${rel(srcDir)}`);
  process.exit(1);
}

const SKIP = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', 'README.md', '.gitkeep']);

function walk(dir, base = '') {
  const out = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    if (SKIP.has(ent.name)) continue;
    const abs = path.join(dir, ent.name);
    const relPath = base ? `${base}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...walk(abs, relPath));
    else if (ent.isFile()) out.push({ rel: relPath, abs });
  }
  return out;
}

let manifest;
try {
  const raw = JSON.parse(fs.readFileSync(path.join(srcDir, 'skin.json'), 'utf8').replace(/^\uFEFF/, ''));
  manifest = normalizeManifest(raw, { dir: srcDir });
} catch (err) {
  console.error(`✗ skin.json 校验失败：${err.message}`);
  process.exit(1);
}

const files = walk(srcDir);
const fileMap = new Map(files.map((f) => [f.rel, f]));
const required = [manifest.stage, ...manifest.styles, ...(manifest.script ? [manifest.script] : []), 'preset.json'];
for (const r of required) {
  if (!fileMap.has(r)) {
    console.error(`✗ 缺少必需文件：${r}（相对 ${rel(srcDir)}）`);
    process.exit(1);
  }
}

// preset.json 校验：参数必须全部合法（非法值回退默认），并保留 customCss
let preset;
try {
  const parsed = JSON.parse(fs.readFileSync(path.join(srcDir, 'preset.json'), 'utf8').replace(/^\uFEFF/, ''));
  preset = {
    params: coerceParams(manifest, parsed && parsed.params),
    customCss: typeof parsed?.customCss === 'string' ? parsed.customCss.slice(0, 30000) : '',
  };
} catch (err) {
  console.error(`✗ preset.json 解析失败：${err.message}`);
  process.exit(1);
}

// manifest.preview 若存在但文件缺失：明确提示（不阻塞，便于先打包后补图）
if (manifest.preview && !fileMap.has(manifest.preview)) {
  console.warn(`! manifest.preview 指向 ${manifest.preview}，但源目录尚无该文件；将跳过预览图打包（建议补齐 16:9 预览图后重跑）`);
}

// 安全检查：排除可执行文件与可疑路径
const BLOCKED_EXT = new Set(['.exe', '.bat', '.cmd', '.com', '.ps1', '.vbs', '.vbe', '.scr', '.msi', '.dll', '.node', '.jar', '.lnk', '.reg']);
for (const f of files) {
  if (BLOCKED_EXT.has(path.extname(f.rel).toLowerCase())) {
    console.error(`✗ 源目录包含不允许打包的文件：${f.rel}`);
    process.exit(1);
  }
  if (f.rel.startsWith('/') || f.rel.split('/').includes('..')) {
    console.error(`✗ 非法相对路径：${f.rel}`);
    process.exit(1);
  }
}

// 固定时间戳，保证重复打包内容稳定（zip 内条目顺序已按名称排序）
const FIXED_DATE = new Date('2026-01-01T00:00:00Z');
const zip = new AdmZip();
for (const f of files) {
  const data = fs.readFileSync(f.abs);
  const entry = zip.addFile(f.rel, data);
  entry.header.time = FIXED_DATE;
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
const buffer = zip.toBuffer();
fs.writeFileSync(outFile, buffer);

// 回读校验：根目录直接是 skin.json，无外层文件夹
const check = new AdmZip(buffer);
const entries = check.getEntries().filter((e) => !e.isDirectory).map((e) => e.entryName);
const hasRootManifest = entries.includes('skin.json');
const topDirs = new Set(entries.map((e) => (e.includes('/') ? e.split('/')[0] : '')));
const sha = crypto.createHash('sha256').update(buffer).digest('hex');

console.log(`✓ 已打包示例皮肤「${manifest.name}」(${manifest.id}) → ${rel(outFile)}`);
console.log(`  参数 ${manifest.params.length} 个 · 文件 ${entries.length} 个 · ${(buffer.length / 1024).toFixed(1)} KB · sha256 ${sha.slice(0, 16)}…`);
console.log(`  zip 根目录：${hasRootManifest ? 'skin.json 直接位于根目录 ✓' : 'skin.json 不在根目录 ✗'}`);
for (const e of entries) console.log(`   · ${e}  (${(check.getEntry(e).header.size / 1024).toFixed(1)} KB)`);
if (!hasRootManifest || topDirs.size > 1) {
  console.error('✗ 包结构校验失败');
  process.exit(1);
}
console.log('  导入方式：控制台「皮肤」页 → 导入皮肤包，选择该 .lskin；或 POST /api/skins/import');

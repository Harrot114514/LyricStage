'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const { SkinManager, SkinError } = require('../src/skins');
const { ConfigStore } = require('../src/config');
const { Logger } = require('../src/logger');

const ROOT = path.resolve(__dirname, '..');

function makeSkinFiles({ id = 'zz-test', name = '测试皮肤', accent = '#ff8800', withPreset = null } = {}) {
  const files = {
    'skin.json': JSON.stringify({
      format: 'lyricstage-skin',
      formatVersion: 1,
      id,
      name,
      subtitle: 'Test Skin',
      version: '1.2.3',
      author: 'tests',
      description: '仅供测试',
      stage: 'stage.html',
      styles: ['style.css'],
      preview: 'preview.png',
      params: [
        { key: 'accent', label: '主色', group: '色彩', type: 'color', default: accent },
        { key: 'size', label: '字号', group: '排版', type: 'range', default: 60, min: 20, max: 100, step: 1, unit: 'px', cssUnit: 'px' },
        { key: 'align', label: '对齐', group: '排版', type: 'select', default: 'left', options: [{ label: '左', value: 'left' }, { label: '右', value: 'right' }] },
        { key: 'showArt', label: '显示封面', group: '内容', type: 'toggle', default: true },
        { key: 'label', label: '文案', group: '内容', type: 'text', default: 'LIVE' },
      ],
    }),
    'stage.html': '<div class="test-stage"><div data-lyric="current"></div></div>',
    'style.css': '.test-stage{color:var(--accent);}',
    'preview.png': Buffer.from('89504e470d0a1a0a', 'hex'),
  };
  if (withPreset) files['preset.json'] = JSON.stringify(withPreset);
  return files;
}

function addFilesToZip(zip, files, prefix = '') {
  for (const [rel, data] of Object.entries(files)) {
    zip.addFile(prefix + rel, Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'));
  }
  return zip;
}

function makeEnv({ includeRealBuiltin = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-skins-'));
  const builtinDir = includeRealBuiltin ? path.join(ROOT, 'skins') : path.join(dir, 'builtin');
  const userDir = path.join(dir, 'user');
  if (!includeRealBuiltin) {
    fs.mkdirSync(path.join(builtinDir, 'aurora'), { recursive: true });
    fs.mkdirSync(path.join(builtinDir, 'cinema'), { recursive: true });
    const a = makeSkinFiles({ id: 'aurora', name: '极光', accent: '#7fe6d2' });
    const c = makeSkinFiles({ id: 'cinema', name: '电影', accent: '#f0cf9a' });
    for (const [rel, data] of Object.entries(a)) fs.writeFileSync(path.join(builtinDir, 'aurora', rel), data);
    for (const [rel, data] of Object.entries(c)) fs.writeFileSync(path.join(builtinDir, 'cinema', rel), data);
  }
  fs.mkdirSync(userDir, { recursive: true });
  const config = new ConfigStore(path.join(dir, 'config.json'));
  config.load();
  const manager = new SkinManager({ builtinDir, userDir, config, logger: new Logger({ console: false }) });
  return { dir, builtinDir, userDir, config, manager };
}

test('内置皮肤：5 套真实皮肤清单有效、文件齐全、每套至少 12 个参数；默认纯歌词', () => {
  const { manager } = makeEnv({ includeRealBuiltin: true });
  const skins = manager.list();
  assert.deepEqual(skins.map((s) => s.id), ['pure', 'aurora', 'cinema', 'neon', 'paper']);
  assert.equal(skins[0].name, '纯歌词');
  assert.equal(skins[0].params.find((p) => p.key === 'showTranslation').default, false);
  assert.equal(skins[0].params.find((p) => p.key === 'showBackdrop').default, false);
  for (const skin of skins) {
    assert.equal(skin.source, 'builtin');
    assert.ok(skin.params.length >= 12, `${skin.id} 参数数量应 ≥ 12`);
    assert.ok(skin.description.length > 0);
    const paramGroups = new Set(skin.params.map((p) => p.group));
    assert.ok(paramGroups.size >= 3, `${skin.id} 参数应分组`);
    for (const p of skin.params) {
      assert.ok(p.key && p.label && p.type, `${skin.id} 参数结构`);
      assert.ok(['color', 'range', 'select', 'toggle', 'text', 'font', 'textarea'].includes(p.type));
      assert.notEqual(skin.settings.params[p.key], undefined);
    }
  }
  assert.equal(manager.getActiveId(), 'pure');
  assert.ok(manager.get('aurora').previewExists);
});

test('参数合并、类型校验、clamp、重置与持久化', () => {
  const { manager, config, dir } = makeEnv({ includeRealBuiltin: true });
  const initial = manager.getSettings('aurora');
  assert.equal(initial.customCss, '');
  assert.equal(typeof initial.params.accent, 'string');
  const sizeKey = manager.get('aurora').manifest.params.find((p) => p.type === 'range' && p.key.toLowerCase().includes('size'))?.key || manager.get('aurora').manifest.params.find((p) => p.type === 'range').key;
  const before = initial.params[sizeKey];
  const next = manager.patchSettings('aurora', {
    params: { accent: '#123456', [sizeKey]: 1e9, unknownKey: 'ignored' },
    customCss: '.current { color: red; }',
  });
  assert.equal(next.params.accent, '#123456');
  assert.ok(next.params[sizeKey] > before, 'range 应被 clamp 到上限而不是被忽略');
  assert.equal(next.params.unknownKey, undefined);
  assert.equal(next.customCss, '.current { color: red; }');
  const reloaded = new ConfigStore(config.file);
  reloaded.load();
  assert.equal(reloaded.config.skinSettings.aurora.params.accent, '#123456');
  const defaults = manager.resetSettings('aurora');
  assert.notEqual(defaults.params.accent, '#123456');
  assert.equal(defaults.customCss, '');

  // 非法颜色/选项回退默认值
  const bad = manager.patchSettings('aurora', { params: { accent: 'not a color!!', align: 'nope' } });
  assert.equal(bad.params.accent, manager.getDefaults('aurora').accent);
});

test('导入、预设应用、导出包含 preset.json、覆盖与删除；内置不可删', async () => {
  const { manager, userDir, dir } = makeEnv();
  assert.equal(manager.getActiveId(), 'aurora');
  const zip = addFilesToZip(new AdmZip(), makeSkinFiles({
    id: 'zz-test', name: '测试皮肤', accent: '#112233',
    withPreset: { params: { accent: '#abcdef', size: 72, showArt: false }, customCss: '.custom{}' },
  }));
  const result = await manager.importZip(zip.toBuffer(), 'zz-test.lskin');
  assert.equal(result.skin.id, 'zz-test');
  assert.equal(result.activeSkin, 'zz-test');
  assert.equal(result.replaced, false);
  assert.equal(result.skin.settings.params.accent, '#abcdef');
  assert.equal(result.skin.settings.params.size, 72);
  assert.equal(result.skin.settings.params.showArt, false);
  assert.equal(result.skin.settings.customCss, '.custom{}');
  assert.ok(result.skin.previewUrl.endsWith('/preview.png'));
  assert.ok(fs.existsSync(path.join(userDir, 'zz-test', 'skin.json')));
  assert.equal(manager.getActiveId(), 'zz-test');

  // 覆盖（无 preset → 回退默认参数）
  const zip2 = addFilesToZip(new AdmZip(), makeSkinFiles({ id: 'zz-test', name: '测试皮肤 v2', accent: '#445566' }));
  const result2 = await manager.importZip(zip2.toBuffer());
  assert.equal(result2.replaced, true);
  assert.equal(result2.skin.name, '测试皮肤 v2');
  assert.equal(manager.get('zz-test').manifest.version, '1.2.3');
  assert.equal(result2.skin.settings.params.accent, '#445566');
  assert.equal(result2.skin.settings.customCss, '');

  // 套一层顶级目录也可导入
  const nested = addFilesToZip(new AdmZip(), makeSkinFiles({ id: 'zz-nested', accent: '#778899' }), 'my-folder/');
  const nestedResult = await manager.importZip(nested.toBuffer());
  assert.equal(nestedResult.skin.id, 'zz-nested');

  // 导出并检查 preset.json 与可再导入的清单
  const exported = manager.exportZip('zz-test');
  assert.match(exported.filename, /^zz-test\.lskin$/);
  const ez = new AdmZip(exported.buffer);
  const names = ez.getEntries().map((e) => e.entryName);
  assert.ok(names.includes('skin.json'));
  assert.ok(names.includes('preset.json'));
  const preset = JSON.parse(ez.readAsText('preset.json'));
  assert.equal(preset.params.accent, '#445566');

  // 内置 id 冲突
  const collide = addFilesToZip(new AdmZip(), makeSkinFiles({ id: 'aurora' }));
  await assert.rejects(() => manager.importZip(collide.toBuffer()), (err) => err instanceof SkinError && /内置皮肤冲突/.test(err.message) && err.status === 409);

  // zip-slip、可执行文件与缺失清单
  // 注意：AdmZip.addFile 会规整 `../`，这里直接改写 entryName 构造真实恶意包再 roundtrip。
  const slip = new AdmZip();
  slip.addFile('placeholder.txt', Buffer.from('x'));
  slip.getEntries()[0].entryName = '../evil.txt';
  const slipBuffer = new AdmZip(slip.toBuffer()).toBuffer();
  await assert.rejects(() => manager.importZip(slipBuffer), /不安全路径/);
  const exe = addFilesToZip(new AdmZip(), { ...makeSkinFiles({ id: 'zz-exe' }), 'payload.exe': 'MZ' });
  await assert.rejects(() => manager.importZip(exe.toBuffer()), /可执行文件/);
  await assert.rejects(() => manager.importZip(Buffer.from('not-a-zip')), /不是有效的 .lskin/);
  // 缺 stage 文件
  const missing = makeSkinFiles({ id: 'zz-missing' });
  delete missing['stage.html'];
  const missingZip = addFilesToZip(new AdmZip(), missing);
  await assert.rejects(() => manager.importZip(missingZip.toBuffer()), /缺少清单引用的文件/);

  // 删除非激活用户皮肤：不改变当前激活项
  const del = manager.deleteSkin('zz-test');
  assert.equal(del.activeSkin, 'zz-nested');
  assert.equal(manager.get('zz-test'), null);
  assert.equal(fs.existsSync(path.join(userDir, 'zz-test')), false);
  // 删除当前激活的用户皮肤：回退到内置
  const delActive = manager.deleteSkin('zz-nested');
  assert.equal(delActive.activeSkin, 'aurora');
  assert.equal(fs.existsSync(path.join(userDir, 'zz-nested')), false);
  assert.throws(() => manager.deleteSkin('aurora'), /内置皮肤不能删除/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('激活无效皮肤被拒绝；已保存皮肤被删后 reload 自动回退', () => {
  const { manager, config } = makeEnv();
  assert.throws(() => manager.setActive('missing'), /皮肤不存在/);
  config.config.activeSkin = 'ghost';
  manager.reload();
  assert.equal(manager.getActiveId(), 'aurora');
});

test('纯歌词 v1.1 → v1.2：旧保存设置迁移为舞台像素与各组件坐标（幂等）', () => {
  const { dir, builtinDir, userDir, config } = makeEnv({ includeRealBuiltin: true });
  try {
    config.config.skinSettings = {
      pure: {
        customCss: '',
        params: {
          align: 'left',
          showTranslation: true,
          textColor: '#dbb8ff',
          fontSize: 76,
          titleSize: 30,
          artistSize: 19,
          translationSize: 30,
          progressWidth: 460,
          bottomOffset: 120,
          horizontalPadding: 140,
        },
      },
    };
    config.save();
    const loaded = new ConfigStore(config.file);
    loaded.load();
    const manager = new SkinManager({ builtinDir, userDir, config: loaded, logger: new Logger({ console: false }) });
    const p = manager.getSettings('pure').params;
    assert.equal(p.stageWidth, 2560);
    assert.equal(p.stageHeight, 1440);
    assert.equal(p.align, 'left');
    assert.equal(p.textColor, '#dbb8ff', '样式设置保持');
    assert.equal(p.fontSize, 101, '76 × 4/3');
    assert.equal(p.titleSize, 40);
    assert.equal(p.artistSize, 25);
    assert.equal(p.translationSize, 40);
    assert.equal(p.progressWidth, 613);
    assert.equal(p.posProgressX, 187, '左对齐：X 取左边缘（旧左右边距 140 × 4/3）');
    assert.equal(p.posProgressY, 1280, '底部距离 120 × 4/3');
    assert.equal(p.posTranslationY, 1232);
    assert.equal(p.posCurrentY, 1148);
    assert.equal(p.posArtistY, 988);
    assert.equal(p.posTitleY, 944);
    for (const k of ['posTitleX', 'posArtistX', 'posCurrentX', 'posTranslationX', 'posProgressX']) assert.equal(p[k], 187);
    assert.equal(p.bottomOffset, undefined, '旧布局参数已移除');
    assert.equal(p.horizontalPadding, undefined);
    // 迁移结果已落盘
    const saved = JSON.parse(fs.readFileSync(config.file, 'utf8'));
    assert.equal(saved.skinSettings.pure.params.stageWidth, 2560);
    assert.equal(saved.skinSettings.pure.params.posProgressY, 1280);
    // 再次加载不会重复缩放
    const loaded2 = new ConfigStore(config.file);
    loaded2.load();
    const manager2 = new SkinManager({ builtinDir, userDir, config: loaded2, logger: new Logger({ console: false }) });
    const p2 = manager2.getSettings('pure').params;
    assert.equal(p2.fontSize, 101);
    assert.equal(p2.posProgressY, 1280);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

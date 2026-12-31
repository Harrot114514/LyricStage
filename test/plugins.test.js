'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PluginManager } = require('../src/plugins');
const { Logger } = require('../src/logger');

const ROOT = path.resolve(__dirname, '..');
const EXAMPLE = path.join(ROOT, 'examples', 'plugins', 'json-file-source');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-plugins-'));
  const pluginsDir = path.join(dir, 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.cpSync(EXAMPLE, path.join(pluginsDir, 'json-file-source'), { recursive: true });
  const manager = new PluginManager({ dirs: [pluginsDir], dataDir: dir, logger: new Logger({ console: false }) });
  return { dir, pluginsDir, manager };
}

test('插件加载与轮询：JSON 文件桥接读出歌曲并按 updatedAt 外推进度', async (t) => {
  const { dir, manager } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const plugins = await manager.load();
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0].id, 'json-file-source');
  assert.equal(plugins[0].status, 'running');
  assert.equal(plugins[0].sources.length, 1);
  const sources = manager.getSources();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].priority, 60);

  // 没有文件 → null
  assert.equal(await sources[0].poll(), null);

  const now = Date.now();
  fs.writeFileSync(path.join(dir, 'now-playing.json'), JSON.stringify({
    title: '星河入梦', artist: '林间晚风', album: '夜航手记',
    status: 'playing', positionMs: 5000, durationMs: 90000, updatedAt: now - 1000,
  }), 'utf8');
  const snap = await sources[0].poll();
  assert.equal(snap.status, 'playing');
  assert.equal(snap.track.title, '星河入梦');
  assert.ok(snap.positionMs >= 5900 && snap.positionMs < 6500);
  assert.equal(snap.durationMs, 90000);
  manager.reportPoll(sources[0].key, { ok: true, snapshot: snap });
  assert.equal(manager.getRuntimeStatus()[0].title, '星河入梦');
  assert.equal(manager.getRuntimeStatus()[0].status, 'running');

  // 暂停后不外推
  fs.writeFileSync(path.join(dir, 'now-playing.json'), JSON.stringify({ title: '星河入梦', status: 'paused', positionMs: 12000, updatedAt: now - 5000 }), 'utf8');
  const paused = await sources[0].poll();
  assert.equal(paused.status, 'paused');
  assert.equal(paused.positionMs, 12000);

  // 损坏 JSON → null 而不是抛错
  fs.writeFileSync(path.join(dir, 'now-playing.json'), '{broken', 'utf8');
  assert.equal(await sources[0].poll(), null);
});

test('坏插件隔离：不影响正常插件，重载后可恢复；异步 setup 给出明确错误', async (t) => {
  const { dir, pluginsDir, manager } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const badDir = path.join(pluginsDir, 'bad-plugin');
  fs.mkdirSync(badDir);
  fs.writeFileSync(path.join(badDir, 'plugin.json'), JSON.stringify({ id: 'bad-plugin', name: '坏插件', main: 'index.js' }));
  fs.writeFileSync(path.join(badDir, 'index.js'), "module.exports = { setup() { throw new Error('故意失败'); } };");
  const asyncDir = path.join(pluginsDir, 'async-plugin');
  fs.mkdirSync(asyncDir);
  fs.writeFileSync(path.join(asyncDir, 'plugin.json'), JSON.stringify({ id: 'async-plugin', name: '异步插件', main: 'index.js' }));
  fs.writeFileSync(path.join(asyncDir, 'index.js'), 'module.exports = { async setup() {} };');

  let plugins = await manager.load();
  assert.equal(plugins.length, 3);
  const bad = plugins.find((p) => p.id === 'bad-plugin');
  assert.equal(bad.status, 'error');
  assert.match(bad.error, /故意失败/);
  const asyncP = plugins.find((p) => p.id === 'async-plugin');
  assert.equal(asyncP.status, 'error');
  assert.match(asyncP.error, /同步函数/);
  assert.equal(plugins.find((p) => p.id === 'json-file-source').status, 'running');
  assert.equal(manager.getSources().length, 1);
  const rt = manager.getRuntimeStatus();
  assert.equal(rt.find((p) => p.id === 'bad-plugin').status, 'error');

  // 修复坏插件 → reload 后恢复
  fs.writeFileSync(path.join(badDir, 'index.js'), "module.exports = { setup(api) { api.log('info', 'fixed'); } };");
  plugins = await manager.reload();
  assert.equal(plugins.find((p) => p.id === 'bad-plugin').status, 'running');

  // 路径越界 main 被拒绝
  const escapeDir = path.join(pluginsDir, 'escape-plugin');
  fs.mkdirSync(escapeDir);
  fs.writeFileSync(path.join(escapeDir, 'plugin.json'), JSON.stringify({ id: 'escape-plugin', name: '越界', main: '../../evil.js' }));
  plugins = await manager.reload();
  const esc = plugins.find((p) => p.id === 'escape-plugin');
  assert.equal(esc.status, 'error');
  assert.match(esc.error, /不能指向插件目录之外/);
});

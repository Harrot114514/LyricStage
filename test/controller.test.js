'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { ConfigStore } = require('../src/config');
const { Controller } = require('../src/controller');
const { Logger } = require('../src/logger');

function tmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-ctrl-'));
  const store = new ConfigStore(path.join(dir, 'config.json'));
  store.load();
  return { dir, store };
}

function makeLogger() {
  return new Logger({ console: false, maxEntries: 200 });
}

async function waitFor(fn, { timeout = 3000, interval = 20 } = {}) {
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
  throw new Error(`waitFor 超时（最后值：${last instanceof Error ? last.message : JSON.stringify(last)}）`);
}

class FakeSmtc extends EventEmitter {
  constructor(snapshot = { available: true, status: 'running', sessions: [], windowSessions: [] }) {
    super();
    this.snapshot = snapshot;
    this.durations = [];
  }
  async start() {}
  async stop() {}
  getSnapshot() { return this.snapshot; }
  setSnapshot(snapshot) {
    this.snapshot = snapshot;
    this.emit('update', snapshot);
  }
  setDuration(appId, key, durationMs) { this.durations.push({ appId, key, durationMs }); }
}

class FakeLyrics {
  constructor() {
    this.calls = [];
    this.fetchCalls = [];
    this.resolveImpl = async (track) => ({
      provider: track.providerHint || 'netease',
      providerName: track.providerHint === 'netease' ? '网易云音乐' : 'Fake 歌词',
      id: `fake-${track.title}`,
      title: track.title,
      artist: track.artist,
      album: track.album,
      albumArt: `/cover/${encodeURIComponent(track.title)}.jpg`,
      durationMs: 200000,
      lines: [
        { timeMs: 0, text: `${track.title} · 第一句`, translation: 'first line', romaji: '' },
        { timeMs: 5000, text: `${track.title} · 第二句`, translation: 'second line', romaji: '' },
      ],
      synced: true,
      instrumental: false,
      attempts: [{ provider: 'netease', providerName: '网易云音乐', ok: true, reason: null }],
    });
    this.fetchImpl = async (provider, id) => ({
      provider,
      providerName: provider === 'netease' ? '网易云音乐' : provider,
      id,
      title: '手动选择',
      artist: '来源歌手',
      album: '来源专辑',
      albumArt: '/cover/manual.jpg',
      durationMs: 180000,
      lines: [
        { timeMs: 0, text: '手动第一句', translation: 'manual one', romaji: '' },
        { timeMs: 4000, text: '手动第二句', translation: 'manual two', romaji: '' },
      ],
      synced: true,
      instrumental: false,
    });
  }
  listProviders() { return [{ id: 'netease', name: '网易云音乐', available: true }, { id: 'lrclib', name: 'LRCLIB', available: true }]; }
  async search(provider, q) { return [{ provider, providerName: provider, id: '1', title: q, artist: 'A', album: '', durationMs: 1000, albumArt: '' }]; }
  async resolve(track, opts) { this.calls.push({ track, opts }); return this.resolveImpl(track, opts); }
  async fetchById(provider, id) { this.fetchCalls.push({ provider, id }); return this.fetchImpl(provider, id); }
  clearCache() {}
}

function makeController(overrides = {}) {
  const { store, dir } = tmpConfig();
  const smtc = overrides.smtc || new FakeSmtc();
  const lyrics = overrides.lyrics || new FakeLyrics();
  const controller = new Controller({
    configStore: store,
    lyricsService: lyrics,
    smtcSource: smtc,
    pluginManager: overrides.pluginManager || null,
    logger: makeLogger(),
    ...(overrides.controllerOptions || {}),
  });
  return { controller, store, smtc, lyrics, dir };
}

function edgeSession(title = 'B站直播') {
  return {
    appId: 'msedge', appName: 'MSEdge', providerHint: null, title, artist: '', album: '', albumArt: '',
    status: 'playing', positionMs: 1000, durationMs: 0, sourceAppId: 'MSEdge', timelineValid: false, positionSource: 'estimated', updatedAt: Date.now(),
  };
}

function neWindow(title = 'Lemon', artist = '米津玄師') {
  return {
    appId: 'cloudmusic.exe', appName: '网易云音乐', providerHint: 'netease', title, artist, album: '', albumArt: '',
    status: 'playing', positionMs: 0, durationMs: 0, timelineValid: false, positionSource: 'window', windowTitle: `${title} - ${artist}`, fallbackCandidate: true,
  };
}

function neSmtc(title = 'Lemon', artist = '米津玄師') {
  return {
    appId: 'cloudmusic.exe', appName: '网易云音乐', providerHint: 'netease', title, artist, album: 'BOOTLEG', albumArt: 'https://cover/x.jpg',
    status: 'playing', positionMs: 12345, durationMs: 255000, sourceAppId: 'cloudmusic.exe', timelineValid: true, positionSource: 'smtc', updatedAt: Date.now(),
  };
}

function neMemoryWindow(positionMs, status = 'playing', title = 'Lemon', artist = '米津玄師') {
  return {
    ...neWindow(title, artist),
    status,
    positionMs,
    timelineValid: true,
    positionSource: 'netease-memory',
    updatedAt: Date.now(),
    memoryPlaying: status === 'playing',
  };
}

test('点歌台：演示播放、暂停/继续、seek、歌词与状态', async (t) => {
  const { controller } = makeController();
  t.after(() => controller.stop());
  await controller.start();
  let state = await controller.playStage({ demo: 'starlight' });
  assert.equal(state.sourceMode, 'stage');
  assert.equal(state.nowPlaying.track.title, '星河入梦');
  assert.equal(state.nowPlaying.status, 'playing');
  assert.equal(state.lyrics.status, 'ready');
  assert.equal(state.lyrics.provider, 'demo');
  assert.equal(state.lyrics.lines.length, 17);
  assert.ok(state.lyrics.lines[1].translation);
  assert.equal(state.lyrics.locked, false);

  state = await controller.toggleStage();
  assert.equal(state.nowPlaying.status, 'paused');
  const pausedPos = state.nowPlaying.positionMs;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(controller.getState().nowPlaying.positionMs, pausedPos, '暂停后进度不应前进');

  state = await controller.seekStage(42000);
  assert.ok(state.nowPlaying.positionMs >= 42000 && state.nowPlaying.positionMs < 42500);

  state = await controller.toggleStage();
  assert.equal(state.nowPlaying.status, 'playing');
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(controller.getState().nowPlaying.positionMs > state.nowPlaying.positionMs);

  state = await controller.seekStage(999999);
  assert.equal(state.nowPlaying.positionMs, 90000);
});

test('自动捕获：音乐应用窗口兜底优先于浏览器 SMTC，随后 SMTC 出现时无缝升级', async (t) => {
  const smtc = new FakeSmtc({ available: true, status: 'running', sessions: [edgeSession()], windowSessions: [neWindow()] });
  const lyrics = new FakeLyrics();
  const { controller } = makeController({ smtc, lyrics });
  t.after(() => controller.stop());
  await controller.start();

  let state = await waitFor(() => {
    const s = controller.getState();
    return s.nowPlaying.track && s.lyrics.status === 'ready' ? s : null;
  });
  assert.equal(state.sourceMode, 'auto');
  assert.equal(state.nowPlaying.track.title, 'Lemon');
  assert.equal(state.nowPlaying.track.artist, '米津玄師');
  assert.equal(state.nowPlaying.positionSource, 'window');
  assert.equal(state.sources.smtc.fallbackActive, true);
  assert.equal(state.lyrics.providerName, '网易云音乐');
  assert.equal(lyrics.calls[0].track.key.startsWith('window:cloudmusic.exe:'), true);
  assert.equal(lyrics.calls[0].opts.providerHint, 'netease');
  // 窗口兜底开始于 0 附近，且随时间前进
  assert.ok(state.nowPlaying.positionMs < 2000);
  await new Promise((r) => setTimeout(r, 140));
  assert.ok(controller.getState().nowPlaying.positionMs > state.nowPlaying.positionMs);

  // 用户打开 SMTC 后：应切换到 SMTC 会话并带上真实进度/时长
  smtc.setSnapshot({ available: true, status: 'running', sessions: [edgeSession(), neSmtc()], windowSessions: [neWindow()] });
  state = await waitFor(() => {
    const s = controller.getState();
    return s.nowPlaying.track?.key.startsWith('smtc:') && s.lyrics.status === 'ready' ? s : null;
  });
  assert.equal(state.nowPlaying.positionSource, 'smtc');
  assert.equal(state.nowPlaying.positionMs, 12345);
  assert.equal(state.nowPlaying.durationMs, 255000);
  assert.equal(state.sources.smtc.fallbackActive, false);
  assert.equal(lyrics.calls.length, 1, '同一首歌从窗口兜底升级到 SMTC 不应重新取词');
  // 歌词回填时长给 SMTC 桥
  assert.equal(smtc.durations.length, 1);
  assert.equal(smtc.durations[0].durationMs, 200000);
});

test('自动捕获：只有浏览器媒体会话时使用它；窗口曲目切换会重置兜底时钟并重新取词', async (t) => {
  const smtc = new FakeSmtc({ available: true, status: 'running', sessions: [], windowSessions: [neWindow('第一首', '甲')] });
  const lyrics = new FakeLyrics();
  const { controller } = makeController({ smtc, lyrics });
  t.after(() => controller.stop());
  await controller.start();
  let state = await waitFor(() => {
    const s = controller.getState();
    return s.nowPlaying.track?.title === '第一首' && s.lyrics.status === 'ready' ? s : null;
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(controller.getState().nowPlaying.positionMs > state.nowPlaying.positionMs);

  smtc.setSnapshot({ available: true, status: 'running', sessions: [edgeSession()], windowSessions: [neWindow('第二首', '乙')] });
  state = await waitFor(() => {
    const s = controller.getState();
    return s.nowPlaying.track?.title === '第二首' && s.lyrics.status === 'ready' ? s : null;
  });
  assert.ok(state.nowPlaying.positionMs < 1500, '切歌后窗口兜底时钟重置');
  assert.equal(state.lyrics.lines[0].text, '第二首 · 第一句');
  assert.equal(smtc.durations.length, 0);

  // 没有音乐类来源时，浏览器会话也可以显示（未映射应用 → 通用来源）
  smtc.setSnapshot({ available: true, status: 'running', sessions: [edgeSession()], windowSessions: [] });
  state = await waitFor(() => {
    const s = controller.getState();
    return s.nowPlaying.track?.title === 'B站直播' && s.lyrics.status === 'ready' ? s : null;
  });
  assert.equal(state.nowPlaying.positionSource, 'estimated');
});

test('自动捕获：旧请求晚到不会覆盖新曲目歌词', async (t) => {
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const lyrics = new FakeLyrics();
  const original = lyrics.resolveImpl;
  lyrics.resolveImpl = async (track) => {
    if (track.title === '慢歌') {
      await firstGate;
      return {
        provider: 'netease', providerName: '网易云音乐', id: 'slow', title: '慢歌', artist: 'A', album: '', albumArt: '', durationMs: 10000,
        lines: [{ timeMs: 0, text: '慢歌的旧歌词', translation: '', romaji: '' }], synced: true, instrumental: false,
      };
    }
    return original(track);
  };
  const smtc = new FakeSmtc({ available: true, status: 'running', sessions: [], windowSessions: [neWindow('慢歌', 'A')] });
  const { controller } = makeController({ smtc, lyrics });
  t.after(() => controller.stop());
  await controller.start();
  await waitFor(() => controller.getState().lyrics.status === 'loading');
  smtc.setSnapshot({ available: true, status: 'running', sessions: [], windowSessions: [neWindow('快歌', 'B')] });
  await waitFor(() => {
    const s = controller.getState();
    return s.nowPlaying.track?.title === '快歌' && s.lyrics.status === 'ready';
  });
  releaseFirst();
  await new Promise((r) => setTimeout(r, 80));
  const s = controller.getState();
  assert.equal(s.nowPlaying.track.title, '快歌');
  assert.equal(s.lyrics.lines[0].text, '快歌 · 第一句');
});

test('自动捕获：同曲换源时进行中的歌词请求仍会生效（窗口 → SMTC）', async (t) => {
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const lyrics = new FakeLyrics();
  const original = lyrics.resolveImpl;
  lyrics.resolveImpl = async (track) => {
    if (track.title === '慢歌') {
      await firstGate;
      return {
        provider: 'netease', providerName: '网易云音乐', id: 'slow', title: '慢歌', artist: 'A/B', album: '', albumArt: '', durationMs: 10000,
        lines: [{ timeMs: 0, text: '慢歌的歌词', translation: '', romaji: '' }], synced: true, instrumental: false,
      };
    }
    return original(track);
  };
  // 窗口标题歌手写「A / B」，SMTC 只报「A」：仍应识别为同一首歌。
  const smtc = new FakeSmtc({ available: true, status: 'running', sessions: [], windowSessions: [neWindow('慢歌', 'A / B')] });
  const { controller } = makeController({ smtc, lyrics });
  t.after(() => controller.stop());
  await controller.start();
  await waitFor(() => controller.getState().lyrics.status === 'loading');
  smtc.setSnapshot({
    available: true, status: 'running',
    sessions: [{ ...neSmtc('慢歌', 'A'), status: 'paused', positionMs: 12345, durationMs: 10000 }],
    windowSessions: [neWindow('慢歌', 'A / B')],
  });
  await waitFor(() => controller.getState().nowPlaying.track?.key.startsWith('smtc:'));
  assert.equal(controller.getState().lyrics.status, 'loading', '同曲换源不应把进行中的请求丢掉');
  releaseFirst();
  const s = await waitFor(() => {
    const cur = controller.getState();
    return cur.lyrics.status === 'ready' && cur.lyrics.lines[0]?.text === '慢歌的歌词' ? cur : null;
  });
  assert.equal(lyrics.calls.length, 1);
  assert.equal(s.nowPlaying.track.key.startsWith('smtc:'), true);
  assert.equal(s.lyrics.locked, false);
});

test('网易云暂停：内存失效时继续停在窗口 + 最后真实进度，不换 key、不重取歌词', async (t) => {
  const smtc = new FakeSmtc({
    available: true,
    status: 'running',
    sessions: [edgeSession(), { ...neSmtc(), status: 'paused', positionMs: 99999, timelineValid: false, positionSource: 'estimated' }],
    windowSessions: [neMemoryWindow(30500, 'playing')],
    neteaseMemory: { available: true, rawSeconds: 30.5, positionMs: 30500, memoryPlaying: true, memoryStatus: 'playing', reason: null, updatedAt: Date.now() },
  });
  const lyrics = new FakeLyrics();
  const { controller } = makeController({ smtc, lyrics });
  t.after(() => controller.stop());
  await controller.start();
  let s = await waitFor(() => {
    const cur = controller.getState();
    return cur.nowPlaying.track?.title === 'Lemon' && cur.lyrics.status === 'ready' ? cur : null;
  });
  const keyBefore = s.nowPlaying.track.key;
  assert.equal(keyBefore.startsWith('window:cloudmusic.exe:'), true);
  assert.equal(lyrics.calls.length, 1);

  // 暂停：内存读数变成 -1，但同应用的 paused SMTC 会话仍在。
  smtc.setSnapshot({
    available: true, status: 'running',
    sessions: [edgeSession(), { ...neSmtc(), status: 'paused', positionMs: 99999, timelineValid: false, positionSource: 'estimated' }],
    windowSessions: [neWindow('Lemon', '米津玄師')],
    neteaseMemory: { available: false, rawSeconds: -1, positionMs: 0, memoryPlaying: false, memoryStatus: null, reason: 'raw_negative', updatedAt: Date.now() },
  });
  s = await waitFor(() => {
    const cur = controller.getState();
    return cur.nowPlaying.status === 'paused' && cur.nowPlaying.positionSource === 'window' ? cur : null;
  });
  assert.equal(s.nowPlaying.track.key, keyBefore, '暂停时不应从 window: 切到 smtc:');
  assert.equal(s.nowPlaying.positionMs, 30500, '应冻结在内存最后真实位置，而不是 SMTC 的估算位置');
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(controller.getState().nowPlaying.positionMs, 30500, '暂停期间不应伪造前进');
  assert.equal(controller.getState().lyrics.status, 'ready');
  assert.equal(controller.getState().lyrics.lines[0].text, 'Lemon · 第一句');
  assert.equal(lyrics.calls.length, 1, '暂停换源不应重新取词');
  assert.equal(controller.getState().sources.smtc.fallbackActive, true);
  assert.equal(controller.getState().sources.smtc.memoryActive, false);

  // 恢复：内存时间轴重新可用，key 仍是 window: 且歌词不重取。
  smtc.setSnapshot({
    available: true, status: 'running',
    sessions: [edgeSession(), { ...neSmtc(), status: 'paused', positionMs: 99999, timelineValid: false, positionSource: 'estimated' }],
    windowSessions: [neMemoryWindow(32000, 'playing')],
    neteaseMemory: { available: true, rawSeconds: 32, positionMs: 32000, memoryPlaying: true, memoryStatus: 'playing', reason: null, updatedAt: Date.now() },
  });
  s = await waitFor(() => {
    const cur = controller.getState();
    return cur.nowPlaying.status === 'playing' && cur.nowPlaying.positionSource === 'netease-memory' ? cur : null;
  });
  assert.equal(s.nowPlaying.positionMs, 32000);
  assert.equal(s.nowPlaying.track.key, keyBefore);
  assert.equal(lyrics.calls.length, 1);
  assert.equal(s.lyrics.status, 'ready');
});

test('自动捕获：暂停后所有来源消失时保留最后曲目与歌词，播放器关闭后回到 idle', async (t) => {
  const smtc = new FakeSmtc({
    available: true, status: 'running',
    sessions: [{ ...neSmtc(), status: 'paused', positionMs: 12345 }],
    windowSessions: [],
    neteaseMemory: { available: false, rawSeconds: -1, positionMs: 0, memoryPlaying: false, memoryStatus: null, reason: 'raw_negative', updatedAt: Date.now() },
  });
  const lyrics = new FakeLyrics();
  const { controller } = makeController({ smtc, lyrics, controllerOptions: { autoHoldGraceMs: 150, autoHoldPausedMs: 200 } });
  t.after(() => controller.stop());
  await controller.start();
  let s = await waitFor(() => {
    const cur = controller.getState();
    return cur.nowPlaying.status === 'paused' && cur.lyrics.status === 'ready' ? cur : null;
  });
  const keyBefore = s.nowPlaying.track.key;
  const posBefore = s.nowPlaying.positionMs;
  assert.equal(lyrics.calls.length, 1);

  // 暂停时 SMTC 会话和窗口都消失，但网易云进程还在（raw_negative 说明读到了进程内存）。
  smtc.setSnapshot({
    available: true, status: 'running', sessions: [], windowSessions: [],
    neteaseMemory: { available: false, rawSeconds: -1, positionMs: 0, memoryPlaying: false, memoryStatus: null, reason: 'raw_negative', updatedAt: Date.now() },
  });
  await new Promise((r) => setTimeout(r, 300));
  s = controller.getState();
  assert.equal(s.nowPlaying.track?.key, keyBefore, '暂停时来源短暂消失不应清空曲目');
  assert.equal(s.nowPlaying.status, 'paused');
  assert.equal(s.nowPlaying.positionMs, posBefore);
  assert.equal(s.lyrics.status, 'ready');
  assert.equal(s.lyrics.lines[0].text, 'Lemon · 第一句');
  assert.equal(lyrics.calls.length, 1);

  // 关闭网易云：进程不在了，过了宽限时间后回到 idle（歌词也清空）。
  smtc.setSnapshot({
    available: true, status: 'running', sessions: [], windowSessions: [],
    neteaseMemory: { available: false, rawSeconds: null, positionMs: 0, memoryPlaying: false, memoryStatus: null, reason: 'cloudmusic_not_running', updatedAt: Date.now() },
  });
  await waitFor(() => controller.getState().nowPlaying.track === null, { timeout: 2500 });
  await waitFor(() => controller.getState().lyrics.status === 'idle', { timeout: 2500 });
});

test('自动捕获：播放中所有来源消失时保留宽限后回到 idle', async (t) => {
  const smtc = new FakeSmtc({ available: true, status: 'running', sessions: [neSmtc()], windowSessions: [], neteaseMemory: { available: false, rawSeconds: -1, reason: 'raw_negative', updatedAt: Date.now() } });
  const lyrics = new FakeLyrics();
  const { controller } = makeController({ smtc, lyrics, controllerOptions: { autoHoldGraceMs: 220, autoHoldPausedMs: 1000 } });
  t.after(() => controller.stop());
  await controller.start();
  let s = await waitFor(() => {
    const cur = controller.getState();
    return cur.nowPlaying.status === 'playing' && cur.lyrics.status === 'ready' ? cur : null;
  });
  const keyBefore = s.nowPlaying.track.key;

  // 桥短暂空帧 / 窗口扫描空帧：先保留最后曲目，不立刻变 no-track。
  smtc.setSnapshot({
    available: true, status: 'running', sessions: [], windowSessions: [],
    neteaseMemory: { available: false, rawSeconds: -1, reason: 'raw_negative', updatedAt: Date.now() },
  });
  s = controller.getState();
  assert.equal(s.nowPlaying.track?.key, keyBefore, '来源短暂消失应先保留最后曲目');
  assert.equal(s.nowPlaying.status, 'paused');
  assert.equal(s.lyrics.status, 'ready');
  assert.equal(lyrics.calls.length, 1);

  await new Promise((r) => setTimeout(r, 120));
  assert.equal(controller.getState().nowPlaying.track?.key, keyBefore, '宽限期内仍保留');
  await waitFor(() => controller.getState().nowPlaying.track === null, { timeout: 2500 });
  await waitFor(() => controller.getState().lyrics.status === 'idle', { timeout: 2500 });
  assert.equal(lyrics.calls.length, 1);
});

test('网易云内存时间轴：真实进度、暂停冻结、seek、内存失效时冻结而不伪造前进', async (t) => {
  const smtc = new FakeSmtc({
    available: true,
    status: 'running',
    // 故意放一个「暂停/估算位置」的网易云 SMTC 会话：内存时间轴可用时应以内存为准。
    sessions: [edgeSession(), { ...neSmtc(), status: 'paused', positionMs: 99999, timelineValid: false, positionSource: 'estimated' }],
    windowSessions: [neMemoryWindow(30500, 'playing')],
    neteaseMemory: { available: true, rawSeconds: 30.5, positionMs: 30500, memoryPlaying: true, memoryStatus: 'playing', reason: null, updatedAt: Date.now() },
  });
  const lyrics = new FakeLyrics();
  const { controller } = makeController({ smtc, lyrics });
  t.after(() => controller.stop());
  await controller.start();
  let s = await waitFor(() => {
    const cur = controller.getState();
    return cur.nowPlaying.track?.title === 'Lemon' && cur.lyrics.status === 'ready' ? cur : null;
  });
  assert.equal(s.nowPlaying.positionSource, 'netease-memory');
  assert.equal(s.nowPlaying.positionMs, 30500);
  assert.equal(s.nowPlaying.status, 'playing');
  assert.equal(s.nowPlaying.durationMs, 200000, '时长由歌词结果补齐');
  assert.equal(s.sources.smtc.memoryActive, true);
  assert.equal(s.sources.smtc.fallbackActive, false);

  // 暂停：状态切换且进度冻结
  smtc.setSnapshot({
    available: true, status: 'running', sessions: [edgeSession()],
    windowSessions: [neMemoryWindow(31000, 'paused')],
    neteaseMemory: { available: true, rawSeconds: 31, positionMs: 31000, memoryPlaying: false, memoryStatus: 'paused', reason: null, updatedAt: Date.now() },
  });
  s = await waitFor(() => {
    const cur = controller.getState();
    return cur.nowPlaying.status === 'paused' ? cur : null;
  });
  assert.equal(s.nowPlaying.positionMs, 31000);
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(controller.getState().nowPlaying.positionMs, 31000, '暂停后不应自行前进');

  // 用户拖动进度后恢复播放
  smtc.setSnapshot({
    available: true, status: 'running', sessions: [edgeSession()],
    windowSessions: [neMemoryWindow(50000, 'playing')],
    neteaseMemory: { available: true, rawSeconds: 50, positionMs: 50000, memoryPlaying: true, memoryStatus: 'playing', reason: null, updatedAt: Date.now() },
  });
  s = await waitFor(() => {
    const cur = controller.getState();
    return cur.nowPlaying.status === 'playing' && cur.nowPlaying.positionMs === 50000 ? cur : null;
  });
  assert.equal(s.nowPlaying.positionSource, 'netease-memory');

  // 内存读取突然不可用：保留最后真实进度并暂停，不用本地时钟继续假走
  smtc.setSnapshot({ available: true, status: 'running', sessions: [edgeSession()], windowSessions: [neWindow('Lemon', '米津玄師')] });
  s = await waitFor(() => {
    const cur = controller.getState();
    return cur.nowPlaying.status === 'paused' && cur.sources.smtc.memoryActive === false ? cur : null;
  });
  assert.equal(s.nowPlaying.positionSource, 'window');
  assert.equal(s.nowPlaying.positionMs, 50000);
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(controller.getState().nowPlaying.positionMs, 50000, '内存失效后不应伪造前进');

  // 内存恢复：自动继续
  smtc.setSnapshot({
    available: true, status: 'running', sessions: [edgeSession()],
    windowSessions: [neMemoryWindow(52000, 'playing')],
    neteaseMemory: { available: true, rawSeconds: 52, positionMs: 52000, memoryPlaying: true, memoryStatus: 'playing', reason: null, updatedAt: Date.now() },
  });
  s = await waitFor(() => {
    const cur = controller.getState();
    return cur.nowPlaying.status === 'playing' && cur.nowPlaying.positionSource === 'netease-memory' ? cur : null;
  });
  assert.equal(s.nowPlaying.positionMs, 52000);

  // 切到新歌后若内存不可用，旧 latch 不适用于新曲目，退回窗口估算并重置
  smtc.setSnapshot({ available: true, status: 'running', sessions: [edgeSession()], windowSessions: [neWindow('新歌', '新歌手')] });
  s = await waitFor(() => {
    const cur = controller.getState();
    return cur.nowPlaying.track?.title === '新歌' && cur.nowPlaying.status === 'playing' ? cur : null;
  });
  assert.equal(s.nowPlaying.positionSource, 'window');
  assert.ok(s.nowPlaying.positionMs < 1500, '新曲目窗口兜底从 0 开始估算');
});

test('歌词覆盖：手动锁定会被记住，取消后回退自动匹配；歌词偏移实时生效', async (t) => {
  const smtc = new FakeSmtc({ available: true, status: 'running', sessions: [], windowSessions: [neWindow('Lemon', '米津玄師')] });
  const lyrics = new FakeLyrics();
  const { controller, store } = makeController({ smtc, lyrics });
  t.after(() => controller.stop());
  await controller.start();
  await waitFor(() => controller.getState().lyrics.status === 'ready');
  const key = controller.getState().nowPlaying.track.key;

  const lockedState = await controller.selectLyric('netease', '999');
  assert.equal(lockedState.lyrics.locked, true);
  assert.equal(lockedState.lyrics.providerName, '网易云音乐');
  assert.equal(lockedState.lyrics.lines[0].text, '手动第一句');
  assert.deepEqual(store.config.lyricOverrides[key], { provider: 'netease', id: '999' });
  assert.equal(lockedState.nowPlaying.track.title, 'Lemon', '锁定歌词不改变当前曲目元数据');

  const offset = controller.setOffset(350);
  assert.equal(offset.lyrics.offsetMs, 350);
  assert.equal(store.config.lyricOffsetMs, 350);

  await controller.clearOverride();
  await waitFor(() => controller.getState().lyrics.lines[0]?.text === 'Lemon · 第一句');
  assert.equal(store.config.lyricOverrides[key], undefined);
  assert.equal(controller.getState().lyrics.locked, false);
  assert.equal(controller.getState().lyrics.offsetMs, 350);
});

test('自动捕获：同曲换源时手动锁定的歌词和覆盖配置跟随迁移', async (t) => {
  const smtc = new FakeSmtc({ available: true, status: 'running', sessions: [], windowSessions: [neWindow('Lemon', '米津玄師')] });
  const lyrics = new FakeLyrics();
  const { controller, store } = makeController({ smtc, lyrics });
  t.after(() => controller.stop());
  await controller.start();
  await waitFor(() => controller.getState().lyrics.status === 'ready');
  const windowKey = controller.getState().nowPlaying.track.key;
  await controller.selectLyric('netease', '999');
  assert.equal(controller.getState().lyrics.locked, true);
  assert.deepEqual(store.config.lyricOverrides[windowKey], { provider: 'netease', id: '999' });

  smtc.setSnapshot({ available: true, status: 'running', sessions: [neSmtc()], windowSessions: [neWindow()] });
  let s = await waitFor(() => {
    const cur = controller.getState();
    return cur.nowPlaying.track?.key.startsWith('smtc:') ? cur : null;
  });
  const smtcKey = s.nowPlaying.track.key;
  assert.equal(s.lyrics.status, 'ready');
  assert.equal(s.lyrics.locked, true);
  assert.equal(s.lyrics.lines[0].text, '手动第一句');
  assert.equal(store.config.lyricOverrides[windowKey], undefined, '旧 key 的覆盖应迁移走');
  assert.deepEqual(store.config.lyricOverrides[smtcKey], { provider: 'netease', id: '999' });
  assert.equal(lyrics.fetchCalls.length, 1, '同曲换源不应重新抓取锁定歌词');

  await controller.clearOverride();
  s = await waitFor(() => {
    const cur = controller.getState();
    return cur.lyrics.status === 'ready' && cur.lyrics.locked === false ? cur : null;
  });
  assert.equal(s.lyrics.lines[0].text, 'Lemon · 第一句');
  assert.equal(store.config.lyricOverrides[smtcKey], undefined);
});

test('本地 LRC：没有当前歌曲时载入点歌台；有当前歌曲时可覆盖当前歌词', async (t) => {
  const smtc = new FakeSmtc({ available: true, status: 'running', sessions: [], windowSessions: [] });
  const { controller } = makeController({ smtc });
  t.after(() => controller.stop());
  await controller.start();

  let state = await controller.applyLocalLrc({
    lrc: '[ti:手写测试]\n[ar:测试歌手]\n[00:00.50]第一句\n[00:02.50]第二句',
    filename: 'hand.lrc',
    applyTo: 'auto',
  });
  assert.equal(state.sourceMode, 'stage');
  assert.equal(state.nowPlaying.track.title, '手写测试');
  assert.equal(state.nowPlaying.track.artist, '测试歌手');
  assert.equal(state.lyrics.provider, 'local');
  assert.equal(state.lyrics.lines.length, 2);

  // 当前曲目模式：仅本次生效
  state = await controller.applyLocalLrc({
    lrc: '[00:00.00]临时第一句\n[00:03.00]临时第二句',
    filename: 'temp.lrc',
    applyTo: 'current',
  });
  assert.equal(state.sourceMode, 'stage', '覆盖当前歌词不应切换模式');
  assert.equal(state.lyrics.lines[0].text, '临时第一句');
  assert.equal(state.lyrics.locked, true);
  // 再刷新一次（清除本次手工覆盖）应回到舞台自带歌词
  state = await controller.refreshLyrics({ clearManual: true });
  assert.equal(state.lyrics.lines[0].text, '第一句');
});

test('外部推流：接收自备歌词、进度外推、同曲更新歌词，以及自动匹配', async (t) => {
  const smtc = new FakeSmtc({ available: true, status: 'running', sessions: [], windowSessions: [] });
  const lyrics = new FakeLyrics();
  const { controller } = makeController({ smtc, lyrics });
  t.after(() => controller.stop());
  await controller.start();

  let state = await controller.ingest({
    title: '外部曲目', artist: 'API', positionMs: 1000, durationMs: 90000, status: 'playing',
    lyrics: '[00:00.00]外部一\n[00:02.00]外部二\n[00:04.00]外部三',
  });
  assert.equal(state.sourceMode, 'external');
  assert.equal(state.nowPlaying.positionSource, 'external');
  assert.equal(state.lyrics.provider, 'external');
  assert.equal(state.lyrics.lines.length, 3);
  assert.ok(state.nowPlaying.positionMs >= 1000 && state.nowPlaying.positionMs < 1600);
  assert.equal(lyrics.calls.length, 0, '自带歌词时不应联网匹配');
  await new Promise((r) => setTimeout(r, 130));
  assert.ok(controller.getState().nowPlaying.positionMs > state.nowPlaying.positionMs);

  // 同曲目更新歌词（不应被相同 track key 吞掉）
  state = await controller.ingest({
    title: '外部曲目', artist: 'API', status: 'paused', positionMs: 2000, durationMs: 90000,
    lyrics: { lrc: '[00:00.00]新版一\n[00:01.00]新版二', translation: '[00:00.00]new one\n[00:01.00]new two' },
  });
  await waitFor(() => controller.getState().lyrics.lines[0]?.text === '新版一');
  assert.equal(controller.getState().lyrics.lines[0].translation, 'new one');
  assert.equal(controller.getState().nowPlaying.status, 'paused');

  // 不传歌词的新曲目 → 自动匹配
  state = await controller.ingest({ title: '无歌词曲目', artist: 'API', status: 'playing', positionMs: 0, durationMs: 30000 });
  await waitFor(() => controller.getState().lyrics.status === 'ready' && controller.getState().nowPlaying.track.title === '无歌词曲目');
  assert.equal(controller.getState().lyrics.lines[0].text, '无歌词曲目 · 第一句');
  assert.equal(lyrics.calls.at(-1).track.providerHint, null);

  // activate:false 在其它模式下只更新缓存，不切模式
  await controller.setMode('auto');
  state = await controller.ingest({ title: '背景缓存', artist: 'API', activate: false, status: 'paused', lyrics: '[00:00.00]背景一' });
  assert.equal(state.sourceMode, 'auto');
  assert.equal(state.sources.external.title, '背景缓存');
});

test('模式切换与无效参数校验', async (t) => {
  const smtc = new FakeSmtc({ available: true, status: 'running', sessions: [], windowSessions: [] });
  const { controller } = makeController({ smtc });
  t.after(() => controller.stop());
  await controller.start();
  await assert.rejects(() => controller.setMode('nope'), /无效的播放源模式/);
  await assert.rejects(() => controller.playStage({ demo: 'missing' }), /演示曲目不存在/);
  await assert.rejects(() => controller.selectLyric('netease', '1'), /当前没有正在播放的歌曲/);
  await assert.rejects(() => controller.applyLocalLrc({ lrc: '   ' }), /有效的 \.lrc/);
  await assert.rejects(() => controller.applyLocalLrc({ lrc: '[00:01.00]x', applyTo: 'current' }), /当前没有正在播放的歌曲/);
  const state = await controller.setMode('stage');
  assert.equal(state.sourceMode, 'stage');
  assert.equal(state.nowPlaying.track.id ?? state.nowPlaying.track.title, '星河入梦');
  const back = await controller.setMode('auto');
  assert.equal(back.sourceMode, 'auto');
  assert.equal(back.nowPlaying.track, null);
});

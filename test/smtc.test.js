'use strict';

/**
 * SMTC source tests (mock bridge subprocess, no real player required).
 *   node --test test/smtc.test.js
 * Covers: app mapping, window-title parsing, normal/empty/multi sessions, window
 * fallback, zero-progress clock estimation, pause/resume, track switch, recovery,
 * bridge crash/restart limiting, fatal degradation, watchdog, noisy output, stop(),
 * duration override and the stabilizer state machine.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createSmtcSource,
  mapSourceApp,
  parseWindowTitle,
  normalizeWindows,
  buildWindowSessions,
  createTimelineStabilizer,
} = require('../src/sources/smtc');

const ROOT = path.resolve(__dirname, '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'smtc-mock-bridge.js');
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const SESSION_KEYS = [
  'appId', 'appName', 'providerHint', 'title', 'artist', 'album', 'albumArt', 'status',
  'positionMs', 'durationMs', 'sourceAppId', 'timelineValid', 'positionSource', 'updatedAt',
];

function makeSource(scenario, extra = {}) {
  const { env, ...rest } = extra;
  return createSmtcSource({
    rootDir: ROOT,
    logger: null,
    mockFixture: FIXTURE,
    scenario,
    env: { LYRICSTAGE_SMTC_MOCK_INTERVAL_MS: '40', ...(env || {}) },
    stopGraceMs: 60,
    startTimeoutMs: 2000,
    startupTimeoutMs: 5000,
    ...rest,
  });
}

function startMock(t, scenario, extra = {}) {
  const source = makeSource(scenario, extra);
  t.after(async () => {
    try {
      await source.stop();
    } catch {
      // ignore
    }
  });
  return source;
}

function waitForSnapshot(source, predicate, timeoutMs = 5000, label = '') {
  return new Promise((resolve, reject) => {
    const current = source.getSnapshot();
    if (predicate(current)) {
      resolve(current);
      return;
    }
    let timer;
    const onUpdate = (snap) => {
      if (!predicate(snap)) return;
      cleanup();
      resolve(snap);
    };
    const cleanup = () => {
      clearTimeout(timer);
      source.off('update', onUpdate);
    };
    timer = setTimeout(() => {
      cleanup();
      const snap = source.getSnapshot();
      reject(new Error(
        `等待快照超时（${timeoutMs}ms${label ? `，${label}` : ''}）：status=${snap.status} message=${snap.message} ` +
        `sessions=${JSON.stringify(snap.sessions.map((s) => ({ title: s.title, status: s.status, positionMs: s.positionMs, positionSource: s.positionSource })))}`,
      ));
    }, timeoutMs);
    source.on('update', onUpdate);
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-smtc-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
  return dir;
}

function readSpawnCount(logPath) {
  try {
    return fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).length;
  } catch {
    return 0;
  }
}

// ── pure functions: app mapping / title parsing ──────────────────────────────

test('应用映射：已知播放器、宽松 sourceAppId、未知进程名', () => {
  const cases = [
    ['cloudmusic.exe', 'cloudmusic.exe', '网易云音乐', 'netease'],
    ['CloudMusic.exe', 'cloudmusic.exe', '网易云音乐', 'netease'],
    ['D:\\CloudMusic\\cloudmusic.exe', 'cloudmusic.exe', '网易云音乐', 'netease'],
    ['网易云音乐', 'cloudmusic.exe', '网易云音乐', 'netease'],
    ['CloudMusic', 'cloudmusic.exe', '网易云音乐', 'netease'],
    ['QQMusic.exe', 'qqmusic.exe', 'QQ音乐', 'qq'],
    ['Tencent.QQMusic_8wekyb3d8bbwe!App', 'qqmusic.exe', 'QQ音乐', 'qq'],
    ['KuGou.exe', 'kugou.exe', '酷狗音乐', 'kugou'],
    ['KuGouMusic.exe', 'kugou.exe', '酷狗音乐', 'kugou'],
    ['C:\\Program Files\\KuGou\\KuGou.exe', 'kugou.exe', '酷狗音乐', 'kugou'],
    ['kwmusic.exe', 'kwmusic.exe', '酷我音乐', 'kuwo'],
    ['KWMusicLite.exe', 'kwmusic.exe', '酷我音乐', 'kuwo'],
    ['Spotify.exe', 'spotify.exe', 'Spotify', 'spotify'],
    ['SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify', 'spotify.exe', 'Spotify', 'spotify'],
    ['foobar2000.exe', 'foobar2000.exe', 'foobar2000', null],
    ['MusicBee.exe', 'musicbee.exe', 'MusicBee', null],
    ['AIMP.exe', 'aimp.exe', 'AIMP', null],
    ['AppleMusic.exe', 'applemusic.exe', 'Apple Music', null],
    ['AppleInc.AppleMusicWin_nzyj5cx40ttqa!App', 'applemusic.exe', 'Apple Music', null],
    ['LXMusic.exe', 'lxmusic.exe', 'LX Music', null],
    ['C:\\Program Files\\SomePlayer\\PotPlayerMini64.exe', 'potplayermini64.exe', 'PotPlayerMini64', null],
    ['Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic', 'microsoft.zunemusic', 'Microsoft.ZuneMusic', null],
    ['', 'unknown', '未知应用', null],
  ];
  for (const [input, appId, appName, providerHint] of cases) {
    const got = mapSourceApp(input);
    assert.equal(got.appId, appId, `appId for ${input}`);
    assert.equal(got.appName, appName, `appName for ${input}`);
    assert.equal(got.providerHint, providerHint, `providerHint for ${input}`);
    if (input === '' || input.includes('PotPlayer') || input.includes('ZuneMusic')) assert.equal(got.known, false, `known for ${input}`);
    else assert.equal(got.known, true, `known for ${input}`);
  }
});

test('窗口标题解析：网易云实测格式、后缀、多段、shell 标题', () => {
  let r = parseWindowTitle('白線を渡って - seatrus', '网易云音乐');
  assert.equal(r.title, '白線を渡って');
  assert.equal(r.artist, 'seatrus');
  assert.equal(r.parsed, true);
  assert.equal(r.isShell, false);
  assert.equal(r.windowTitle, '白線を渡って - seatrus');

  r = parseWindowTitle('晴天 - 周杰伦 - 网易云音乐', '网易云音乐');
  assert.equal(r.title, '晴天');
  assert.equal(r.artist, '周杰伦');
  assert.equal(r.windowTitle, '晴天 - 周杰伦 - 网易云音乐');

  r = parseWindowTitle('七里香 - 周杰伦 - QQ音乐', 'QQ音乐');
  assert.equal(r.title, '七里香');
  assert.equal(r.artist, '周杰伦');

  r = parseWindowTitle('白線を渡って - seatrus | Spotify', 'Spotify');
  assert.equal(r.title, '白線を渡って');
  assert.equal(r.artist, 'seatrus');

  // Multi-segment: first segment = title, the rest joined = artist.
  r = parseWindowTitle('A - B - C', '');
  assert.equal(r.title, 'A');
  assert.equal(r.artist, 'B - C');

  // En dash / em dash separators.
  r = parseWindowTitle('Song Title – Artist Name', '');
  assert.equal(r.title, 'Song Title');
  assert.equal(r.artist, 'Artist Name');

  // Single segment: keep as title, artist empty, not parsed.
  r = parseWindowTitle('只有歌名', '');
  assert.equal(r.title, '只有歌名');
  assert.equal(r.artist, '');
  assert.equal(r.parsed, false);
  assert.equal(r.isShell, false);

  // App-shell titles are ignored.
  for (const shell of ['网易云音乐', '网易云音乐 - 网易云音乐', 'QQ音乐', 'Spotify', 'Spotify Free', '酷狗音乐', 'Apple Music', 'LX Music', '洛雪音乐']) {
    r = parseWindowTitle(shell, 'Spotify');
    assert.equal(r.isShell, true, `shell: ${shell}`);
  }

  // Empty title.
  r = parseWindowTitle('   ', '网易云音乐');
  assert.equal(r.isShell, true);
  assert.equal(r.title, '');
});

test('normalizeWindows / buildWindowSessions：去 shell、优先解析成功窗口、补兜底字段', () => {
  const raw = [
    { appId: 'cloudmusic.exe', appName: '网易云音乐', providerHint: 'netease', windowTitle: '网易云音乐', title: '网易云音乐', artist: '' },
    { appId: 'cloudmusic.exe', appName: '网易云音乐', providerHint: 'netease', windowTitle: '晴天 - 周杰伦 - 网易云音乐', title: '晴天', artist: '周杰伦' },
    { appId: 'qqmusic.exe', appName: 'QQ音乐', providerHint: 'qq', windowTitle: '七里香 - 周杰伦', title: '七里香', artist: '周杰伦' },
    { appId: 'kwmusic.exe', appName: '酷我音乐', providerHint: 'kuwo', windowTitle: '酷我音乐', title: '酷我音乐', artist: '' },
    { appId: 'explorer.exe', appName: 'explorer', providerHint: null, windowTitle: '晴天 - 周杰伦', title: '晴天', artist: '周杰伦' },
    { appId: 'cloudmusic.exe', appName: '网易云音乐', providerHint: 'netease', windowTitle: '晴天 - 周杰伦 - 网易云音乐', title: '晴天', artist: '周杰伦' },
  ];
  const windows = normalizeWindows(raw);
  assert.deepEqual(windows.map((w) => [w.appId, w.title, w.artist]), [
    ['cloudmusic.exe', '晴天', '周杰伦'],
    ['qqmusic.exe', '七里香', '周杰伦'],
  ]);
  assert.deepEqual(Object.keys(windows[0]).sort(), ['appId', 'appName', 'artist', 'providerHint', 'title', 'windowTitle'].sort());

  const now = 1700000000000;
  const fallback = buildWindowSessions(windows, now);
  assert.equal(fallback.length, 2);
  for (const w of fallback) {
    assert.equal(w.fallbackCandidate, true);
    assert.equal(w.status, 'playing');
    assert.equal(w.positionMs, 0);
    assert.equal(w.durationMs, 0);
    assert.equal(w.timelineValid, false);
    assert.equal(w.positionSource, 'window');
    assert.equal(w.updatedAt, now);
    assert.equal(w.album, '');
    assert.equal(w.albumArt, null);
    assert.equal(w.windowTitle, w.windowTitle);
  }
});

// ── stabilizer state machine (deterministic, no timers) ──────────────────────

test('稳定器单元：零进度估算 → 暂停冻结 → 恢复继续 → 切歌归零', () => {
  const st = createTimelineStabilizer();
  const sample = (now, status = 'playing', extra = {}) => st.update('s', {
    status, positionMs: 0, durationMs: 240000, trackId: 'A', ...extra,
  }, now);

  let r = sample(1000);
  assert.equal(r.positionSource, 'smtc');
  assert.equal(r.timelineValid, true);
  assert.equal(r.positionMs, 0);
  r = sample(2000);
  assert.equal(r.positionSource, 'smtc');
  r = sample(2600); // 1600ms without raw advance -> estimated, anchored at t=1000
  assert.equal(r.positionSource, 'estimated');
  assert.equal(r.timelineValid, false);
  assert.equal(r.positionMs, 1600);
  r = sample(3000);
  assert.equal(r.positionMs, 2000);

  r = sample(3200, 'paused');
  assert.equal(r.positionSource, 'estimated');
  assert.equal(r.positionMs, 2200);
  r = sample(5000, 'paused');
  assert.equal(r.positionMs, 2200, '暂停期间估算位置冻结');
  r = sample(6000, 'playing');
  assert.equal(r.positionMs, 2200, '恢复播放从冻结位置继续');
  r = sample(6500, 'playing');
  assert.equal(r.positionMs, 2700);
  assert.equal(r.positionSource, 'estimated');

  // Track switch: new trackId resets to the new raw anchor (0) and estimates from 0.
  r = st.update('s', { status: 'playing', positionMs: 0, durationMs: 200000, trackId: 'B' }, 7000);
  assert.equal(r.positionSource, 'smtc');
  assert.equal(r.positionMs, 0);
  r = st.update('s', { status: 'playing', positionMs: 0, durationMs: 200000, trackId: 'B' }, 8500);
  assert.equal(r.positionSource, 'smtc');
  r = st.update('s', { status: 'playing', positionMs: 0, durationMs: 200000, trackId: 'B' }, 8600);
  assert.equal(r.positionSource, 'estimated');
  assert.equal(r.positionMs, 1600, '切歌后估算从 0 重新计时');
});

test('稳定器单元：SMTC 正常进度始终采用；倒退触发估算；进度恢复后切回 smtc', () => {
  const st = createTimelineStabilizer();
  const smtc = st.update('a', { status: 'playing', positionMs: 10000, durationMs: 240000, trackId: 'X' }, 0);
  assert.equal(smtc.positionSource, 'smtc');
  assert.equal(smtc.positionMs, 10000);
  assert.equal(smtc.timelineValid, true);
  let r = st.update('a', { status: 'playing', positionMs: 10500, durationMs: 240000, trackId: 'X' }, 500);
  assert.equal(r.positionMs, 10500);
  r = st.update('a', { status: 'playing', positionMs: 11000, durationMs: 240000, trackId: 'X' }, 1000);
  assert.equal(r.positionMs, 11000);
  // Backward jump: invalid timeline, continue the local clock from the trusted anchor.
  r = st.update('a', { status: 'playing', positionMs: 5000, durationMs: 240000, trackId: 'X' }, 1500);
  assert.equal(r.positionSource, 'estimated');
  assert.equal(r.timelineValid, false);
  assert.equal(r.positionMs, 11500);

  // Zero-progress NetEase → estimated, then raw starts reporting true position.
  const st2 = createTimelineStabilizer();
  const at = (now, pos) => st2.update('z', { status: 'playing', positionMs: pos, durationMs: 240000, trackId: 'Z' }, now);
  r = at(0, 0);
  assert.equal(r.positionSource, 'smtc');
  r = at(1600, 0);
  assert.equal(r.positionSource, 'estimated');
  assert.equal(r.positionMs, 1600);
  r = at(1700, 0);
  r = at(1800, 1800); // big jump not counted as a plausible advance yet
  assert.equal(r.positionSource, 'estimated');
  r = at(1900, 1900); // first plausible advance, aligned with estimate
  assert.equal(r.positionSource, 'estimated');
  r = at(2000, 2000); // second plausible advance, aligned → back to smtc
  assert.equal(r.positionSource, 'smtc');
  assert.equal(r.timelineValid, true);
  assert.equal(r.positionMs, 2000);
  r = at(2500, 2500);
  assert.equal(r.positionSource, 'smtc');
  assert.equal(r.positionMs, 2500);
});

test('稳定器单元：duration 缺失时 timelineValid=false 且不覆写来源；时长可被 setDuration 补齐', () => {
  const st = createTimelineStabilizer();
  let r = st.update('k', { status: 'playing', positionMs: 1000, durationMs: 0, trackId: 'T' }, 0);
  assert.equal(r.positionSource, 'smtc');
  assert.equal(r.timelineValid, false);
  assert.equal(r.durationMs, 0);
  r = st.update('k', { status: 'playing', positionMs: 1400, durationMs: 0, trackId: 'T' }, 400);
  assert.equal(r.positionSource, 'smtc');
  assert.equal(r.durationMs, 0);
  // Duration discovered later: sticky until track changes, and positions clamp to it.
  r = st.update('k', { status: 'playing', positionMs: 1800, durationMs: 2500, trackId: 'T' }, 800);
  assert.equal(r.durationMs, 2500);
  assert.equal(r.timelineValid, true);
  r = st.update('k', { status: 'playing', positionMs: 3000, durationMs: 2500, trackId: 'T' }, 1200);
  assert.equal(r.positionMs, 2500, '位置按 duration 截断');
  assert.equal(r.durationMs, 2500);
  assert.equal(r.positionSource, 'smtc');
});

// ── mock bridge integration: basic snapshots ─────────────────────────────────

test('正常会话解析：字段齐全、SMTC 进度优先、封面缓存、窗口不混入 sessions', async (t) => {
  const source = startMock(t, 'normal');
  await source.start();
  const snap = await waitForSnapshot(source, (s) => s.status === 'running' && s.sessions.length === 1);

  assert.equal(snap.available, true);
  assert.equal(snap.status, 'running');
  assert.equal(snap.message, '');
  assert.ok(snap.updatedAt > 0);
  assert.deepEqual(Object.keys(snap).sort(), ['available', 'lastMemory', 'message', 'neteaseMemory', 'sessions', 'status', 'updatedAt', 'windowSessions', 'windows'].sort());
  assert.equal(snap.neteaseMemory.available, false);
  assert.equal(snap.neteaseMemory.reason, 'not_reported');
  assert.equal(snap.lastMemory, null);

  const s = snap.sessions[0];
  assert.deepEqual(Object.keys(s).sort(), SESSION_KEYS.slice().sort(), '会话字段严格遵循契约');
  assert.equal(s.appId, 'cloudmusic.exe');
  assert.equal(s.appName, '网易云音乐');
  assert.equal(s.providerHint, 'netease');
  assert.equal(s.title, '晴天');
  assert.equal(s.artist, '周杰伦');
  assert.equal(s.album, '叶惠美');
  assert.equal(s.sourceAppId, 'CloudMusic.exe');
  assert.equal(s.status, 'playing');
  assert.equal(s.durationMs, 269000);
  assert.equal(s.timelineValid, true);
  assert.equal(s.positionSource, 'smtc');
  assert.ok(s.positionMs >= 30500 && s.positionMs < 60000, `positionMs=${s.positionMs}`);
  assert.equal(s.updatedAt, snap.updatedAt);
  assert.equal(s.albumArt, TINY_PNG);

  // Window fallback lives only in windows / windowSessions.
  assert.equal(snap.windows.length, 1);
  assert.deepEqual(snap.windows[0], {
    appId: 'cloudmusic.exe', appName: '网易云音乐', providerHint: 'netease',
    windowTitle: '晴天 - 周杰伦', title: '晴天', artist: '周杰伦',
  });
  assert.equal(snap.windowSessions.length, 1);
  assert.equal(snap.windowSessions[0].fallbackCandidate, true);
  assert.equal(snap.windowSessions[0].status, 'playing');
  assert.equal(snap.windowSessions[0].positionSource, 'window');
  assert.equal(snap.windowSessions[0].positionMs, 0);
  assert.equal(snap.windowSessions[0].durationMs, 0);
  assert.equal(snap.windowSessions[0].timelineValid, false);
  assert.equal(snap.windowSessions[0].updatedAt, snap.updatedAt);
  assert.equal(snap.windowSessions[0].positionSource, 'window');
  assert.equal(snap.windowSessions[0].memoryPlaying, undefined);
  assert.equal(snap.windowSessions[0].memoryRawSeconds, undefined);

  // The bridge only sends albumArt when it changes; Node must keep it cached for the track.
  const firstPos = s.positionMs;
  const later = await waitForSnapshot(source, (x) => x.sessions[0] && x.sessions[0].albumArt === TINY_PNG && x.sessions[0].positionMs >= firstPos + 80);
  assert.equal(later.sessions[0].albumArt, TINY_PNG);
  assert.equal(later.sessions[0].positionSource, 'smtc');
  assert.ok(later.sessions[0].positionMs > firstPos);
  assert.equal(later.windows.length, 1);
  assert.equal(later.windowSessions.length, 1);
});

test('多会话：正在播放优先排序（playing → paused → stopped）', async (t) => {
  const source = startMock(t, 'multi');
  await source.start();
  const snap = await waitForSnapshot(source, (s) => s.status === 'running' && s.sessions.length === 3);
  assert.deepEqual(snap.sessions.map((s) => s.appId), ['cloudmusic.exe', 'spotify.exe', 'foobar2000.exe']);
  assert.deepEqual(snap.sessions.map((s) => s.status), ['playing', 'paused', 'stopped']);
  assert.equal(snap.sessions[0].positionSource, 'smtc');
  assert.ok(snap.sessions[0].positionMs >= 10000);
  assert.equal(snap.sessions[1].positionMs, 42000);
  assert.equal(snap.sessions[1].title, 'Blinding Lights');
  assert.equal(snap.sessions[1].positionSource, 'smtc');
  assert.equal(snap.sessions[2].title, 'Old Song');
  assert.equal(snap.sessions[2].providerHint, null);
});

test('无会话：桥正常运行但 sessions 为空（不是错误）', async (t) => {
  const source = startMock(t, 'empty');
  await source.start();
  const snap = await waitForSnapshot(source, (s) => s.status === 'running');
  assert.equal(snap.available, true);
  assert.equal(snap.status, 'running');
  assert.equal(snap.message, '');
  assert.deepEqual(snap.sessions, []);
  assert.deepEqual(snap.windows, []);
  assert.deepEqual(snap.windowSessions, []);
  assert.ok(snap.updatedAt > 0);
});

test('窗口兜底：SMTC 为空时提供 windows + windowSessions（不混入 sessions）', async (t) => {
  const source = startMock(t, 'windowonly');
  await source.start();
  const snap = await waitForSnapshot(source, (s) => s.status === 'running' && s.windows.length === 2);
  assert.equal(snap.sessions.length, 0, 'SMTC 会话保持为空');
  assert.deepEqual(snap.windows, [
    { appId: 'cloudmusic.exe', appName: '网易云音乐', providerHint: 'netease', windowTitle: '晴天 - 周杰伦 - 网易云音乐', title: '晴天', artist: '周杰伦' },
    { appId: 'qqmusic.exe', appName: 'QQ音乐', providerHint: 'qq', windowTitle: '七里香 - 周杰伦', title: '七里香', artist: '周杰伦' },
  ]);
  assert.equal(snap.windowSessions.length, 2);
  for (const w of snap.windowSessions) {
    assert.equal(w.fallbackCandidate, true);
    assert.equal(w.status, 'playing');
    assert.equal(w.positionMs, 0);
    assert.equal(w.durationMs, 0);
    assert.equal(w.timelineValid, false);
    assert.equal(w.positionSource, 'window');
    assert.equal(w.updatedAt, snap.updatedAt);
  }
  assert.equal(snap.windowSessions[0].appName, '网易云音乐');
  assert.equal(snap.windowSessions[0].title, '晴天');
  assert.equal(snap.windowSessions[0].artist, '周杰伦');
});

// ── timing scenarios (run concurrently to keep the suite fast) ───────────────

test('进度稳定器（mock 场景：默认阈值，并发）', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('网易云零进度：playing 但 position 恒为 0 → 本地时钟估算', { timeout: 12000 }, async (t) => {
      const source = startMock(t, 'zero');
      await source.start();
      const initial = await waitForSnapshot(source, (s) => s.status === 'running' && s.sessions.length === 1);
      assert.equal(initial.sessions[0].status, 'playing');
      assert.equal(initial.sessions[0].durationMs, 240000);

      const estimated = await waitForSnapshot(source, (s) => s.sessions[0]?.positionSource === 'estimated', 5000, '进入估算');
      const es = estimated.sessions[0];
      assert.equal(es.status, 'playing');
      assert.equal(es.timelineValid, false);
      assert.equal(es.positionSource, 'estimated');
      assert.ok(es.positionMs >= 1400 && es.positionMs < 4000, `估算起点应接近 stallMs（实际 ${es.positionMs}）`);

      const grown = await waitForSnapshot(source, (s) => s.sessions[0]?.positionSource === 'estimated' && s.sessions[0].positionMs >= es.positionMs + 400, 3000, '估算前进');
      assert.ok(grown.sessions[0].positionMs > es.positionMs);
      assert.equal(grown.sessions[0].timelineValid, false);
      assert.ok(grown.sessions[0].positionMs < 240000);
    }),

    t.test('暂停冻结、恢复继续（估算模式下）', { timeout: 12000 }, async (t) => {
      const source = startMock(t, 'pause');
      await source.start();
      await waitForSnapshot(source, (s) => s.sessions[0]?.positionSource === 'estimated', 5000, '进入估算');

      const pausedSnap = await waitForSnapshot(source, (s) => s.sessions[0]?.status === 'paused', 4000, '暂停');
      const pausedPos = pausedSnap.sessions[0].positionMs;
      assert.equal(pausedSnap.sessions[0].positionSource, 'estimated');
      assert.equal(pausedSnap.sessions[0].timelineValid, false);
      assert.ok(pausedPos >= 1800, `暂停位置应已累计（实际 ${pausedPos}）`);

      await delay(300);
      const stillPaused = source.getSnapshot();
      assert.equal(stillPaused.sessions[0].status, 'paused');
      assert.equal(stillPaused.sessions[0].positionMs, pausedPos, '暂停期间估算位置必须冻结');

      const resumed = await waitForSnapshot(source, (s) => s.sessions[0]?.status === 'playing', 4000, '恢复播放');
      assert.equal(resumed.sessions[0].positionSource, 'estimated');
      assert.ok(resumed.sessions[0].positionMs >= pausedPos, '恢复后从冻结位置继续');
      assert.ok(resumed.sessions[0].positionMs <= pausedPos + 400, '恢复瞬间不应前跳');

      const advanced = await waitForSnapshot(source, (s) => s.sessions[0]?.status === 'playing' && s.sessions[0].positionMs >= pausedPos + 400, 3000, '恢复后前进');
      assert.equal(advanced.sessions[0].positionSource, 'estimated');
      assert.ok(advanced.sessions[0].positionMs > pausedPos);
      assert.equal(advanced.sessions[0].timelineValid, false);
    }),

    t.test('切歌重置：新歌估算从 0 重新计时', { timeout: 12000 }, async (t) => {
      const source = startMock(t, 'switch');
      const observed = [];
      source.on('update', (s) => observed.push({ at: Date.now(), snap: s }));
      await source.start();
      await waitForSnapshot(source, (s) => s.sessions[0]?.title === '晴天', 3000, '第一首');
      let bFirstSeenAt = null;
      await waitForSnapshot(source, (s) => {
        if (s.sessions[0]?.title === '七里香' && bFirstSeenAt === null) bFirstSeenAt = Date.now();
        return s.sessions[0]?.title === '七里香' && s.sessions[0].positionSource === 'estimated';
      }, 6000, '第二首进入估算');
      const now = Date.now();
      const snap = source.getSnapshot();
      const s = snap.sessions[0];
      assert.equal(s.title, '七里香');
      assert.equal(s.artist, '周杰伦');
      assert.equal(s.durationMs, 299000);
      assert.equal(s.positionSource, 'estimated');
      assert.equal(s.timelineValid, false);
      assert.equal(observed.filter((o) => o.snap.status === 'running').every((o) => o.snap.sessions.length === 1), true);
      // Estimate restarted at the new track's first observation, not the old track's clock.
      const sinceB = now - bFirstSeenAt;
      assert.ok(s.positionMs >= sinceB - 700 && s.positionMs <= sinceB + 500, `位置=${s.positionMs} 距切歌=${sinceB}ms`);
      assert.ok(s.positionMs < 3500, '不得继承上一首的累计位置');
    }),

    t.test('SMTC 进度恢复可用后自动切回 smtc', { timeout: 12000 }, async (t) => {
      const source = startMock(t, 'recover');
      await source.start();
      await waitForSnapshot(source, (s) => s.sessions[0]?.positionSource === 'estimated', 5000, '先进入估算');
      const recovered = await waitForSnapshot(source, (s) => s.sessions[0]?.positionSource === 'smtc' && s.sessions[0]?.timelineValid === true, 5000, '恢复 smtc');
      assert.ok(recovered.sessions[0].positionMs >= 2300, `恢复后位置=${recovered.sessions[0].positionMs}`);
      const after = await waitForSnapshot(source, (s) => s.sessions[0]?.positionSource === 'smtc' && s.sessions[0].positionMs > recovered.sessions[0].positionMs + 100, 3000, '恢复后继续采用 smtc');
      assert.equal(after.sessions[0].timelineValid, true);
    }),

    t.test('网易云内存时间轴：前进 → 暂停冻结 → 恢复 → 向前/向后 seek', { timeout: 16000 }, async (t) => {
      const source = startMock(t, 'memory-progress');
      await source.start();

      // Playing + advancing: windowSessions switch to the real memory timeline.
      const first = await waitForSnapshot(source, (s) => s.windowSessions[0]?.positionSource === 'netease-memory' && s.windowSessions[0]?.status === 'playing' && s.windowSessions[0]?.positionMs >= 60500, 5000, '内存进度前进');
      const fw = first.windowSessions[0];
      assert.equal(first.sessions.length, 0, '仍不产生 SMTC 会话');
      assert.equal(first.windows.length, 1, '原始 windows 列表保持原样');
      assert.equal(fw.appId, 'cloudmusic.exe');
      assert.equal(fw.appName, '网易云音乐');
      assert.equal(fw.providerHint, 'netease');
      assert.equal(fw.title, '晴天');
      assert.equal(fw.artist, '周杰伦');
      assert.equal(fw.fallbackCandidate, true);
      assert.equal(fw.timelineValid, true);
      assert.equal(fw.positionSource, 'netease-memory');
      assert.equal(fw.status, 'playing');
      assert.equal(fw.memoryPlaying, true);
      assert.equal(typeof fw.memoryRawSeconds, 'number');
      assert.ok(fw.positionMs >= 60500 && fw.positionMs < 62000);
      assert.equal(first.neteaseMemory.available, true);
      assert.equal(first.neteaseMemory.reason, null);
      assert.equal(first.neteaseMemory.memoryStatus, 'playing');
      assert.equal(first.neteaseMemory.targetOffset, '0x1D8A930');
      assert.equal(first.neteaseMemory.cached, true);
      assert.equal(first.neteaseMemory.processId, 4242);
      assert.ok(Math.abs(first.neteaseMemory.positionMs - first.neteaseMemory.rawSeconds * 1000) < 2);

      // Pause: raw stops advancing at 61.0s; ~1.2s later status becomes paused, position kept.
      const paused = await waitForSnapshot(source, (s) => s.windowSessions[0]?.status === 'paused' && s.windowSessions[0]?.positionSource === 'netease-memory', 5000, '暂停判定');
      assert.equal(paused.windowSessions[0].positionMs, 61000);
      assert.equal(paused.windowSessions[0].memoryPlaying, false);
      assert.equal(paused.windowSessions[0].timelineValid, true);
      assert.equal(paused.neteaseMemory.available, true);
      assert.equal(paused.neteaseMemory.rawSeconds, 61);
      assert.equal(paused.neteaseMemory.memoryStatus, 'paused');
      assert.equal(paused.neteaseMemory.memoryPlaying, false);
      await delay(250);
      const stillPaused = source.getSnapshot();
      assert.equal(stillPaused.windowSessions[0].status, 'paused');
      assert.equal(stillPaused.windowSessions[0].positionMs, 61000, '暂停期间保留最后进度，不继续走');

      // Resume: raw advances again → playing, position continues.
      const resumed = await waitForSnapshot(source, (s) => s.windowSessions[0]?.status === 'playing' && s.windowSessions[0]?.positionSource === 'netease-memory' && s.windowSessions[0]?.positionMs >= 61200, 5000, '恢复播放');
      assert.ok(resumed.windowSessions[0].positionMs >= 61200 && resumed.windowSessions[0].positionMs < 65000);
      assert.equal(resumed.neteaseMemory.memoryStatus, 'playing');
      assert.equal(resumed.windowSessions[0].memoryPlaying, true);

      // Forward seek (~62s → 150s): still playing, position jumps forward.
      const seeked = await waitForSnapshot(source, (s) => s.windowSessions[0]?.positionSource === 'netease-memory' && s.windowSessions[0]?.status === 'playing' && s.windowSessions[0]?.positionMs >= 150000, 5000, '向前 seek');
      assert.equal(seeked.neteaseMemory.memoryStatus, 'playing');
      assert.ok(seeked.neteaseMemory.rawSeconds >= 150);
      assert.ok(seeked.neteaseMemory.rawSeconds < 160);

      // Backward seek (~151s → 20s): still playing, position jumps back.
      const back = await waitForSnapshot(source, (s) => s.windowSessions[0]?.positionSource === 'netease-memory' && s.windowSessions[0]?.status === 'playing' && s.windowSessions[0]?.positionMs >= 20000 && s.windowSessions[0]?.positionMs < 40000, 5000, '向后 seek');
      assert.equal(back.neteaseMemory.memoryStatus, 'playing');
      assert.ok(back.neteaseMemory.rawSeconds >= 20 && back.neteaseMemory.rawSeconds < 40);
    }),

    t.test('内存时间轴 -1 无效：始终回退 window，不输出假进度', { timeout: 8000 }, async (t) => {
      const source = startMock(t, 'memory-invalid');
      await source.start();
      const snap = await waitForSnapshot(source, (s) => s.status === 'running' && s.neteaseMemory.reason === 'raw_negative', 3000, 'raw_negative');
      assert.equal(snap.neteaseMemory.available, false);
      assert.equal(snap.neteaseMemory.rawSeconds, -1);
      assert.equal(snap.neteaseMemory.positionMs, null);
      assert.equal(snap.neteaseMemory.memoryPlaying, null);
      assert.equal(snap.neteaseMemory.memoryStatus, null);
      assert.equal(snap.neteaseMemory.lastMemory, null);
      assert.equal(snap.lastMemory, null);
      assert.equal(snap.neteaseMemory.targetOffset, '0x1D8A930');
      const w = snap.windowSessions[0];
      assert.equal(w.positionSource, 'window');
      assert.equal(w.status, 'playing');
      assert.equal(w.positionMs, 0);
      assert.equal(w.durationMs, 0);
      assert.equal(w.timelineValid, false);
      assert.equal(w.memoryPlaying, undefined);
      assert.equal(w.memoryRawSeconds, undefined);
      await delay(300);
      const later = source.getSnapshot();
      assert.equal(later.windowSessions[0].positionSource, 'window');
      assert.equal(later.windowSessions[0].positionMs, 0, '无效内存值不得产生任何进度');
      assert.equal(later.neteaseMemory.available, false);
    }),

    t.test('内存时间轴由可用→无效→恢复：windowSessions 在 netease-memory 与 window 间正确切换', { timeout: 10000 }, async (t) => {
      const source = startMock(t, 'memory-toggle');
      await source.start();
      const mem = await waitForSnapshot(source, (s) => s.windowSessions[0]?.positionSource === 'netease-memory' && s.windowSessions[0]?.status === 'playing', 3000, '内存可用');
      assert.equal(mem.neteaseMemory.available, true);
      assert.ok(mem.windowSessions[0].positionMs >= 30000);

      // Invalid phase (-1): full fallback, memory diagnostics reset.
      const fallback = await waitForSnapshot(source, (s) => s.neteaseMemory.reason === 'raw_negative', 3000, '-1 回退');
      assert.equal(fallback.neteaseMemory.available, false);
      assert.equal(fallback.neteaseMemory.rawSeconds, -1);
      assert.equal(fallback.neteaseMemory.positionMs, null);
      assert.equal(fallback.neteaseMemory.memoryPlaying, null);
      // The last valid position/status is preserved for callers that want to freeze.
      assert.ok(fallback.neteaseMemory.lastMemory, 'lastMemory 应保留最近一次有效位置');
      assert.equal(fallback.neteaseMemory.lastMemory.memoryStatus, 'playing');
      assert.ok(fallback.neteaseMemory.lastMemory.positionMs >= 30000);
      assert.ok(fallback.neteaseMemory.lastMemory.rawSeconds >= 30);
      assert.deepEqual(fallback.lastMemory, fallback.neteaseMemory.lastMemory);
      const fw = fallback.windowSessions[0];
      assert.equal(fw.positionSource, 'window');
      assert.equal(fw.status, 'playing');
      assert.equal(fw.positionMs, 0);
      assert.equal(fw.durationMs, 0);
      assert.equal(fw.timelineValid, false);
      assert.equal(fw.memoryPlaying, undefined);
      assert.equal(fw.memoryRawSeconds, undefined);

      // Available again: state was reset, so it re-acquires the new timeline (~45s+) as playing.
      const again = await waitForSnapshot(source, (s) => s.neteaseMemory.available === true && s.windowSessions[0]?.positionSource === 'netease-memory', 4000, '恢复可用');
      assert.equal(again.neteaseMemory.memoryStatus, 'playing');
      assert.ok(again.windowSessions[0].positionMs >= 45000, `恢复后位置=${again.windowSessions[0].positionMs}`);
      assert.equal(again.windowSessions[0].memoryPlaying, true);
      assert.ok(again.lastMemory.positionMs >= 45000, 'lastMemory 随新的有效采样更新');
    }),
  ]);
});

// ── failure handling ──────────────────────────────────────────────────────────

test('缺失原生桥：start() 不抛错，降级为 unavailable 且给出构建指引', async (t) => {
  const savedMock = process.env.LYRICSTAGE_SMTC_MOCK;
  const savedBridge = process.env.LYRICSTAGE_SMTC_BRIDGE;
  delete process.env.LYRICSTAGE_SMTC_MOCK;
  delete process.env.LYRICSTAGE_SMTC_BRIDGE;
  const source = createSmtcSource({
    rootDir: ROOT,
    bridgePath: path.join('native', 'SmtcBridge', 'bin', '__definitely_missing__.exe'),
    logger: null,
  });
  t.after(async () => {
    await source.stop();
    if (savedMock !== undefined) process.env.LYRICSTAGE_SMTC_MOCK = savedMock;
    if (savedBridge !== undefined) process.env.LYRICSTAGE_SMTC_BRIDGE = savedBridge;
  });
  try {
    const snap = await source.start();
    assert.equal(snap.available, false);
    assert.equal(snap.status, 'unavailable');
    assert.equal(snap.sessions.length, 0);
    assert.equal(snap.windows.length, 0);
    assert.equal(snap.windowSessions.length, 0);
    assert.match(snap.message, /未找到 SMTC 原生桥|仅支持 Windows/);
    if (process.platform === 'win32') assert.match(snap.message, /build:smtc/);
    assert.deepEqual(source.getSnapshot(), snap);
  } finally {
    if (savedMock !== undefined) process.env.LYRICSTAGE_SMTC_MOCK = savedMock;
    if (savedBridge !== undefined) process.env.LYRICSTAGE_SMTC_BRIDGE = savedBridge;
  }
});

test('原生桥致命错误（SMTC_UNAVAILABLE）：降级 unavailable，不重启', async (t) => {
  const dir = tempDir(t);
  const logPath = path.join(dir, 'spawns.log');
  const source = startMock(t, 'fatal', {
    env: { LYRICSTAGE_SMTC_MOCK_LOG: logPath },
    maxRestarts: 3,
    restartBaseMs: 20,
    restartMaxMs: 40,
  });
  await source.start();
  const snap = await waitForSnapshot(source, (s) => s.status === 'unavailable', 3000, '致命错误降级');
  assert.equal(snap.available, false);
  assert.equal(snap.sessions.length, 0);
  assert.match(snap.message, /SMTC 不可用/);
  assert.match(snap.message, /模拟/);
  await delay(200);
  assert.equal(readSpawnCount(logPath), 1, '致命错误不应重启子进程');
  assert.equal(source.getSnapshot().status, 'unavailable');
});

test('桥崩溃：自动重启并限流，超过阈值后停止重启（error）', async (t) => {
  const dir = tempDir(t);
  const logPath = path.join(dir, 'spawns.log');
  const source = startMock(t, 'crash', {
    env: { LYRICSTAGE_SMTC_MOCK_LOG: logPath },
    maxRestarts: 2,
    restartBaseMs: 20,
    restartMaxMs: 40,
    restartWindowMs: 60000,
    startTimeoutMs: 1000,
  });
  const updates = [];
  source.on('update', (snap) => updates.push(snap.status));
  await source.start();
  const finalSnap = await waitForSnapshot(source, (s) => s.status === 'error' && /停止重启/.test(s.message), 5000, '停止重启');
  assert.equal(finalSnap.available, false);
  assert.equal(finalSnap.sessions.length, 0);
  assert.equal(finalSnap.windows.length, 0);
  assert.match(finalSnap.message, /反复异常/);
  assert.equal(readSpawnCount(logPath), 3, '首次启动 + maxRestarts(2) 次重启');
  assert.ok(updates.some((s) => s === 'running'), '崩溃前应先成功输出过快照');
  assert.ok(updates.some((s) => s === 'error'), '崩溃后应广播 error 状态');
  await delay(220);
  assert.equal(readSpawnCount(logPath), 3, '停止重启后不应再拉起子进程');
  assert.equal(source.getSnapshot().status, 'error');
});

test('静默崩溃（无有效输出）：重启 + 指数退避，最终降级', async (t) => {
  const dir = tempDir(t);
  const logPath = path.join(dir, 'spawns.log');
  const source = startMock(t, 'crash-silent', {
    env: { LYRICSTAGE_SMTC_MOCK_LOG: logPath },
    maxRestarts: 2,
    restartBaseMs: 15,
    restartMaxMs: 30,
    startTimeoutMs: 600,
  });
  await source.start();
  const finalSnap = await waitForSnapshot(source, (s) => s.status === 'error' && /停止重启/.test(s.message), 5000, '静默崩溃停止重启');
  assert.equal(finalSnap.available, false);
  assert.match(finalSnap.message, /退出码 4/);
  assert.equal(readSpawnCount(logPath), 3);
});

test('启动看门狗：桥长时间无有效输出 → 杀死并限流重启', async (t) => {
  const dir = tempDir(t);
  const logPath = path.join(dir, 'spawns.log');
  const source = startMock(t, 'hang', {
    env: { LYRICSTAGE_SMTC_MOCK_LOG: logPath },
    maxRestarts: 1,
    restartBaseMs: 15,
    restartMaxMs: 20,
    startTimeoutMs: 40,
    startupTimeoutMs: 150,
  });
  const started = await source.start();
  assert.equal(started.status, 'starting', 'start() 超时返回时仍为 starting（不阻塞上层）');
  assert.equal(started.available, false);
  const finalSnap = await waitForSnapshot(source, (s) => s.status === 'error' && /停止重启/.test(s.message), 5000, '看门狗触发后停止重启');
  assert.equal(finalSnap.available, false);
  assert.equal(readSpawnCount(logPath), 2, '首次启动 + 1 次看门狗重启');
});

test('容错解析：垃圾行、空行、跨 chunk 拆分的 JSON 行不影响有效快照', async (t) => {
  const source = startMock(t, 'noisy');
  await source.start();
  const snap = await waitForSnapshot(source, (s) => s.status === 'running' && s.sessions.length === 1, 3000, '解析首个有效快照');
  assert.equal(snap.sessions[0].title, '晴天');
  assert.equal(snap.sessions[0].appId, 'cloudmusic.exe');
  assert.equal(snap.sessions[0].positionSource, 'smtc');
  assert.ok(snap.sessions[0].positionMs >= 5000);
  const next = await waitForSnapshot(source, (s) => s.sessions[0]?.positionMs > snap.sessions[0].positionMs, 3000, '后续快照');
  assert.equal(next.sessions[0].title, '晴天');
});

test('stop()：清理子进程、清空数据、取消更新；可再次 start()', async (t) => {
  const dir = tempDir(t);
  const logPath = path.join(dir, 'spawns.log');
  const source = startMock(t, 'normal', { env: { LYRICSTAGE_SMTC_MOCK_LOG: logPath } });
  const updates = [];
  source.on('update', (snap) => updates.push(snap));
  await source.start();
  await waitForSnapshot(source, (s) => s.status === 'running');
  const countBefore = updates.length;
  const stopped = await source.stop();
  assert.equal(stopped.status, 'unavailable');
  assert.equal(stopped.available, false);
  assert.equal(stopped.sessions.length, 0);
  assert.equal(stopped.windows.length, 0);
  assert.equal(stopped.windowSessions.length, 0);
  assert.match(stopped.message, /已停止/);
  await delay(200);
  assert.equal(updates.length, countBefore + 1, 'stop 后不应再有 update');
  assert.equal(source.getSnapshot().status, 'unavailable');

  // Restarting the same source must work (fresh state, no stale sessions).
  await source.start();
  const restarted = await waitForSnapshot(source, (s) => s.status === 'running' && s.sessions.length === 1, 3000, '重启');
  assert.equal(restarted.sessions[0].title, '晴天');
  assert.ok(restarted.sessions[0].positionMs >= 30500);
  assert.equal(readSpawnCount(logPath), 2);
  await source.stop();
  await source.stop(); // idempotent
});

// ── duration override ────────────────────────────────────────────────────────

test('setDuration：SMTC 时长为 0 时用上层时长补齐；SMTC 有正时长时不被覆盖', async (t) => {
  const nodur = startMock(t, 'noduration');
  await nodur.start();
  const snap0 = await waitForSnapshot(nodur, (s) => s.status === 'running' && s.sessions.length === 1);
  assert.equal(snap0.sessions[0].durationMs, 0);
  assert.equal(snap0.sessions[0].positionSource, 'smtc');

  assert.equal(nodur.setDuration('cloudmusic.exe', 'smtc:cloudmusic.exe:晴天:周杰伦', 200000), true);
  const snap1 = nodur.getSnapshot();
  assert.equal(snap1.sessions[0].durationMs, 200000, 'setDuration 后应立即生效（无需等待下一次轮询）');
  assert.equal(snap1.sessions[0].timelineValid, true, '补齐时长且 SMTC 进度仍可信时时间线有效');
  // Once the zero raw position is detected as stalled, estimation takes over.
  const est = await waitForSnapshot(nodur, (s) => s.sessions[0]?.positionSource === 'estimated', 5000, '补齐时长后进入估算');
  assert.equal(est.sessions[0].durationMs, 200000);
  assert.equal(est.sessions[0].timelineValid, false);

  assert.equal(nodur.setDuration('cloudmusic.exe', 'smtc:cloudmusic.exe:别的歌:别人', 123456), true);
  assert.equal(nodur.getSnapshot().sessions[0].durationMs, 200000, '不匹配的曲目不应被套用');

  // Two-argument tolerant form: (trackKey, durationMs).
  nodur.clearDurationOverrides();
  assert.equal(nodur.setDuration('smtc:cloudmusic.exe:晴天:周杰伦', 210000), true);
  assert.equal(nodur.getSnapshot().sessions[0].durationMs, 210000);

  assert.equal(nodur.setDuration('cloudmusic.exe', 'smtc:cloudmusic.exe:晴天:周杰伦', 0), false);
  assert.equal(nodur.setDuration('cloudmusic.exe', 'smtc:cloudmusic.exe:晴天:周杰伦', Number.NaN), false);
  await nodur.stop();

  const normal = startMock(t, 'normal');
  await normal.start();
  const snapN = await waitForSnapshot(normal, (s) => s.status === 'running' && s.sessions.length === 1);
  assert.equal(snapN.sessions[0].durationMs, 269000);
  assert.equal(normal.setDuration('cloudmusic.exe', 'smtc:cloudmusic.exe:晴天:周杰伦', 999999), true);
  assert.equal(normal.getSnapshot().sessions[0].durationMs, 269000, 'SMTC 已有正时长时保持 SMTC 时长');
  assert.equal(normal.getSnapshot().sessions[0].timelineValid, true);
});

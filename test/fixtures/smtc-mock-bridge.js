'use strict';

/**
 * Mock SMTC bridge used by test/smtc.test.js (and manual `node src/sources/smtc.js --mock`).
 * It speaks the same JSON Lines protocol as native/SmtcBridge/bin/SmtcBridge.exe:
 *   stdout: one JSON snapshot per line, nothing else
 *   stderr: diagnostics only
 * A scenario is selected with LYRICSTAGE_SMTC_MOCK_SCENARIO (default "normal").
 *
 * Deliberately dependency-free and timer-friendly: tests wait for specific snapshots,
 * not for fixed total runtimes.
 */

const fs = require('node:fs');

const scenario = process.env.LYRICSTAGE_SMTC_MOCK_SCENARIO || 'normal';
const intervalMs = Math.max(10, Number(process.env.LYRICSTAGE_SMTC_MOCK_INTERVAL_MS) || 40);
const delayMs = Math.max(0, Number(process.env.LYRICSTAGE_SMTC_MOCK_DELAY_MS) || 0);
const logFile = process.env.LYRICSTAGE_SMTC_MOCK_LOG || '';

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

if (logFile) {
  try {
    fs.appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, scenario, at: Date.now() })}\n`);
  } catch {
    // logging must never break the mock
  }
}

function send(payload, callback) {
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`, callback);
  } catch {
    process.exit(0);
  }
}

function snapshot(sessions, windows, neteaseMemory) {
  const payload = { type: 'snapshot', updatedAt: Date.now(), sessions, windows: windows || [] };
  if (neteaseMemory !== undefined) payload.neteaseMemory = neteaseMemory;
  return payload;
}

function memoryPayload(rawSeconds, extra = {}) {
  const rounded = Math.round(rawSeconds * 1000) / 1000;
  return {
    available: true,
    rawSeconds: rounded,
    positionMs: Math.round(rounded * 1000),
    playing: true,
    reason: null,
    secondaryRawSeconds: 240,
    processId: 4242,
    targetAddress: '0x7FF92560A930',
    moduleBase: '0x7FF923880000',
    targetOffset: '0x1D8A930',
    cached: true,
    hitCount: 1,
    ...extra,
  };
}

function memoryInvalid(extra = {}) {
  return {
    available: false,
    rawSeconds: -1,
    positionMs: null,
    playing: null,
    reason: 'raw_negative',
    secondaryRawSeconds: -1,
    processId: 44560,
    targetAddress: '0x7FF92560A930',
    moduleBase: '0x7FF923880000',
    targetOffset: '0x1D8A930',
    cached: true,
    hitCount: 1,
    ...extra,
  };
}

function cloudmusicSession(overrides = {}) {
  return {
    appId: 'cloudmusic.exe',
    appName: '网易云音乐',
    providerHint: 'netease',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    status: 'playing',
    positionMs: 0,
    durationMs: 240000,
    sourceAppId: 'cloudmusic.exe',
    updatedAt: Date.now(),
    ...overrides,
  };
}

function neteaseWindow(title, artist, windowTitle) {
  return {
    appId: 'cloudmusic.exe',
    appName: '网易云音乐',
    providerHint: 'netease',
    windowTitle: windowTitle || `${title} - ${artist}`,
    title,
    artist,
  };
}

const startedAt = Date.now();
let step = 0;
let timer = null;

function scenarioPayload(elapsed) {
  switch (scenario) {
    case 'normal':
    case 'noisy': {
      const s = cloudmusicSession({ positionMs: (scenario === 'noisy' && step === 0 ? 5000 : 30500) + elapsed, durationMs: 269000, sourceAppId: 'CloudMusic.exe' });
      if (step === 0) s.albumArt = TINY_PNG; // only sent when it changes; Node must cache it
      return snapshot([s], [neteaseWindow('晴天', '周杰伦')]);
    }
    case 'empty':
      return snapshot([], []);
    case 'multi': {
      const t = elapsed;
      return snapshot([
        {
          appId: 'foobar2000.exe', appName: 'foobar2000', providerHint: null,
          title: 'Old Song', artist: 'Someone', album: '', status: 'stopped',
          positionMs: 0, durationMs: 180000, sourceAppId: 'foobar2000.exe',
        },
        cloudmusicSession({ positionMs: 10000 + t }),
        {
          appId: 'spotify.exe', appName: 'Spotify', providerHint: 'spotify',
          title: 'Blinding Lights', artist: 'The Weeknd', album: 'After Hours',
          status: 'paused', positionMs: 42000, durationMs: 200040, sourceAppId: 'Spotify.exe',
        },
      ], []);
    }
    case 'zero':
      return snapshot([cloudmusicSession({ positionMs: 0, durationMs: 240000, sourceAppId: 'CloudMusic.exe' })], []);
    case 'noduration':
      return snapshot([cloudmusicSession({ positionMs: 0, durationMs: 0 })], []);
    case 'pause': {
      let status = 'playing';
      if (elapsed >= 2300 && elapsed < 2900) status = 'paused';
      return snapshot([cloudmusicSession({ positionMs: 0, durationMs: 240000, status })], []);
    }
    case 'switch': {
      if (elapsed < 800) return snapshot([cloudmusicSession({ positionMs: 0, durationMs: 240000 })], []);
      return snapshot([cloudmusicSession({ title: '七里香', durationMs: 299000, positionMs: 0 })], []);
    }
    case 'recover': {
      // Raw position is 0 for a while (NetEase bug), then reports the true position.
      const pos = elapsed < 2500 ? 0 : elapsed;
      return snapshot([cloudmusicSession({ positionMs: pos, durationMs: 240000 })], []);
    }
    case 'windowonly':
      return snapshot([], [
        {
          appId: 'cloudmusic.exe', appName: '网易云音乐', providerHint: 'netease',
          windowTitle: '晴天 - 周杰伦 - 网易云音乐', title: '晴天', artist: '周杰伦',
        },
        {
          appId: 'cloudmusic.exe', appName: '网易云音乐', providerHint: 'netease',
          windowTitle: '网易云音乐', title: '网易云音乐', artist: '',
        },
        {
          appId: 'qqmusic.exe', appName: 'QQ音乐', providerHint: 'qq',
          windowTitle: '七里香 - 周杰伦', title: '七里香', artist: '周杰伦',
        },
        {
          appId: 'kwmusic.exe', appName: '酷我音乐', providerHint: 'kuwo',
          windowTitle: '酷我音乐', title: '酷我音乐', artist: '',
        },
      ]);
    case 'memory-progress': {
      // 0-1000ms: advancing (60s+) -> playing
      // 1000-3200ms: constant 61.0s -> paused after ~1.2s, position preserved
      // 3200-4200ms: advancing again -> playing/resume
      // 4200-5400ms: forward seek to 150s -> playing, position jumps
      // >=5400ms: backward seek to 20s -> playing, position jumps back
      let raw;
      let hint = true;
      if (elapsed < 1000) raw = 60 + elapsed / 1000;
      else if (elapsed < 3200) {
        raw = 61.0;
        hint = false;
      } else if (elapsed < 4200) raw = 61.0 + (elapsed - 3200) / 1000;
      else if (elapsed < 5400) raw = 150.0 + (elapsed - 4200) / 1000;
      else raw = 20.0 + (elapsed - 5400) / 1000;
      return snapshot([], [neteaseWindow('晴天', '周杰伦')], memoryPayload(raw, { playing: hint }));
    }
    case 'memory-toggle': {
      // Valid memory timeline -> invalid (-1, falls back to window) -> valid again.
      if (elapsed < 900) {
        return snapshot([], [neteaseWindow('晴天', '周杰伦')], memoryPayload(30 + elapsed / 1000));
      }
      if (elapsed < 2200) {
        return snapshot([], [neteaseWindow('晴天', '周杰伦')], memoryInvalid());
      }
      return snapshot([], [neteaseWindow('晴天', '周杰伦')], memoryPayload(45 + (elapsed - 2200) / 1000));
    }
    case 'memory-invalid':
      return snapshot([], [neteaseWindow('晴天', '周杰伦')], memoryInvalid());
    default:
      return null;
  }
}

// stdin EOF is the stop signal (mirrors the native bridge's parent-death handling).
try {
  process.stdin.resume();
  process.stdin.on('data', () => {});
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => {});
} catch {
  // ignore
}

function emitOnce() {
  const payload = scenarioPayload(Date.now() - startedAt);
  if (payload) send(payload);
  step += 1;
}

function startLoop() {
  switch (scenario) {
    case 'fatal': {
      send({ type: 'error', code: 'SMTC_UNAVAILABLE', message: '模拟：Windows 媒体会话不可用（mock）' });
      setTimeout(() => process.exit(2), 15);
      return;
    }
    case 'crash': {
      // One valid snapshot, then die; used to test restart limiting.
      send(snapshot([cloudmusicSession({ positionMs: 1000, sourceAppId: 'CloudMusic.exe' })], [neteaseWindow('晴天', '周杰伦')]));
      setTimeout(() => process.exit(3), 20);
      return;
    }
    case 'crash-silent': {
      setTimeout(() => process.exit(4), 10);
      return;
    }
    case 'hang': {
      // Never emits anything; Node's startup watchdog must recover.
      return;
    }
    case 'noisy': {
      process.stdout.write('this is not json\n');
      process.stdout.write('\n');
      const payload = JSON.stringify(snapshot([cloudmusicSession({ positionMs: 5000 + (Date.now() - startedAt) })], []));
      process.stdout.write(payload.slice(0, 17));
      setTimeout(() => {
        process.stdout.write(`${payload.slice(17)}\n`);
        step += 1;
        timer = setInterval(emitOnce, intervalMs);
      }, 20);
      return;
    }
    default: {
      if (!['normal', 'empty', 'multi', 'zero', 'noduration', 'pause', 'switch', 'recover', 'windowonly', 'memory-progress', 'memory-toggle', 'memory-invalid'].includes(scenario)) {
        send({ type: 'error', code: 'MOCK_UNKNOWN_SCENARIO', message: `未知 mock 场景：${scenario}` });
        setTimeout(() => process.exit(2), 15);
        return;
      }
      emitOnce();
      timer = setInterval(emitOnce, intervalMs);
      return;
    }
  }
}

if (scenario === 'fatal' || scenario === 'crash' || scenario === 'crash-silent' || scenario === 'hang' || scenario === 'noisy') {
  startLoop();
} else if (delayMs > 0) {
  setTimeout(startLoop, delayMs);
} else {
  startLoop();
}

process.on('uncaughtException', (err) => {
  try {
    process.stderr.write(`[smtc-mock] ${err && err.stack ? err.stack : err}\n`);
  } catch {
    // ignore
  }
  process.exit(1);
});

void timer;

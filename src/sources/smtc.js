'use strict';

/**
 * LyricStage SMTC source.
 *
 * Spawns the native bridge (native/SmtcBridge/bin/SmtcBridge.exe), reads JSON Lines,
 * normalizes sessions to the CONTRACT (docs/CONTRACT.md §3.3 / §8), applies the
 * progress stabilizer and exposes window-title fallback candidates.
 *
 *   const { createSmtcSource } = require('./src/sources/smtc');
 *   const smtc = createSmtcSource({ rootDir, logger });
 *   smtc.on('update', snapshot => { ... });
 *   await smtc.start();          // never throws; degrades to unavailable/error
 *   smtc.getSnapshot();          // {available,status,message,sessions,windows,windowSessions,updatedAt}
 *   await smtc.stop();
 *   smtc.setDuration(appId, trackKey, durationMs); // optional duration fill-in
 *
 * Testing hooks (never used by production defaults):
 *   - options.mockFixture / options.scenario, or env LYRICSTAGE_SMTC_MOCK (fixture path)
 *     and LYRICSTAGE_SMTC_MOCK_SCENARIO. A mock fixture is a Node script that speaks the
 *     same JSON Lines protocol as the bridge.
 *   - env LYRICSTAGE_SMTC_BRIDGE overrides the exe path; options.bridgePath wins.
 */

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const {
  mapSourceApp,
  resolveSessionApp,
  cleanText,
  normalizeWindows,
  buildWindowSessions,
  parseWindowTitle,
} = require('./apps');
const {
  ProgressStabilizer,
  createTimelineStabilizer,
  DEFAULT_TIMELINE_OPTIONS,
} = require('./timeline');

const BRIDGE_RELATIVE_PATH = path.join('native', 'SmtcBridge', 'bin', 'SmtcBridge.exe');
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_ART_BYTES = 6 * 1024 * 1024;
const MAX_TIMELINE_MS = 7 * 24 * 60 * 60 * 1000;
const STATUS_RANK = { playing: 0, paused: 1, stopped: 2 };

// Optional NetEase memory timeline (read-only, from NeteaseMemoryReader in the bridge).
const NETEASE_MEMORY_MAX_SECONDS = 24 * 60 * 60;
const MEMORY_ADVANCE_EPSILON_SECONDS = 0.01;
const MEMORY_PAUSE_MS = 1200;

const FATAL_BRIDGE_CODES = new Set(['SMTC_UNAVAILABLE', 'UNSUPPORTED_OS', 'NO_SMTC', 'UNSUPPORTED_PLATFORM']);

// ── small helpers ────────────────────────────────────────────────────────────

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegativeNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function nonNegativeInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function toNonNeg(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const r = Math.round(n);
  return r > MAX_TIMELINE_MS ? 0 : r;
}

function normKey(value) {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

function sanitizeAlbumArt(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > MAX_ART_BYTES) return null;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|bmp);base64,[A-Za-z0-9+/=\s]+$/i.test(s)) return s;
  if (/^https?:\/\//i.test(s)) return s.slice(0, 4096);
  return null;
}

function createLog(logger) {
  let scoped = null;
  try {
    if (logger && typeof logger.child === 'function') scoped = logger.child('smtc');
  } catch {
    scoped = null;
  }
  const write = (level, message, data) => {
    try {
      if (scoped && typeof scoped[level] === 'function') {
        scoped[level](message, data);
        return;
      }
      if (logger && typeof logger[level] === 'function') {
        // Lead's Logger uses (scope, message, data); simple test loggers use (message, data).
        if (logger[level].length >= 3) logger[level]('smtc', message, data);
        else logger[level](message, data);
        return;
      }
      if (level === 'error' || level === 'warn') {
        const line = `[smtc] ${message}`;
        if (data !== undefined) console.error(line, data);
        else console.error(line);
      }
    } catch {
      // Logging must never break the source.
    }
  };
  return {
    debug: (message, data) => write('debug', message, data),
    info: (message, data) => write('info', message, data),
    warn: (message, data) => write('warn', message, data),
    error: (message, data) => write('error', message, data),
  };
}

function emptyNeteaseMemory(reason, updatedAt = null) {
  return {
    available: false,
    rawSeconds: null,
    positionMs: null,
    playing: null,
    reason: reason ?? null,
    secondaryRawSeconds: null,
    processId: null,
    targetAddress: null,
    moduleBase: null,
    targetOffset: null,
    cached: false,
    hitCount: null,
    memoryPlaying: null,
    memoryStatus: null,
    lastMemory: null,
    updatedAt,
  };
}

function createMemoryState() {
  return { lastRawSeconds: null, lastAdvanceAt: 0, lastSeekAt: 0, playing: false, lastPositionMs: null, lastValid: null };
}

function emptySnapshot(status, message, updatedAt, memoryReason = null) {
  return {
    available: false,
    status,
    message: String(message || ''),
    sessions: [],
    windows: [],
    windowSessions: [],
    neteaseMemory: emptyNeteaseMemory(memoryReason || (status === 'unavailable' ? 'not_running' : status), updatedAt),
    lastMemory: null,
    updatedAt,
  };
}

function cloneSnapshot(snapshot) {
  return {
    available: Boolean(snapshot.available),
    status: snapshot.status,
    message: snapshot.message,
    sessions: snapshot.sessions.map((s) => ({ ...s })),
    windows: snapshot.windows.map((w) => ({ ...w })),
    windowSessions: snapshot.windowSessions.map((w) => ({ ...w })),
    neteaseMemory: { ...(snapshot.neteaseMemory || emptyNeteaseMemory('not_reported', snapshot.updatedAt)) },
    lastMemory: snapshot.lastMemory ? { ...snapshot.lastMemory } : null,
    updatedAt: snapshot.updatedAt,
  };
}

/**
 * Match a duration override set via setDuration(appId, trackKey, durationMs).
 * Tolerant of the exact key format: the controller's track key is
 * `smtc:<appId>:<normKey(title)>:<normKey(artist)>`, but plain title/artist keys and
 * "(appId, durationMs)" also work.
 */
function overrideMatches(entry, ctx) {
  if (entry.appId) {
    const want = normKey(entry.appId);
    const candidates = [ctx.appId, ctx.sourceAppId, ctx.appName].filter(Boolean).map(normKey);
    const hit = candidates.some((c) => c === want || c.includes(want) || want.includes(c));
    if (!hit) return false;
  }
  if (!entry.trackKey) return true;
  const key = normKey(entry.trackKey);
  const title = ctx.title;
  const artist = ctx.artist;
  if (!title) return false;
  if (key === `smtc:${ctx.appId}:${title}:${artist}`) return true;
  if (key === `${title}:${artist}` || key === title) return true;
  if (key === `${title} - ${artist}` || key === `${title}-${artist}`) return true;
  if (key.includes(title) && (!artist || key.includes(artist))) return true;
  return false;
}

// ── SmtcSource ───────────────────────────────────────────────────────────────

class SmtcSource extends EventEmitter {
  constructor(options = {}) {
    super();
    const opts = options && typeof options === 'object' ? options : {};
    this.options = opts;
    this.rootDir = path.resolve(opts.rootDir || path.join(__dirname, '..', '..'));
    this._log = createLog(opts.logger);
    this._now = typeof opts.now === 'function' ? opts.now : () => Date.now();

    this._timelineOptions = opts.timeline || opts.timelineOptions || {};
    this._stabilizer = createTimelineStabilizer(this._timelineOptions);

    this._mockFixture = opts.mockFixture || opts.mock || opts.fixture || process.env.LYRICSTAGE_SMTC_MOCK || '';
    this._scenario = opts.scenario || process.env.LYRICSTAGE_SMTC_MOCK_SCENARIO || '';
    this._env = opts.env && typeof opts.env === 'object' ? { ...opts.env } : {};
    this._bridgePath = opts.bridgePath || opts.bridge || process.env.LYRICSTAGE_SMTC_BRIDGE || '';
    this._bridgeIntervalMs = opts.bridgeIntervalMs ? Math.min(5000, Math.max(100, Math.round(Number(opts.bridgeIntervalMs)))) : 0;

    this._startTimeoutMs = positiveNumber(opts.startTimeoutMs, 2500);
    this._spawnTimeoutMs = positiveNumber(opts.startupTimeoutMs, 10000);
    this._stopGraceMs = nonNegativeNumber(opts.stopGraceMs, 300);
    this._maxRestarts = nonNegativeInt(opts.maxRestarts, 5);
    this._restartWindowMs = positiveNumber(opts.restartWindowMs, 60000);
    this._restartBaseMs = positiveNumber(opts.restartBaseMs, 300);
    this._restartMaxMs = Math.max(this._restartBaseMs, positiveNumber(opts.restartMaxMs, 5000));

    this._started = false;
    this._stopping = false;
    this._launch = null;
    this._child = null;
    this._launchToken = 0;

    this._restartTimer = null;
    this._watchdogTimer = null;
    this._restartTimestamps = [];
    this._consecutiveFailures = 0;
    this._pendingError = null;
    this._lastStderrLine = '';
    this._stderrBuffer = '';
    this._stdoutBuffer = '';
    this._invalidLines = 0;
    this._gotValidOutput = false;
    this._startWaiters = new Set();

    this._artCache = new Map();
    this._activity = new Map();
    this._durationOverrides = [];
    this._lastRaw = null;
    this._memoryState = createMemoryState();

    this._snapshot = emptySnapshot('unavailable', 'SMTC 源尚未启动', null, 'not_started');
  }

  // ── public API ─────────────────────────────────────────────────────────────

  /**
   * Start the bridge. Resolves after the first valid snapshot / first failure or after
   * startTimeoutMs; never throws. Failure degrades to {available:false,status:'unavailable'}.
   */
  async start() {
    if (this._started) return this.getSnapshot();
    this._started = true;
    this._stopping = false;
    this._pendingError = null;
    this._gotValidOutput = false;
    this._invalidLines = 0;
    this._restartTimestamps = [];
    this._consecutiveFailures = 0;
    this._stdoutBuffer = '';
    this._stderrBuffer = '';
    this._lastStderrLine = '';

    try {
      const launch = this._resolveLaunch();
      if (launch.error) {
        this._started = false;
        this._setStatus({ available: false, status: 'unavailable', message: launch.error });
        return this.getSnapshot();
      }
      this._launch = launch;
      this._log.info(`启动 SMTC 捕获：${launch.label}`);
      this._spawnChild();
      await this._waitForStart(this._startTimeoutMs);
    } catch (err) {
      const message = `SMTC 源启动失败：${err && err.message ? err.message : err}`;
      this._log.warn(message);
      this._started = false;
      this._setStatus({ available: false, status: 'unavailable', message });
    }
    return this.getSnapshot();
  }

  /** Stop the bridge, cancel restarts and release resources. Safe to call repeatedly. */
  async stop() {
    const hadChild = Boolean(this._child);
    this._started = false;
    this._stopping = true;
    this._clearRestartTimer();
    this._clearWatchdog();
    this._resolveStartWaiters();

    const child = this._child;
    this._child = null;
    // Invalidate the launch token so late stdout/stderr/exit events from the old child
    // can never trigger another restart after stop().
    this._launchToken += 1;
    if (child) {
      await this._terminateChild(child);
    }
    this._stopping = false;

    this._stabilizer.clear();
    this._artCache.clear();
    this._activity.clear();
    this._durationOverrides = [];
    this._lastRaw = null;
    this._resetMemoryState();
    this._snapshot = emptySnapshot('unavailable', 'SMTC 源已停止', this._now(), 'stopped');
    if (hadChild || this.listenerCount('update') > 0) this._emitUpdate();
    return this.getSnapshot();
  }

  /** Current snapshot; fresh copies so callers cannot mutate internal state. */
  getSnapshot() {
    return cloneSnapshot(this._snapshot);
  }

  /**
   * Supply a duration known by the upper layer (e.g. from lyrics) for sessions whose
   * SMTC duration is missing (0). Only used while the SMTC duration is 0; a positive
   * SMTC duration always wins. Matching is tolerant:
   *   setDuration('cloudmusic.exe', 'smtc:cloudmusic.exe:晴天:周杰伦', 269000)
   *   setDuration('cloudmusic.exe', '晴天:周杰伦', 269000)
   *   setDuration('smtc:cloudmusic.exe:晴天:周杰伦', 269000)
   *   setDuration('cloudmusic.exe', 269000)            // any track of that app
   *   setDuration({ appId, trackKey, durationMs })
   * @returns {boolean} whether the override was accepted
   */
  setDuration(appId, trackKey, durationMs) {
    let app = '';
    let key = '';
    let duration;
    if (arguments.length >= 3) {
      app = appId === null || appId === undefined ? '' : String(appId).trim();
      key = trackKey === null || trackKey === undefined ? '' : String(trackKey).trim();
      duration = Number(durationMs);
    } else if (arguments.length === 2) {
      const first = appId === null || appId === undefined ? '' : String(appId).trim();
      duration = Number(trackKey);
      if (/^smtc:/i.test(first)) key = first;
      else app = first;
    } else if (arguments.length === 1 && appId && typeof appId === 'object') {
      app = appId.appId ? String(appId.appId).trim() : '';
      key = appId.trackKey || appId.key ? String(appId.trackKey || appId.key).trim() : '';
      duration = Number(appId.durationMs);
    } else {
      return false;
    }

    if (!Number.isFinite(duration) || duration <= 0) return false;
    duration = Math.round(duration);
    if (duration > MAX_TIMELINE_MS) return false;

    this._durationOverrides.push({ appId: app, trackKey: key, durationMs: duration });
    if (this._durationOverrides.length > 64) {
      this._durationOverrides.splice(0, this._durationOverrides.length - 64);
    }

    // Recompute immediately from the last raw payload so callers see the new duration
    // without waiting for the next poll.
    if (this._snapshot.status === 'running' && this._lastRaw) {
      try {
        this._applySnapshot(this._lastRaw.sessions, this._lastRaw.windows, this._lastRaw.neteaseMemory);
      } catch (err) {
        this._log.warn(`应用时长覆盖失败：${err && err.message ? err.message : err}`);
      }
    }
    return true;
  }

  /** Remove all duration overrides set via setDuration(). */
  clearDurationOverrides() {
    this._durationOverrides = [];
    if (this._snapshot.status === 'running' && this._lastRaw) {
      try {
        this._applySnapshot(this._lastRaw.sessions, this._lastRaw.windows, this._lastRaw.neteaseMemory);
      } catch {
        // ignore
      }
    }
  }

  // ── launch / child lifecycle ───────────────────────────────────────────────

  _resolveLaunch() {
    if (this._mockFixture) {
      const fixture = path.resolve(this.rootDir, this._mockFixture);
      if (!fs.existsSync(fixture)) {
        return { error: `未找到 SMTC mock fixture：${fixture}` };
      }
      const env = { ...this._env };
      if (this._scenario) env.LYRICSTAGE_SMTC_MOCK_SCENARIO = this._scenario;
      return { command: process.execPath, args: [fixture], env, label: `mock ${fixture}`, kind: 'mock' };
    }

    if (process.platform !== 'win32') {
      return { error: `SMTC 播放器捕获仅支持 Windows（当前平台：${process.platform}）` };
    }

    const exe = this._bridgePath
      ? path.resolve(this.rootDir, this._bridgePath)
      : path.join(this.rootDir, BRIDGE_RELATIVE_PATH);
    if (!fs.existsSync(exe)) {
      return {
        error: `未找到 SMTC 原生桥：${exe}。请运行 npm run build:smtc 构建（需要 .NET 10 SDK），或重新安装完整项目。`,
      };
    }
    const args = [];
    if (this._bridgeIntervalMs) args.push('--interval', String(this._bridgeIntervalMs));
    return { command: exe, args, env: { ...this._env }, label: exe, kind: 'native' };
  }

  _waitForStart(ms) {
    if (this._snapshot.status !== 'starting') return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this._startWaiters.delete(finish);
        resolve();
      };
      this._startWaiters.add(finish);
      const timer = setTimeout(finish, Math.max(1, ms));
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  _resolveStartWaiters() {
    const waiters = [...this._startWaiters];
    this._startWaiters.clear();
    for (const finish of waiters) {
      try {
        finish();
      } catch {
        // ignore
      }
    }
  }

  _spawnChild() {
    if (!this._launch || this._stopping) return;
    const launch = this._launch;
    const token = ++this._launchToken;
    this._stdoutBuffer = '';
    this._stderrBuffer = '';
    this._lastStderrLine = '';
    this._gotValidOutput = false;
    this._pendingError = null;

    let child;
    try {
      child = spawn(launch.command, launch.args, {
        cwd: this.rootDir,
        env: { ...process.env, ...(launch.env || {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this._log.error(`无法启动 SMTC 原生桥：${err && err.message ? err.message : err}`);
      this._handleSpawnFailure(token, err);
      return;
    }

    this._child = child;
    this._setStatus({ available: false, status: 'starting', message: '正在启动 SMTC 原生桥…' });

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => this._onStdout(token, chunk));
      child.stdout.on('error', () => {});
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => this._onStderr(token, chunk));
      child.stderr.on('error', () => {});
    }
    if (child.stdin) child.stdin.on('error', () => {});
    child.on('error', (err) => this._onChildError(token, err));
    child.on('exit', (code, signal) => this._onChildExit(token, code, signal));

    if (this._spawnTimeoutMs > 0) {
      this._clearWatchdog();
      this._watchdogTimer = setTimeout(() => {
        this._watchdogTimer = null;
        if (token !== this._launchToken || this._child !== child) return;
        if (this._gotValidOutput) return;
        this._log.warn(`SMTC 原生桥在 ${this._spawnTimeoutMs}ms 内没有输出有效数据，将重启`);
        try {
          child.kill();
        } catch {
          // ignore
        }
      }, this._spawnTimeoutMs);
      if (typeof this._watchdogTimer.unref === 'function') this._watchdogTimer.unref();
    }
  }

  _handleSpawnFailure(token, err) {
    if (token !== this._launchToken) return;
    this._launchToken += 1; // ignore any late exit event from the failed process
    this._clearWatchdog();
    this._clearRestartTimer();
    this._started = false;
    this._child = null;
    const detail = err && err.message ? err.message : String(err);
    this._setStatus({
      available: false,
      status: 'unavailable',
      message: `无法启动 SMTC 原生桥：${detail}`,
    });
  }

  _onChildError(token, err) {
    if (token !== this._launchToken) return;
    if (this._stopping) return;
    this._log.error(`SMTC 原生桥进程错误：${err && err.message ? err.message : err}`);
    this._handleSpawnFailure(token, err);
  }

  _onStdout(token, chunk) {
    if (token !== this._launchToken) return;
    if (typeof chunk !== 'string') return;
    this._stdoutBuffer += chunk;
    let idx;
    while ((idx = this._stdoutBuffer.indexOf('\n')) >= 0) {
      let line = this._stdoutBuffer.slice(0, idx);
      this._stdoutBuffer = this._stdoutBuffer.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this._handleLine(token, line);
      if (token !== this._launchToken) return;
    }
    if (this._stdoutBuffer.length > MAX_LINE_BYTES) {
      this._log.warn(`丢弃超长 stdout 输出（超过 ${MAX_LINE_BYTES} 字节，无换行）`);
      this._stdoutBuffer = '';
    }
  }

  _onStderr(token, chunk) {
    if (token !== this._launchToken) return;
    if (typeof chunk !== 'string') return;
    this._stderrBuffer += chunk;
    let idx;
    while ((idx = this._stderrBuffer.indexOf('\n')) >= 0) {
      let line = this._stderrBuffer.slice(0, idx);
      this._stderrBuffer = this._stderrBuffer.slice(idx + 1);
      line = line.replace(/\r$/, '').trim();
      if (!line) continue;
      this._lastStderrLine = line.slice(0, 300);
      this._log.debug(`原生桥: ${line.slice(0, 500)}`);
    }
    if (this._stderrBuffer.length > 64 * 1024) this._stderrBuffer = this._stderrBuffer.slice(-32 * 1024);
  }

  _handleLine(token, rawLine) {
    const line = rawLine.trim();
    if (!line) return;
    if (line.length > MAX_LINE_BYTES) {
      this._log.warn('忽略超长 SMTC 输出行');
      return;
    }

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this._invalidLines += 1;
      if (this._invalidLines <= 3 || this._invalidLines % 50 === 0) {
        this._log.warn(`忽略无法解析的 SMTC 输出行（第 ${this._invalidLines} 行）`, { preview: line.slice(0, 160) });
      }
      return;
    }

    if (Array.isArray(msg)) msg = { sessions: msg };
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'error') {
      this._handleBridgeError(token, msg);
      return;
    }
    if (msg.type === 'info' || msg.type === 'hello' || msg.type === 'version') {
      this._log.debug(`SMTC 桥信息：${cleanText(msg.version || msg.message || msg.type, 160)}`);
      return;
    }
    if (!Array.isArray(msg.sessions)) return; // unknown message shape: tolerate & ignore

    const rawWindows = Array.isArray(msg.windows) ? msg.windows : [];
    const rawMemory = msg.neteaseMemory && typeof msg.neteaseMemory === 'object' ? msg.neteaseMemory : null;
    this._gotValidOutput = true;
    this._applySnapshot(msg.sessions, rawWindows, rawMemory);
  }

  _handleBridgeError(token, msg) {
    if (token !== this._launchToken) return;
    const code = cleanText(msg.code || 'BRIDGE_ERROR', 80) || 'BRIDGE_ERROR';
    const message = cleanText(msg.message || 'SMTC 原生桥报告未知错误', 500);
    this._log.warn(`SMTC 原生桥错误（${code}）：${message}`);

    if (FATAL_BRIDGE_CODES.has(code)) {
      const child = this._child;
      this._child = null;
      this._launchToken += 1; // ignore the exit event of the killed child; no retry
      this._clearWatchdog();
      this._clearRestartTimer();
      this._started = false;
      if (child) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
      this._setStatus({ available: false, status: 'unavailable', message: `SMTC 不可用：${message}` });
      return;
    }

    // Recoverable bridge error: surface it now, kill the child and let the exit handler
    // apply the restart policy.
    this._pendingError = { code, message };
    this._setStatus({
      available: false,
      status: 'error',
      message: `SMTC 原生桥报错（${code}）：${message}`,
    });
    if (this._child) {
      try {
        this._child.kill();
      } catch {
        // ignore
      }
    }
  }

  _onChildExit(token, code, signal) {
    if (token !== this._launchToken) return;
    const child = this._child;
    this._child = null;
    this._clearWatchdog();
    this._stdoutBuffer = '';
    if (this._stopping) return;

    const pending = this._pendingError;
    this._pendingError = null;
    const stderr = this._lastStderrLine;
    const exitText = code === null || code === undefined
      ? `信号 ${signal || '未知'}`
      : `退出码 ${code}`;
    let detail;
    if (pending) detail = `${pending.code}：${pending.message}`;
    else if (stderr && code !== 0) detail = `${exitText}；${stderr}`;
    else detail = exitText;

    this._log.warn(`SMTC 原生桥已退出（${detail}）`);

    if (this._stopping) return;

    const now = this._now();
    this._restartTimestamps = this._restartTimestamps.filter((t) => now - t < this._restartWindowMs);

    if (this._restartTimestamps.length >= this._maxRestarts) {
      this._started = false;
      const windowSec = Math.max(1, Math.round(this._restartWindowMs / 1000));
      const message = `SMTC 原生桥反复异常（${windowSec} 秒内已重启 ${this._restartTimestamps.length} 次），已停止重启：${detail}`;
      this._log.error(message);
      this._setStatus({ available: false, status: 'error', message });
      return;
    }

    this._consecutiveFailures += 1;
    const delay = Math.min(
      this._restartMaxMs,
      this._restartBaseMs * (2 ** Math.max(0, this._consecutiveFailures - 1)),
    );
    this._restartTimestamps.push(now);
    const attempt = this._restartTimestamps.length;
    this._setStatus({
      available: false,
      status: 'error',
      message: `SMTC 原生桥异常退出（${detail}），${delay}ms 后重启（第 ${attempt}/${this._maxRestarts} 次）…`,
    });

    this._clearRestartTimer();
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (!this._started || this._stopping) return;
      this._log.info(`重新启动 SMTC 原生桥（第 ${attempt} 次）`);
      this._spawnChild();
    }, delay);
    if (typeof this._restartTimer.unref === 'function') this._restartTimer.unref();
  }

  _clearRestartTimer() {
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
  }

  _clearWatchdog() {
    if (this._watchdogTimer) {
      clearTimeout(this._watchdogTimer);
      this._watchdogTimer = null;
    }
  }

  _waitExit(child, ms) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          child.removeListener('exit', onExit);
        } catch {
          // ignore
        }
        resolve(value);
      };
      const onExit = () => finish(true);
      child.once('exit', onExit);
      const timer = setTimeout(() => finish(false), Math.max(1, ms));
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  async _terminateChild(child) {
    try {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    } catch {
      // ignore
    }
    // The bridge exits on stdin EOF; mock fixtures do the same. Give it a moment.
    if (await this._waitExit(child, this._stopGraceMs)) return;

    try {
      child.kill();
    } catch {
      // ignore
    }
    if (await this._waitExit(child, 700)) return;

    if (process.platform === 'win32' && child.pid) {
      try {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.on('error', () => {});
      } catch {
        // ignore
      }
      if (await this._waitExit(child, 600)) return;
    }
    this._log.warn('SMTC 子进程未能在超时内退出，已放弃等待');
  }

  // ── snapshot building ──────────────────────────────────────────────────────

  _setStatus({ available, status, message }) {
    const memoryReason = status === 'unavailable' ? 'bridge_unavailable'
      : status === 'error' ? 'bridge_error'
        : status === 'starting' ? 'bridge_starting' : 'not_running';
    this._snapshot = emptySnapshot(status, message, this._now(), memoryReason);
    this._snapshot.available = Boolean(available);
    this._lastRaw = null;
    this._resetMemoryState();
    this._emitUpdate();
  }

  _emitUpdate() {
    const snapshot = this.getSnapshot();
    try {
      this.emit('update', snapshot);
    } catch (err) {
      this._log.warn(`update 监听器抛错（已忽略）：${err && err.message ? err.message : err}`);
    }
    if (this._snapshot.status !== 'starting') this._resolveStartWaiters();
  }

  _matchDurationOverride(app, ctx, title, artist) {
    if (!this._durationOverrides.length) return 0;
    for (let i = this._durationOverrides.length - 1; i >= 0; i -= 1) {
      const entry = this._durationOverrides[i];
      if (overrideMatches(entry, {
        appId: app.appId,
        appName: app.appName,
        sourceAppId: ctx.sourceAppId,
        title,
        artist,
      })) {
        return entry.durationMs;
      }
    }
    return 0;
  }

  /**
   * Optional NetEase memory timeline state machine.
   * Trusts rawSeconds only when available + 0 <= rawSeconds < 24h. Detects playing/paused
   * from advancement (or a seek) vs. ~1.2s without advancement. Invalid samples reset the
   * state and windowSessions fall back to positionSource 'window' (never invented progress).
   */
  _evaluateNeteaseMemory(raw, now) {
    const r = raw && typeof raw === 'object' ? raw : null;
    if (!r) {
      this._resetMemoryState();
      return { ...emptyNeteaseMemory('not_reported', now) };
    }

    const numberOrNull = (value) => {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    };
    const rawSeconds = numberOrNull(r.rawSeconds);
    const diagnostics = {
      secondaryRawSeconds: numberOrNull(r.secondaryRawSeconds),
      processId: numberOrNull(r.processId),
      targetAddress: typeof r.targetAddress === 'string' ? r.targetAddress : null,
      moduleBase: typeof r.moduleBase === 'string' ? r.moduleBase : null,
      targetOffset: typeof r.targetOffset === 'string' ? r.targetOffset : null,
      cached: r.cached === true,
      hitCount: numberOrNull(r.hitCount),
    };
    const usable = r.available === true
      && rawSeconds !== null
      && rawSeconds >= 0
      && rawSeconds < NETEASE_MEMORY_MAX_SECONDS;
    const bridgePlaying = typeof r.playing === 'boolean' ? r.playing : null;

    if (!usable) {
      // Keep the last valid position/status for callers that want to freeze on a
      // temporarily invalid (-1) sample; timeline tracking itself is reset.
      this._resetMemoryTimeline();
      const lastValid = this._memoryState.lastValid ? { ...this._memoryState.lastValid } : null;
      const reason = typeof r.reason === 'string' && r.reason ? r.reason : 'unavailable';
      return {
        ...emptyNeteaseMemory(reason, now),
        ...diagnostics,
        rawSeconds,
        playing: bridgePlaying,
        lastMemory: lastValid,
      };
    }

    const st = this._memoryState;
    const positionMs = Math.max(0, Math.round(rawSeconds * 1000));
    if (st.lastRawSeconds === null) {
      // Fresh (or re-acquired) timeline: the bridge hint can already say "paused"; otherwise
      // assume playing until ~1.2s passes without advancement.
      st.playing = bridgePlaying !== false;
      st.lastAdvanceAt = st.playing ? now : now - MEMORY_PAUSE_MS;
      st.lastSeekAt = 0;
    } else {
      const delta = rawSeconds - st.lastRawSeconds;
      if (Math.abs(delta) > MEMORY_ADVANCE_EPSILON_SECONDS) {
        // Forward progress or a seek (either direction) counts as active.
        st.playing = true;
        st.lastAdvanceAt = now;
        if (Math.abs(delta) > 0.5) st.lastSeekAt = now;
      } else if (st.playing && now - st.lastAdvanceAt >= MEMORY_PAUSE_MS) {
        st.playing = false;
      }
    }
    st.lastRawSeconds = rawSeconds;
    st.lastPositionMs = positionMs;
    const memoryStatus = st.playing ? 'playing' : 'paused';
    st.lastValid = { rawSeconds, positionMs, memoryStatus, updatedAt: now };

    return {
      ...emptyNeteaseMemory(null, now),
      ...diagnostics,
      available: true,
      rawSeconds,
      positionMs,
      playing: bridgePlaying,
      reason: null,
      memoryPlaying: st.playing,
      memoryStatus,
      lastMemory: { ...st.lastValid },
      updatedAt: now,
    };
  }

  _resetMemoryState() {
    this._memoryState = createMemoryState();
  }

  /** Reset timeline tracking (advance/pause state) but keep the last valid snapshot. */
  _resetMemoryTimeline() {
    const lastValid = this._memoryState && this._memoryState.lastValid ? this._memoryState.lastValid : null;
    this._memoryState = createMemoryState();
    this._memoryState.lastValid = lastValid;
  }

  _applySnapshot(rawSessions, rawWindows, rawNeteaseMemory = null) {
    const now = this._now();
    const rows = [];
    const baseCounts = new Map();
    const currentArtKeys = new Set();
    const newActivity = new Map();

    for (const raw of rawSessions) {
      if (!raw || typeof raw !== 'object') continue;
      const title = cleanText(raw.title ?? raw.trackTitle ?? '', 300);
      const artist = cleanText(raw.artist ?? '', 300);
      const album = cleanText(raw.album ?? '', 300);
      if (!title && !artist && !album) continue;

      const app = resolveSessionApp(raw);
      const sourceAppId = cleanText(raw.sourceAppId ?? '', 1024);
      const base = sourceAppId || app.appId || 'session';
      const seen = baseCounts.get(base) || 0;
      baseCounts.set(base, seen + 1);
      const key = seen === 0 ? base : `${base}#${seen + 1}`;

      const status = raw.status === 'playing' || raw.status === 'paused' ? raw.status : 'stopped';
      const rawDuration = toNonNeg(raw.durationMs);
      const rawPosition = toNonNeg(raw.positionMs);
      const overrideDuration = rawDuration > 0 ? 0 : this._matchDurationOverride(app, { sourceAppId }, title, artist);
      const durationIn = rawDuration > 0 ? rawDuration : overrideDuration;

      const trackId = `${title}\u0001${artist}\u0001${album}`;
      const artKey = `${base}\u0001${trackId}`;
      currentArtKeys.add(artKey);
      let albumArt;
      if (Object.prototype.hasOwnProperty.call(raw, 'albumArt')) {
        albumArt = sanitizeAlbumArt(raw.albumArt);
        if (albumArt) this._artCache.set(artKey, albumArt);
        else this._artCache.delete(artKey);
      } else {
        albumArt = this._artCache.get(artKey) || null;
      }

      const timeline = this._stabilizer.update(key, {
        status,
        positionMs: rawPosition,
        durationMs: durationIn,
        trackId,
      }, now);

      const prev = this._activity.get(key);
      let changedAt = prev ? prev.changedAt : now;
      if (!prev || prev.status !== status || prev.trackId !== trackId) changedAt = now;
      newActivity.set(key, { status, trackId, changedAt });

      rows.push({
        key,
        changedAt,
        session: {
          appId: app.appId,
          appName: app.appName,
          providerHint: app.providerHint ?? null,
          title,
          artist,
          album,
          albumArt,
          status,
          positionMs: timeline.positionMs,
          durationMs: timeline.durationMs,
          sourceAppId,
          timelineValid: timeline.timelineValid,
          positionSource: timeline.positionSource,
          updatedAt: now,
        },
      });
    }

    rows.sort((a, b) => {
      const ra = STATUS_RANK[a.session.status] ?? 3;
      const rb = STATUS_RANK[b.session.status] ?? 3;
      if (ra !== rb) return ra - rb;
      // Most recently started/changed session first among equal playback states.
      if (b.changedAt !== a.changedAt) return b.changedAt - a.changedAt;
      const byApp = a.session.appName.localeCompare(b.session.appName);
      if (byApp !== 0) return byApp;
      const byTitle = a.session.title.localeCompare(b.session.title);
      if (byTitle !== 0) return byTitle;
      return a.key.localeCompare(b.key);
    });

    const keys = rows.map((r) => r.key);
    this._stabilizer.retain(keys);
    this._activity = newActivity;

    for (const artKey of [...this._artCache.keys()]) {
      if (!currentArtKeys.has(artKey)) this._artCache.delete(artKey);
    }
    while (this._artCache.size > 64) {
      const oldest = this._artCache.keys().next().value;
      this._artCache.delete(oldest);
    }

    const windows = normalizeWindows(rawWindows);
    let windowSessions = buildWindowSessions(windows, now);
    const memory = this._evaluateNeteaseMemory(rawNeteaseMemory, now);

    // NetEase window fallback items switch to the real memory timeline only when it is
    // available & trustworthy; otherwise they keep the existing 'window' shape untouched.
    if (memory.available && memory.memoryStatus) {
      windowSessions = windowSessions.map((w) => {
        if (w.appId !== 'cloudmusic.exe' && w.providerHint !== 'netease') return w;
        return {
          ...w,
          status: memory.memoryStatus,
          positionMs: memory.positionMs,
          timelineValid: true,
          positionSource: 'netease-memory',
          memoryPlaying: memory.memoryPlaying,
          memoryRawSeconds: memory.rawSeconds,
          memoryUpdatedAt: now,
        };
      });
    }

    this._snapshot = {
      available: true,
      status: 'running',
      message: '',
      sessions: rows.map((r) => r.session),
      windows,
      windowSessions,
      neteaseMemory: memory,
      lastMemory: memory.lastMemory ? { ...memory.lastMemory } : null,
      updatedAt: now,
    };
    this._lastRaw = { sessions: rawSessions, windows: rawWindows, neteaseMemory: rawNeteaseMemory };
    this._consecutiveFailures = 0;
    this._started = true;
    this._clearWatchdog();
    this._emitUpdate();
  }
}

function createSmtcSource(options = {}) {
  return new SmtcSource(options);
}

// ── CLI (diagnostics): node src/sources/smtc.js [--once] [--watch] [--mock <fixture>] ──

function formatMs(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function printHuman(snapshot) {
  const lines = [];
  lines.push(`[smtc] available=${snapshot.available} status=${snapshot.status} updatedAt=${snapshot.updatedAt ?? '-'}${snapshot.message ? ` message=${snapshot.message}` : ''}`);
  for (const s of snapshot.sessions) {
    lines.push(`  SMTC   ${s.appName} (${s.appId}) | ${s.title || '?'} - ${s.artist || '?'} | ${s.status} | ${formatMs(s.positionMs)}/${formatMs(s.durationMs)} | ${s.positionSource}${s.timelineValid ? '' : ' (timeline invalid)'}`);
  }
  for (const w of snapshot.windowSessions) {
    lines.push(`  WINDOW ${w.appName} (${w.appId}) | ${w.title || '?'} - ${w.artist || '?'} | "${w.windowTitle || ''}" | ${w.positionSource}${w.positionSource === 'window' ? '' : ` ${w.status} ${formatMs(w.positionMs)}`}`);
  }
  const memory = snapshot.neteaseMemory;
  if (memory) {
    lines.push(`  MEM    网易云内存时间轴: available=${memory.available} rawSeconds=${memory.rawSeconds ?? '-'} positionMs=${memory.positionMs ?? '-'} reason=${memory.reason ?? '-'} memoryStatus=${memory.memoryStatus ?? '-'} bridgePlaying=${memory.playing ?? '-'} cached=${memory.cached} targetOffset=${memory.targetOffset ?? '-'}`);
  }
  if (!snapshot.sessions.length && !snapshot.windowSessions.length) lines.push('  (无会话)');
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const opts = { once: true, watch: false, mock: '', scenario: '', bridge: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--once') opts.once = true;
    else if (arg === '--watch') {
      opts.watch = true;
      opts.once = false;
    } else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--mock' && argv[i + 1]) opts.mock = argv[++i];
    else if (arg.startsWith('--mock=')) opts.mock = arg.slice('--mock='.length);
    else if (arg === '--scenario' && argv[i + 1]) opts.scenario = argv[++i];
    else if (arg.startsWith('--scenario=')) opts.scenario = arg.slice('--scenario='.length);
    else if (arg === '--bridge' && argv[i + 1]) opts.bridge = argv[++i];
    else if (arg.startsWith('--bridge=')) opts.bridge = arg.slice('--bridge='.length);
  }
  return opts;
}

function waitFor(predicate, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve(true);
      if (Date.now() - started >= timeoutMs) return resolve(false);
      const timer = setTimeout(tick, 25);
      if (typeof timer.unref === 'function') timer.unref();
    };
    tick();
  });
}

async function runCli(argv) {
  const cli = parseCliArgs(argv);
  if (cli.help) {
    process.stdout.write([
      '用法: node src/sources/smtc.js [--once] [--watch] [--mock <fixture>] [--scenario <name>] [--bridge <exe>]',
      '  --once     启动原生桥，等待首个快照后输出 JSON 并退出（默认）',
      '  --watch    常驻，实时打印会话状态（Ctrl+C 退出）',
      '  --mock     使用 mock fixture 子进程（测试/演示，不依赖真实播放器）',
      '  --scenario mock fixture 场景名，通过 LYRICSTAGE_SMTC_MOCK_SCENARIO 传给子进程',
      '  --bridge   覆盖原生桥 exe 路径（也可用环境变量 LYRICSTAGE_SMTC_BRIDGE）',
      '',
    ].join('\n'));
    return 0;
  }

  const cliLogger = {
    debug: () => {},
    info: (message) => process.stderr.write(`[smtc] ${message}\n`),
    warn: (message) => process.stderr.write(`[smtc] ${message}\n`),
    error: (message) => process.stderr.write(`[smtc] ${message}\n`),
  };

  const source = createSmtcSource({
    rootDir: path.resolve(__dirname, '..', '..'),
    logger: cliLogger,
    mockFixture: cli.mock || undefined,
    scenario: cli.scenario || undefined,
    bridgePath: cli.bridge || undefined,
  });
  source.on('update', (snapshot) => {
    if (snapshot.status === 'error') {
      cliLogger.error(snapshot.message);
    }
  });

  try {
    await source.start();
    if (cli.watch) {
      process.stdout.write(`${printHuman(source.getSnapshot())}\n`);
      let last = '';
      source.on('update', (snapshot) => {
        const text = printHuman(snapshot);
        if (text !== last) {
          last = text;
          process.stdout.write(`${text}\n`);
        }
      });
      await new Promise((resolve) => {
        const stop = async () => {
          try {
            await source.stop();
          } catch {
            // ignore
          }
          resolve();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return 0;
    }

    if (source.getSnapshot().status === 'starting') {
      await waitFor(() => source.getSnapshot().status !== 'starting', 2500);
    }
    process.stdout.write(`${JSON.stringify(source.getSnapshot(), null, 2)}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`[smtc] 诊断运行失败：${err && err.stack ? err.stack : err}\n`);
    return 1;
  } finally {
    try {
      await source.stop();
    } catch {
      // ignore
    }
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

module.exports = {
  createSmtcSource,
  SmtcSource,
  // re-exports for tests / advanced use
  mapSourceApp,
  resolveSessionApp,
  parseWindowTitle,
  normalizeWindows,
  buildWindowSessions,
  ProgressStabilizer,
  createTimelineStabilizer,
  DEFAULT_TIMELINE_OPTIONS,
};

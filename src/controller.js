'use strict';

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const { DEMOS, getDemo } = require('./demos');

class ControllerError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ControllerError';
    this.status = status;
  }
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function cleanText(value, max = 300) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function normKey(value) {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

function artistTokens(value) {
  return normKey(value)
    .replace(/\b(?:feat|ft|featuring|with)\b\.?/g, ' / ')
    .split(/[\s]*[\/&,，、;；|·・×]+[\s]*|\s+x\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 判断两个自动捕获 key 是否指向同一首歌，只允许 smtc:/window: 前缀不同。
 * 网易云窗口标题的歌手常写成「A/B」，SMTC 可能只报「A」；暂停或内存失效时两者会互相切换，
 * 不能把它当成换歌而清空歌词。
 */
function sameAutoSong(prevKey, nextKey, prevTrack, nextTrack) {
  if (!prevKey || !nextKey || prevKey === nextKey) return false;
  if (!/^(?:smtc|window):/.test(prevKey) || !/^(?:smtc|window):/.test(nextKey)) return false;
  if (!prevTrack || !nextTrack) return false;
  if (String(prevTrack.appId || '').toLowerCase() !== String(nextTrack.appId || '').toLowerCase()) return false;
  const ta = normKey(prevTrack.title);
  const tb = normKey(nextTrack.title);
  if (!ta || ta !== tb) return false;
  const aa = cleanText(prevTrack.artist);
  const ab = cleanText(nextTrack.artist);
  if (!aa || !ab || aa === '未知歌手' || ab === '未知歌手') return true;
  if (normKey(aa) === normKey(ab)) return true;
  const xa = artistTokens(aa);
  const xb = artistTokens(ab);
  if (!xa.length || !xb.length) return false;
  const sa = new Set(xa);
  const sb = new Set(xb);
  return xa.every((t) => sb.has(t)) || xb.every((t) => sa.has(t));
}

function hashText(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 12);
}

function withTimeout(promise, ms, message = '操作超时') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function normalizeSmtcSnapshot(snapshot) {
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const normalizeSession = (x) => ({
    appId: String(x.appId || x.sourceAppId || 'unknown'),
    appName: String(x.appName || x.appId || '未知播放器'),
    providerHint: x.providerHint || null,
    title: cleanText(x.title || x.trackTitle || '', 200),
    artist: cleanText(x.artist, 200),
    album: cleanText(x.album, 200),
    albumArt: typeof x.albumArt === 'string' ? x.albumArt : '',
    status: ['playing', 'paused', 'stopped'].includes(x.status) ? x.status : 'paused',
    positionMs: Math.max(0, finiteNumber(x.positionMs, 0)),
    durationMs: Math.max(0, finiteNumber(x.durationMs, 0)),
    sourceAppId: String(x.sourceAppId || x.appId || ''),
    timelineValid: x.timelineValid !== false,
    positionSource: x.positionSource || 'smtc',
    updatedAt: finiteNumber(x.updatedAt, Date.now()),
  });
  const sessions = (Array.isArray(s.sessions) ? s.sessions : [])
    .filter((x) => x && typeof x === 'object' && (x.title || x.artist))
    .map(normalizeSession);
  let windowSessions = (Array.isArray(s.windowSessions) ? s.windowSessions : [])
    .filter((x) => x && typeof x === 'object' && (x.title || x.artist))
    .map((x) => {
      // 网易云内存时间轴可用时带 positionSource:'netease-memory'；否则保留窗口兜底形状。
      const precise = x.positionSource === 'netease-memory';
      return {
        ...normalizeSession({
          ...x,
          status: precise ? (x.status === 'paused' ? 'paused' : 'playing') : 'playing',
          timelineValid: precise ? true : false,
          positionSource: precise ? 'netease-memory' : 'window',
        }),
        fallbackCandidate: true,
        windowTitle: String(x.windowTitle || ''),
        ...(precise ? {
          memoryPlaying: Boolean(x.memoryPlaying),
          memoryRawSeconds: x.memoryRawSeconds,
          memoryUpdatedAt: finiteNumber(x.memoryUpdatedAt, Date.now()),
        } : {}),
      };
    });
  // 如果原生桥只给了 windows 列表，也尽量兜底转换（windowSessions 优先）
  if (!windowSessions.length && Array.isArray(s.windows)) {
    windowSessions = s.windows
      .filter((w) => w && typeof w === 'object' && (w.title || w.trackTitle || w.windowTitle))
      .map((w) => ({
        ...normalizeSession({
          appId: w.appId || w.sourceAppId || 'unknown',
          appName: w.appName || w.appId || '未知播放器',
          providerHint: w.providerHint || null,
          title: w.title || w.trackTitle || '',
          artist: w.artist || '',
          album: '',
          status: 'playing',
          timelineValid: false,
          positionSource: 'window',
        }),
        fallbackCandidate: true,
        windowTitle: String(w.windowTitle || w.title || ''),
      }));
  }
  return {
    available: Boolean(s.available),
    status: s.status || (s.available ? 'running' : 'unavailable'),
    message: String(s.message || ''),
    sessions,
    windowSessions,
    neteaseMemory: s.neteaseMemory && typeof s.neteaseMemory === 'object' ? {
      available: Boolean(s.neteaseMemory.available),
      rawSeconds: Number.isFinite(Number(s.neteaseMemory.rawSeconds)) ? Number(s.neteaseMemory.rawSeconds) : null,
      positionMs: Math.max(0, finiteNumber(s.neteaseMemory.positionMs, 0)),
      playing: s.neteaseMemory.memoryPlaying ?? s.neteaseMemory.playing ?? null,
      status: s.neteaseMemory.memoryStatus || null,
      reason: s.neteaseMemory.reason || null,
      updatedAt: finiteNumber(s.neteaseMemory.updatedAt, Date.now()),
    } : null,
    updatedAt: finiteNumber(s.updatedAt, Date.now()),
  };
}

function emptyLyrics(status = 'idle', offsetMs = 0) {
  return {
    status,
    provider: null,
    providerName: null,
    id: null,
    title: null,
    artist: null,
    album: null,
    albumArt: null,
    durationMs: null,
    lines: [],
    synced: true,
    instrumental: false,
    offsetMs,
    locked: false,
    matched: false,
    error: null,
    attempts: [],
    fetchedAt: null,
  };
}

function normalizeLines(lines) {
  if (!Array.isArray(lines)) return [];
  return lines
    .filter((l) => l && typeof l === 'object')
    .map((l, i) => ({
      timeMs: Math.max(0, finiteNumber(l.timeMs, 0)),
      text: String(l.text ?? ''),
      translation: String(l.translation ?? ''),
      romaji: String(l.romaji ?? ''),
      _i: i,
    }))
    .sort((a, b) => a.timeMs - b.timeMs || a._i - b._i)
    .map(({ _i, ...l }) => l);
}

class Controller extends EventEmitter {
  constructor({
    configStore,
    lyricsService,
    smtcSource = null,
    pluginManager = null,
    logger,
    demos = DEMOS,
    // 自动源短暂丢失时保留最后曲目的宽限时间（测试可调小）。
    autoHoldGraceMs = 5000,
    autoHoldPausedMs = 5 * 60 * 1000,
  }) {
    super();
    this.configStore = configStore;
    this.config = configStore.config;
    this.lyricsService = lyricsService;
    this.smtcSource = smtcSource;
    this.pluginManager = pluginManager;
    this.logger = logger;
    this.demos = demos;
    this.log = logger?.child ? logger.child('controller') : logger;

    this.mode = ['auto', 'stage', 'external'].includes(this.config.sourceMode) ? this.config.sourceMode : 'auto';
    this.revision = 0;
    this.started = false;
    this.startedAt = Date.now();
    this.stopping = false;
    this._timer = null;
    this._stageTimer = null;
    this._lyricToken = 0;
    this._lastLyricsPromise = null;
    this._smtcSummary = '';
    this._lastSmtcSessionKey = null;
    this._autoChoice = null;
    this._windowClock = null;
    this._memoryLatch = null;
    this._autoHold = null;
    this._autoHoldGraceMs = Math.max(0, finiteNumber(autoHoldGraceMs, 5000));
    this._autoHoldPausedMs = Math.max(0, finiteNumber(autoHoldPausedMs, 5 * 60 * 1000));
    this._pollingPlugins = false;
    this._onSmtcUpdate = null;
    this._lastState = null;

    this.smtc = normalizeSmtcSnapshot({ available: false, status: 'unavailable', message: '播放器捕获尚未启动', sessions: [], windowSessions: [] });
    this.stage = {
      track: null,
      lyric: null,
      playState: 'stopped',
      anchorPos: 0,
      anchorAt: Date.now(),
      demoId: null,
      provider: null,
      id: null,
    };
    this.external = {
      track: null,
      lyric: null,
      status: 'paused',
      anchorPos: 0,
      anchorAt: Date.now(),
      lastIngestAt: null,
    };
    this.pluginSnapshots = new Map();
    this.pluginErrors = new Map();
    this.lyrics = emptyLyrics('idle', this.config.lyricOffsetMs || 0);
    this.lyricsKey = null;
    this.currentTrackKey = null;
    this.currentTrack = null;
    this.manualLyric = null;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  async start() {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this.startedAt = Date.now();

    // 上次停留在 stage/external，但运行态没有可恢复的曲目：回到 auto，避免重启后显示假播放。
    if (this.mode === 'stage' && !this.stage.track) {
      this.mode = 'auto';
      this.config.sourceMode = 'auto';
      try { this.configStore.save(); } catch {}
    } else if (this.mode === 'external' && !this.external.track) {
      this.mode = 'auto';
      this.config.sourceMode = 'auto';
      try { this.configStore.save(); } catch {}
    }

    if (this.smtcSource) {
      this._onSmtcUpdate = (snapshot) => {
        if (this.stopping) return;
        this._ingestSmtcSnapshot(snapshot || this.smtcSource.getSnapshot?.());
      };
      this.smtcSource.on?.('update', this._onSmtcUpdate);
      try {
        await this.smtcSource.start?.();
      } catch (err) {
        this.log?.warn?.(`SMTC 捕获启动异常：${err.message}`);
      }
      this._ingestSmtcSnapshot(this.smtcSource.getSnapshot?.(), { quiet: true });
    }

    if (this.pluginManager) {
      try {
        await this.pluginManager.load();
      } catch (err) {
        this.log?.warn?.(`本地扩展加载异常：${err.message}`);
      }
      try {
        await this._pollPlugins();
      } catch {}
    }

    this._syncNow({ publish: true });
    if (this.mode === 'stage') this._scheduleStageEnd();
    this._timer = setInterval(() => { this._tick().catch(() => {}); }, 700);
    if (typeof this._timer.unref === 'function') this._timer.unref();
    this._tick().catch(() => {});
  }

  async stop() {
    this.stopping = true;
    if (this._timer) clearInterval(this._timer);
    if (this._stageTimer) clearTimeout(this._stageTimer);
    this._timer = null;
    this._stageTimer = null;
    if (this.smtcSource && this._onSmtcUpdate) {
      this.smtcSource.off?.('update', this._onSmtcUpdate);
    }
    try { await this.smtcSource?.stop?.(); } catch {}
  }

  async _tick() {
    if (this.stopping) return;
    if (this.smtcSource) {
      try {
        const snap = this.smtcSource.getSnapshot?.();
        if (snap) this._ingestSmtcSnapshot(snap);
      } catch {}
    }
    await this._pollPlugins();
  }

  _ingestSmtcSnapshot(snapshot, { quiet = false } = {}) {
    if (!snapshot) return;
    const next = normalizeSmtcSnapshot(snapshot);
    const summary = next.sessions
      .map((s) => `${s.appId}|${s.title}|${s.artist}|${s.status}|${s.timelineValid}|${s.positionSource}`)
      .concat(next.windowSessions.map((s) => `window:${s.appId}|${s.title}|${s.artist}|${s.status}|${s.positionSource}`))
      .concat([`neteaseMemory:${next.neteaseMemory?.available ? 1 : 0}|${next.neteaseMemory?.status || ''}`])
      .join('\n');
    const changed = summary !== this._smtcSummary;
    this.smtc = next;
    this._smtcSummary = summary;
    if (this.stopping) return;
    if (this.mode === 'auto') {
      if (!quiet) this._syncNow({ publish: true });
      else {
        // 启动时只建立初始状态，避免在 server 尚未监听 WS 前广播。
        this._syncNow({ publish: false });
      }
    } else if (changed && !quiet) {
      this._publish();
    }
  }

  // ───────────────────────────── source computation ─────────────────────────────

  _sessionTier(session) {
    const hint = String(session.providerHint || '').toLowerCase();
    const id = `${session.appId || ''} ${session.sourceAppId || ''}`.toLowerCase();
    if (['netease', 'qq', 'kugou', 'kuwo', 'spotify', 'foobar2000', 'musicbee', 'aimp', 'applemusic', 'lxmusic'].includes(hint)) {
      return { tier: 'primary', priority: 100 };
    }
    if (/cloudmusic|qqmusic|kugou|kwmusic|spotify|foobar|musicbee|aimp|applemusic|lxmusic|lx-music/.test(id)) {
      return { tier: 'primary', priority: 100 };
    }
    if (/msedge|chrome|firefox|brave|opera|vivaldi|iexplore/.test(id)) {
      return { tier: 'secondary', priority: 10 };
    }
    return { tier: 'secondary', priority: 40 };
  }

  _pickSmtcSession(sessions) {
    const keyOf = (s) => `${s.appId}|${normKey(s.title)}|${normKey(s.artist)}`;
    const decorated = sessions.map((s) => {
      const meta = this._sessionTier(s);
      return { s, ...meta, isPrev: keyOf(s) === this._lastSmtcSessionKey };
    });
    if (!decorated.length) return null;
    // 音乐类应用优先于浏览器等通用媒体；暂停的音乐应用也优先于正在播放的浏览器视频
    const primary = decorated.filter((x) => x.tier === 'primary');
    const base = primary.length ? primary : decorated;
    const playing = base.filter((x) => x.s.status === 'playing');
    const pool = playing.length ? playing : base;
    pool.sort((a, b) => (b.priority - a.priority) || (Number(b.isPrev) - Number(a.isPrev)));
    const chosen = pool[0]?.s || null;
    if (chosen) this._lastSmtcSessionKey = keyOf(chosen);
    return chosen;
  }

  _windowTrack(session) {
    const title = cleanText(session.title, 200) || '未知歌曲';
    const artist = cleanText(session.artist, 200) || '';
    return {
      key: `window:${session.appId || 'unknown'}:${normKey(title)}:${normKey(artist)}`,
      title,
      artist: artist || '未知歌手',
      album: cleanText(session.album, 200),
      albumArt: session.albumArt || '',
      durationMs: Math.max(0, finiteNumber(session.durationMs, 0)),
      appId: session.appId || 'unknown',
      appName: session.appName || session.appId || '未知播放器',
      providerHint: session.providerHint || null,
    };
  }

  _smtcTrack(session) {
    const title = cleanText(session.title, 200) || '未知歌曲';
    const artist = cleanText(session.artist, 200) || '未知歌手';
    return {
      key: `smtc:${session.appId || 'unknown'}:${normKey(title)}:${normKey(artist)}`,
      title,
      artist,
      album: cleanText(session.album, 200),
      albumArt: session.albumArt || '',
      durationMs: Math.max(0, finiteNumber(session.durationMs, 0)),
      appId: session.appId || 'unknown',
      appName: session.appName || session.appId || '未知播放器',
      providerHint: session.providerHint || null,
    };
  }

  /**
   * 网易云暂停时内存时间轴常变成 rawSeconds=-1，同一首歌的 SMTC 会话却还在（可能是 paused）。
   * 这时继续把「内存失效前的窗口」当作可信来源，配合 _memoryLatch 冻结在最后真实位置，
   * 避免 key 从 window: 切到 smtc: 造成进度跳变或重新取词。
   */
  _latchFallbackWindows() {
    const latch = this._memoryLatch;
    if (!latch || !latch.key) return [];
    const out = [];
    for (const w of this.smtc.windowSessions) {
      if (!w.title || w.positionSource === 'netease-memory') continue;
      const wt = this._windowTrack(w);
      if (wt.key !== latch.key) continue;
      const sameApp = this.smtc.sessions.filter((s) =>
        s.appId === w.appId || (s.providerHint && w.providerHint && s.providerHint === w.providerHint));
      const conflicting = sameApp.some((s) => {
        if (s.status === 'playing') return true;
        const st = this._smtcTrack(s);
        return !sameAutoSong(wt.key, st.key, wt, st);
      });
      if (!conflicting) out.push(w);
    }
    return out;
  }

  _pluginTrack(snap) {
    const t = snap.track;
    const title = cleanText(t.title, 200) || '未知歌曲';
    const artist = cleanText(t.artist, 200) || '未知歌手';
    return {
      key: `plugin:${snap.sourceKey}:${normKey(title)}:${normKey(artist)}`,
      title,
      artist,
      album: cleanText(t.album, 200),
      albumArt: typeof t.albumArt === 'string' ? t.albumArt : '',
      durationMs: Math.max(0, finiteNumber(t.durationMs, finiteNumber(snap.durationMs, 0))),
      appId: `plugin:${snap.sourceKey}`,
      appName: `扩展 · ${snap.sourceName}`,
      providerHint: t.providerHint || snap.providerHint || null,
    };
  }

  _pickAuto() {
    // 网易云内存时间轴可用时，优先于同一应用的 SMTC 会话：
    // 部分客户端版本的 SMTC 状态/时间轴不可靠（甚至把播放中报成暂停），内存时间轴才是真实值。
    const memoryWindows = this.smtc.windowSessions.filter((w) => w.positionSource === 'netease-memory');
    const latchWindows = this._latchFallbackWindows();
    const preferredWindows = [...memoryWindows];
    const preferredKeys = new Set(preferredWindows.map((w) => this._windowTrack(w).key));
    for (const w of latchWindows) {
      const key = this._windowTrack(w).key;
      if (preferredKeys.has(key)) continue;
      preferredKeys.add(key);
      preferredWindows.push(w);
    }
    const memoryProviders = new Set(preferredWindows.map((w) => w.providerHint).filter(Boolean));
    const memoryAppIds = new Set(preferredWindows.map((w) => w.appId).filter(Boolean));
    const smtcSessions = this.smtc.sessions.filter((s) => {
      if (s.providerHint && memoryProviders.has(s.providerHint)) return false;
      return !memoryAppIds.has(s.appId);
    });
    const smtcPick = this._pickSmtcSession(smtcSessions);
    const smtcMeta = smtcPick ? this._sessionTier(smtcPick) : null;
    const plugins = [...this.pluginSnapshots.values()].sort((a, b) => b.priority - a.priority || a.sourceKey.localeCompare(b.sourceKey));
    const pluginPick = plugins[0] || null;
    const candidates = [];
    if (smtcPick) {
      candidates.push({
        kind: 'smtc',
        choiceId: 'smtc',
        tier: smtcMeta.tier,
        priority: smtcMeta.priority,
        status: smtcPick.status,
        track: this._smtcTrack(smtcPick),
        positionMs: Math.max(0, finiteNumber(smtcPick.positionMs, 0)),
        durationMs: Math.max(0, finiteNumber(smtcPick.durationMs, 0)),
        updatedAt: finiteNumber(smtcPick.updatedAt, Date.now()),
        positionSource: smtcPick.positionSource || 'smtc',
      });
    }
    // 窗口标题兜底：仅在对应应用没有 SMTC 会话时使用
    const smtcHints = new Set(this.smtc.sessions.map((s) => `${s.providerHint || ''}|${s.appId || ''}`));
    const smtcProviders = new Set(this.smtc.sessions.map((s) => s.providerHint).filter(Boolean));
    const fallbackWindows = this.smtc.windowSessions
      .filter((w) => {
        if (!w.title) return false;
        // 内存时间轴是同一应用更可信的时间源，即使该应用同时上报了 SMTC 也保留。
        if (w.positionSource === 'netease-memory') return true;
        // 内存失效后仍命中 _memoryLatch 的同一首歌，也继续优先于同应用的暂停 SMTC。
        if (preferredKeys.has(this._windowTrack(w).key)) return true;
        if (smtcProviders.has(w.providerHint)) return false;
        return !smtcHints.has(`${w.providerHint || ''}|${w.appId || ''}`);
      })
      .sort((a, b) => {
        const rank = (w) => ({ netease: 82, qq: 81, kugou: 80, kuwo: 79 }[w.providerHint] || 70);
        return rank(b) - rank(a);
      });
    if (fallbackWindows.length) {
      const w = fallbackWindows[0];
      const track = this._windowTrack(w);
      const now = Date.now();
      const rank = { netease: 82, qq: 81, kugou: 80, kuwo: 79 }[w.providerHint] || 70;
      const durationHint = w.durationMs || (this.lyricsKey === track.key ? this.lyrics.durationMs : 0) || 0;
      let status = 'playing';
      let pos = 0;
      let updatedAt = now;
      let positionSource = 'window';
      if (w.positionSource === 'netease-memory') {
        // 网易云真实内存时间轴：位置/暂停/拖动都由原生桥直接读出。
        status = w.status === 'paused' ? 'paused' : 'playing';
        pos = Math.max(0, finiteNumber(w.positionMs, 0));
        updatedAt = finiteNumber(w.updatedAt, now);
        positionSource = 'netease-memory';
        this._memoryLatch = { key: track.key, positionMs: pos, status, updatedAt };
        this._windowClock = null;
      } else if (this._memoryLatch && this._memoryLatch.key === track.key) {
        // 之前读到过真实进度、现在内存读取不可用（例如暂停/停止后值为 -1）：
        // 停在最后已知位置，不再用本地时钟伪造前进；内存恢复后会自动继续。
        status = 'paused';
        pos = Math.max(0, finiteNumber(this._memoryLatch.positionMs, 0));
        if (durationHint > 0) pos = Math.min(pos, durationHint);
        updatedAt = now;
        positionSource = 'window';
      } else {
        if (!this._windowClock || this._windowClock.key !== track.key) {
          this._windowClock = { key: track.key, startedAt: now };
        }
        pos = Math.max(0, now - this._windowClock.startedAt);
        if (durationHint > 0 && pos >= durationHint) {
          pos = pos % durationHint;
          this._windowClock.startedAt = now - pos;
        }
      }
      candidates.push({
        kind: 'window',
        choiceId: `window:${w.appId}`,
        tier: 'primary',
        priority: rank,
        status,
        track,
        positionMs: pos,
        durationMs: durationHint,
        updatedAt,
        positionSource,
      });
    }
    if (pluginPick) {
      candidates.push({
        kind: 'plugin',
        choiceId: `plugin:${pluginPick.sourceKey}`,
        tier: pluginPick.priority >= 50 ? 'primary' : 'secondary',
        priority: pluginPick.priority,
        status: pluginPick.status,
        track: this._pluginTrack(pluginPick),
        positionMs: Math.max(0, finiteNumber(pluginPick.positionMs, 0)),
        durationMs: Math.max(0, finiteNumber(pluginPick.durationMs, pluginPick.track?.durationMs || 0)),
        updatedAt: finiteNumber(pluginPick.updatedAt, Date.now()),
        positionSource: 'plugin',
      });
    }
    if (!candidates.length) {
      this._autoChoice = null;
      return null;
    }
    const primary = candidates.filter((c) => c.tier === 'primary');
    const base = primary.length ? primary : candidates;
    const playing = base.filter((c) => c.status === 'playing');
    let pool = (playing.length ? playing : base).slice();
    pool.sort((a, b) => {
      const prevDiff = Number(b.choiceId === this._autoChoice) - Number(a.choiceId === this._autoChoice);
      if (b.priority !== a.priority) return b.priority - a.priority;
      return prevDiff || (a.kind === 'smtc' ? -1 : 1);
    });
    const chosen = pool[0];
    this._autoChoice = chosen.choiceId;
    return chosen;
  }

  _idleNow(now) {
    return {
      status: 'stopped',
      positionMs: 0,
      durationMs: 0,
      updatedAt: now,
      positionSource: 'none',
      track: null,
    };
  }

  _enrich(nowPlaying, now) {
    const np = { ...nowPlaying };
    if (np.track) {
      let track = { ...np.track };
      if (this.lyricsKey === track.key && this.lyrics.status === 'ready') {
        if (!track.albumArt && this.lyrics.albumArt) track.albumArt = this.lyrics.albumArt;
        if (!track.durationMs && this.lyrics.durationMs) track.durationMs = this.lyrics.durationMs;
      }
      np.track = track;
      if (!np.durationMs && track.durationMs) np.durationMs = track.durationMs;
      if (!np.track.albumArt && this.lyricsKey === track.key) np.track.albumArt = this.lyrics.albumArt || '';
      if (np.durationMs > 0) np.positionMs = clamp(np.positionMs, 0, np.durationMs);
      else np.positionMs = Math.max(0, np.positionMs);
    } else {
      np.track = null;
    }
    return np;
  }

  _autoNow(now) {
    const pick = this._pickAuto();
    if (!pick) {
      const held = this._heldAutoNow(now);
      if (held) return held;
      this._autoHold = null;
      this._memoryLatch = null;
      this._windowClock = null;
      return this._idleNow(now);
    }
    const status = pick.status === 'playing' ? 'playing' : 'paused';
    const nowPlaying = {
      status,
      positionMs: pick.positionMs,
      durationMs: pick.durationMs,
      updatedAt: pick.updatedAt || now,
      positionSource: pick.positionSource,
      track: pick.track,
    };
    const enriched = this._enrich(nowPlaying, now);
    this._rememberAutoHold(enriched, pick.status, now);
    return enriched;
  }

  /**
   * 自动源短暂消失（原生桥重启、播放器暂停后不再上报、窗口扫描空帧）时保留最后已知曲目，
   * 避免 _pickAuto 返回 null → _idleNow → 默认主题 no-track 把整屏清空。
   * 暂停时（网易云进程仍在）一直保留；播放中消失或其它播放器只保留宽限时间，随后回到 idle。
   */
  _rememberAutoHold(nowPlaying, rawStatus, now) {
    this._autoHold = {
      nowPlaying: { ...nowPlaying, track: nowPlaying.track ? { ...nowPlaying.track } : null },
      rawStatus,
      at: now,
      appId: nowPlaying.track?.appId || '',
    };
  }

  _neteaseProcessAlive() {
    const mem = this.smtc?.neteaseMemory;
    if (!this.smtc?.available || !mem) return false;
    const reason = String(mem.reason || '');
    return !['cloudmusic_not_running', 'bridge_unavailable', 'bridge_error', 'bridge_starting', 'not_running', 'not_reported'].includes(reason);
  }

  _autoHoldTtlMs(hold) {
    const isNetease = /cloudmusic/i.test(String(hold?.appId || ''));
    const alive = isNetease && this._neteaseProcessAlive();
    if (hold?.rawStatus === 'paused') {
      if (alive) return Infinity;
      return isNetease ? this._autoHoldGraceMs : this._autoHoldPausedMs;
    }
    return alive ? this._autoHoldPausedMs : this._autoHoldGraceMs;
  }

  _heldAutoNow(now) {
    const hold = this._autoHold;
    if (!hold || !hold.nowPlaying?.track) return null;
    if (now - hold.at > this._autoHoldTtlMs(hold)) return null;
    return {
      status: 'paused',
      positionMs: hold.nowPlaying.positionMs,
      durationMs: hold.nowPlaying.durationMs,
      updatedAt: now,
      positionSource: hold.nowPlaying.positionSource,
      track: { ...hold.nowPlaying.track },
    };
  }

  _stageNow(now) {
    const st = this.stage;
    if (!st.track) return this._idleNow(now);
    const duration = st.track.durationMs || st.lyric?.durationMs || 0;
    const elapsed = st.playState === 'playing' ? Math.max(0, now - st.anchorAt) : 0;
    let pos = st.anchorPos + elapsed;
    pos = duration > 0 ? clamp(pos, 0, duration) : Math.max(0, pos);
    const nowPlaying = {
      status: ['playing', 'paused', 'stopped'].includes(st.playState) ? st.playState : 'paused',
      positionMs: pos,
      durationMs: duration,
      updatedAt: now,
      positionSource: 'stage',
      track: { ...st.track, durationMs: duration },
    };
    return this._enrich(nowPlaying, now);
  }

  _externalNow(now) {
    const ex = this.external;
    if (!ex.track) return this._idleNow(now);
    const duration = ex.track.durationMs || ex.lyric?.durationMs || 0;
    const elapsed = ex.status === 'playing' ? Math.max(0, now - ex.anchorAt) : 0;
    let pos = ex.anchorPos + elapsed;
    pos = duration > 0 ? clamp(pos, 0, duration) : Math.max(0, pos);
    const nowPlaying = {
      status: ex.status,
      positionMs: pos,
      durationMs: duration,
      updatedAt: now,
      positionSource: 'external',
      track: { ...ex.track, durationMs: duration },
    };
    return this._enrich(nowPlaying, now);
  }

  _computeNow(now = Date.now()) {
    if (this.mode === 'stage') return this._stageNow(now);
    if (this.mode === 'external') return this._externalNow(now);
    return this._autoNow(now);
  }

  // ───────────────────────────── state / publish ─────────────────────────────

  _buildState() {
    const now = Date.now();
    const nowPlaying = this._computeNow(now);
    const smtcSessions = this.smtc.sessions;
    const windowSessions = this.smtc.windowSessions;
    return {
      revision: this.revision,
      sourceMode: this.mode,
      nowPlaying,
      lyrics: {
        status: this.lyrics.status,
        provider: this.lyrics.provider,
        providerName: this.lyrics.providerName,
        id: this.lyrics.id,
        title: this.lyrics.title,
        artist: this.lyrics.artist,
        album: this.lyrics.album,
        albumArt: this.lyrics.albumArt,
        durationMs: this.lyrics.durationMs,
        lines: this.lyrics.lines,
        synced: this.lyrics.synced,
        instrumental: this.lyrics.instrumental,
        offsetMs: this.config.lyricOffsetMs || 0,
        locked: Boolean(this.lyrics.locked),
        matched: Boolean(this.lyrics.matched),
        error: this.lyrics.error,
        attempts: Array.isArray(this.lyrics.attempts) ? this.lyrics.attempts : [],
        fetchedAt: this.lyrics.fetchedAt,
      },
      sources: {
        smtc: {
          available: this.smtc.available,
          status: this.smtc.status,
          message: this.smtc.message,
          updatedAt: this.smtc.updatedAt,
          sessions: smtcSessions.map((s) => ({
            appId: s.appId,
            appName: s.appName,
            providerHint: s.providerHint,
            title: s.title,
            artist: s.artist,
            album: s.album,
            status: s.status,
            positionMs: s.positionMs,
            durationMs: s.durationMs,
            sourceAppId: s.sourceAppId,
            timelineValid: s.timelineValid,
            positionSource: s.positionSource,
            updatedAt: s.updatedAt,
          })),
          windows: windowSessions.map((w) => ({
            appId: w.appId,
            appName: w.appName,
            providerHint: w.providerHint,
            title: w.title,
            artist: w.artist,
            windowTitle: w.windowTitle || '',
            positionSource: w.positionSource || 'window',
          })),
          fallbackActive: nowPlaying.positionSource === 'window',
          memoryActive: nowPlaying.positionSource === 'netease-memory',
          neteaseMemory: this.smtc.neteaseMemory || null,
        },
        stage: {
          playing: this.stage.playState === 'playing',
          demoId: this.stage.demoId,
          provider: this.stage.provider,
          id: this.stage.id,
          title: this.stage.track?.title || null,
        },
        external: {
          active: Boolean(this.external.track),
          lastIngestAt: this.external.lastIngestAt,
          title: this.external.track?.title || null,
        },
        plugins: this.pluginManager ? this.pluginManager.getRuntimeStatus() : [],
      },
    };
  }

  getState() {
    const state = this._buildState();
    this._lastState = state;
    return state;
  }

  _publish() {
    this.revision += 1;
    const state = this._buildState();
    this._lastState = state;
    this.emit('state', state);
    return state;
  }

  _beginLyrics(key, track) {
    const token = ++this._lyricToken;
    if (this.manualLyric && this.manualLyric.key !== key) this.manualLyric = null;
    if (!key) {
      this.lyrics = emptyLyrics('idle', this.config.lyricOffsetMs || 0);
      this.lyricsKey = null;
      this._lastLyricsPromise = null;
      return null;
    }
    const preset = this._presetFor(key, track);
    if (preset) {
      this._applyLyric(preset.bundle, { locked: preset.locked, matched: true, attempts: [] });
      this._lastLyricsPromise = null;
      return null;
    }
    this.lyrics = emptyLyrics('loading', this.config.lyricOffsetMs || 0);
    this.lyricsKey = null;
    const override = this.config.lyricOverrides?.[key] || null;
    const promise = this._resolveAndApply(track, token, override)
      .catch((err) => {
        if (token !== this._lyricToken) return;
        this.lyrics = this._errorLyrics(err);
        this.lyricsKey = this.currentTrackKey;
        this.log?.error?.(`歌词解析异常：${err.message}`);
        this._publish();
      })
      .finally(() => {
        if (token !== this._lyricToken) return;
        if (this._isCurrent(token, track)) this._publish();
      });
    this._lastLyricsPromise = promise;
    return promise;
  }

  _presetFor(key, track) {
    if (!key) return null;
    if (this.manualLyric && this.manualLyric.key === key) {
      return { bundle: this.manualLyric.bundle, locked: this.manualLyric.locked !== false };
    }
    if (this.mode === 'stage' && this.stage.lyric && this.stage.track?.key === key) {
      return { bundle: this.stage.lyric, locked: false };
    }
    if (this.mode === 'external' && this.external.lyric && this.external.track?.key === key) {
      return { bundle: this.external.lyric, locked: false };
    }
    return null;
  }

  _normalizeBundle(bundle, track) {
    if (!bundle) return null;
    return {
      provider: bundle.provider || 'unknown',
      providerName: bundle.providerName || bundle.provider || '歌词',
      id: bundle.id !== undefined && bundle.id !== null ? String(bundle.id) : null,
      title: bundle.title ?? track?.title ?? null,
      artist: bundle.artist ?? track?.artist ?? null,
      album: bundle.album ?? track?.album ?? null,
      albumArt: bundle.albumArt || bundle.coverUrl || '',
      durationMs: Math.max(0, finiteNumber(bundle.durationMs, track?.durationMs || 0)),
      lines: normalizeLines(bundle.lines),
      synced: bundle.synced !== undefined ? Boolean(bundle.synced) : true,
      instrumental: Boolean(bundle.instrumental),
      attempts: Array.isArray(bundle.attempts) ? bundle.attempts : [],
      fetchedAt: finiteNumber(bundle.fetchedAt, Date.now()),
    };
  }

  _applyLyric(bundle, { locked = false, matched = true, attempts = null } = {}) {
    const b = this._normalizeBundle(bundle, this.currentTrack);
    if (!b) return;
    this.lyrics = {
      status: 'ready',
      provider: b.provider,
      providerName: b.providerName,
      id: b.id,
      title: b.title,
      artist: b.artist,
      album: b.album,
      albumArt: b.albumArt,
      durationMs: b.durationMs,
      lines: b.lines,
      synced: b.synced,
      instrumental: b.instrumental,
      offsetMs: this.config.lyricOffsetMs || 0,
      locked: Boolean(locked),
      matched: Boolean(matched),
      error: null,
      attempts: attempts || b.attempts || [],
      fetchedAt: b.fetchedAt,
    };
    this.lyricsKey = this.currentTrackKey;
    // 若 SMTC 会话本身没有时长，把歌词来源的时长回填给原生桥，便于其估算/进度显示。
    if (b.durationMs > 0 && this.currentTrack?.key?.startsWith('smtc:') && typeof this.smtcSource?.setDuration === 'function') {
      try {
        this.smtcSource.setDuration(this.currentTrack.appId, this.currentTrack.key, b.durationMs);
      } catch {}
    }
  }

  _errorLyrics(err) {
    return {
      ...emptyLyrics('error', this.config.lyricOffsetMs || 0),
      error: String(err?.message || err || '歌词加载失败'),
      matched: false,
    };
  }

  _missingLyrics(error = null, attempts = []) {
    return {
      ...emptyLyrics('missing', this.config.lyricOffsetMs || 0),
      error,
      attempts: Array.isArray(attempts) ? attempts : [],
      matched: false,
    };
  }

  _isCurrent(token, track) {
    if (token !== this._lyricToken) return false;
    if (this.currentTrackKey === track.key) return true;
    return sameAutoSong(track.key, this.currentTrackKey, track, this.currentTrack);
  }

  async _resolveAndApply(track, token, override = null) {
    const attempts = [];
    if (override && override.provider && override.id !== undefined) {
      try {
        const bundle = await this.lyricsService.fetchById(override.provider, String(override.id));
        if (!this._isCurrent(token, track)) return;
        this._applyLyric(bundle, { locked: true, matched: true, attempts });
        this.log?.info?.(`已应用锁定歌词：${track.title} — ${track.artist}（${bundle.providerName || override.provider}）`);
        return;
      } catch (err) {
        const reason = String(err?.message || err);
        attempts.push({ provider: override.provider, providerName: override.provider, ok: false, reason });
        this.log?.warn?.(`锁定歌词获取失败，回退自动匹配：${reason}`);
        if (!this._isCurrent(token, track)) return;
      }
    }
    let result = null;
    try {
      result = await this.lyricsService.resolve(track, {
        providerHint: track.providerHint || null,
        preferredProvider: this.config.preferredProvider || 'auto',
      });
    } catch (err) {
      if (!this._isCurrent(token, track)) return;
      this.lyrics = this._errorLyrics(err);
      this.lyricsKey = this.currentTrackKey;
      this.log?.error?.(`歌词来源异常：${err.message}`);
      return;
    }
    if (!this._isCurrent(token, track)) return;
    if (result) {
      const mergedAttempts = [...attempts, ...(Array.isArray(result.attempts) ? result.attempts : [])];
      this._applyLyric(result, { locked: false, matched: true, attempts: mergedAttempts });
      this.log?.info?.(`歌词命中：${track.title} — ${track.artist} ← ${result.providerName || result.provider}`);
    } else {
      this.lyrics = this._missingLyrics('没有找到与当前歌曲匹配的歌词', attempts);
      this.lyricsKey = this.currentTrackKey;
      this.log?.warn?.(`未找到歌词：${track.title} — ${track.artist}`);
    }
  }

  _syncNow({ publish = true } = {}) {
    const now = this._computeNow();
    const nowKey = now.track?.key || null;
    if (nowKey !== this.currentTrackKey) {
      const prevKey = this.currentTrackKey;
      const prevTrack = this.currentTrack;
      const sameSong = sameAutoSong(prevKey, nowKey, prevTrack, now.track) && this.lyrics.status !== 'idle';
      // 切到真正不同的曲目后，旧的网易云内存位置不再适用于这首歌（同曲换源时保留）。
      if (!sameSong && this._memoryLatch && this._memoryLatch.key !== nowKey) this._memoryLatch = null;
      this.currentTrackKey = nowKey;
      this.currentTrack = now.track;
      if (sameSong) {
        // SMTC ↔ 窗口兜底同曲换源（暂停/内存失效/升级时常见）：保留歌词，不进入 loading，
        // 默认主题就不会因为一瞬的 loading/missing 把标题、歌手、歌词、进度全部隐藏。
        if (this.lyrics.status !== 'loading') this.lyricsKey = nowKey;
        this._adoptAutoLyricKey(prevKey, nowKey, now.track);
        if (publish) this._publish();
        return this._lastLyricsPromise || Promise.resolve(this.getState());
      }
      const promise = this._beginLyrics(nowKey, now.track);
      if (publish) this._publish();
      return promise;
    }
    this.currentTrack = now.track;
    if (publish) this._publish();
    return Promise.resolve(this.getState());
  }

  /* 同曲换源时把跟旧 key 绑定的手动锁定/歌词覆盖迁移到新 key，避免换源后丢失。 */
  _adoptAutoLyricKey(prevKey, nextKey, track) {
    if (!prevKey || !nextKey || prevKey === nextKey) return;
    if (this.manualLyric && this.manualLyric.key === prevKey) this.manualLyric.key = nextKey;
    const overrides = this.config.lyricOverrides;
    if (overrides && Object.prototype.hasOwnProperty.call(overrides, prevKey)) {
      if (!Object.prototype.hasOwnProperty.call(overrides, nextKey)) overrides[nextKey] = overrides[prevKey];
      delete overrides[prevKey];
      try { this.configStore.save(); } catch {}
    }
    // 窗口兜底升级到 SMTC 后，把歌词来源的时长回填给原生桥（与 _applyLyric 一致）。
    if (this.lyrics.status === 'ready' && this.lyrics.durationMs > 0
      && String(nextKey).startsWith('smtc:') && typeof this.smtcSource?.setDuration === 'function') {
      try {
        this.smtcSource.setDuration(track?.appId, nextKey, this.lyrics.durationMs);
      } catch {}
    }
  }

  // ───────────────────────────── mode & stage ─────────────────────────────

  _setMode(mode, { save = true } = {}) {
    if (!['auto', 'stage', 'external'].includes(mode)) throw new ControllerError('无效的播放源模式');
    const changed = this.mode !== mode;
    this.mode = mode;
    if (save) {
      this.config.sourceMode = mode;
      try { this.configStore.save(); } catch {}
    }
    if (changed) {
      this._autoChoice = null;
      this._autoHold = null;
      this._memoryLatch = null;
      this._windowClock = null;
      this.log?.info?.(`播放源切换到：${{ auto: '自动捕获', stage: '点歌台', external: '外部推流' }[mode]}`);
    }
    if (mode === 'stage') this._scheduleStageEnd();
    else if (this._stageTimer) {
      clearTimeout(this._stageTimer);
      this._stageTimer = null;
    }
  }

  async setMode(mode) {
    if (!['auto', 'stage', 'external'].includes(mode)) throw new ControllerError('无效的播放源模式', 400);
    if (mode === 'stage' && !this.stage.track) {
      return this.playStage({ demo: this.demos[0].id });
    }
    if (mode === 'auto' && this.smtcSource) {
      try {
        this._ingestSmtcSnapshot(this.smtcSource.getSnapshot?.(), { quiet: true });
      } catch {}
    }
    this._setMode(mode);
    this._syncNow({ publish: true });
    return this.getState();
  }

  _demoBundle(demo) {
    const { parseLrc } = require('./lrc');
    const parsed = parseLrc(demo.lrc, { translationText: demo.translation });
    return {
      provider: 'demo',
      providerName: '内置演示',
      id: demo.id,
      title: demo.title,
      artist: demo.artist,
      album: demo.album,
      albumArt: demo.coverUrl,
      durationMs: demo.durationMs,
      lines: parsed.lines,
      synced: parsed.synced,
      instrumental: parsed.instrumental,
      fetchedAt: Date.now(),
    };
  }

  _makeStageTrack(bundle) {
    const title = cleanText(bundle.title, 200) || '未命名曲目';
    const artist = cleanText(bundle.artist, 200) || '未知歌手';
    return {
      key: `${bundle.provider}:${bundle.id}`,
      title,
      artist,
      album: cleanText(bundle.album, 200),
      albumArt: bundle.albumArt || '',
      durationMs: Math.max(0, finiteNumber(bundle.durationMs, 0)),
      appId: `stage:${bundle.provider}`,
      appName: bundle.provider === 'demo' ? '内置演示播放器' : bundle.providerName || '点歌台',
      providerHint: ['netease', 'qq', 'kugou', 'kuwo'].includes(bundle.provider) ? bundle.provider : null,
    };
  }

  async playStage({ demo, provider, id } = {}) {
    const now = Date.now();
    if (demo) {
      const demoId = demo === true ? this.demos[0].id : String(demo);
      const d = getDemo(demoId);
      if (!d) throw new ControllerError('演示曲目不存在', 404);
      const bundle = this._demoBundle(d);
      this.stage = {
        track: this._makeStageTrack(bundle),
        lyric: bundle,
        playState: 'playing',
        anchorPos: 0,
        anchorAt: now,
        demoId: d.id,
        provider: 'demo',
        id: d.id,
      };
      this.manualLyric = null;
      this._autoChoice = null;
      this._setMode('stage');
      this._syncNow({ publish: true });
      this.log?.info?.(`开始演示：${d.title} — ${d.artist}`);
      return this.getState();
    }
    if (provider && id !== undefined && id !== null) {
      const bundle = await this.lyricsService.fetchById(String(provider), String(id));
      if (!bundle) throw new ControllerError('没有获取到歌词', 404);
      const track = this._makeStageTrack(bundle);
      this.stage = {
        track,
        lyric: this._normalizeBundle(bundle, track),
        playState: 'playing',
        anchorPos: 0,
        anchorAt: Date.now(),
        demoId: null,
        provider: String(provider),
        id: String(id),
      };
      this.manualLyric = null;
      this._autoChoice = null;
      this._setMode('stage');
      this._syncNow({ publish: true });
      this.log?.info?.(`舞台载入：${track.title} — ${track.artist}（${bundle.providerName || provider}）`);
      return this.getState();
    }
    if (!this.stage.track) {
      return this.playStage({ demo: this.demos[0].id });
    }
    if (this.mode !== 'stage') {
      this._setMode('stage');
    }
    if (this.stage.playState !== 'playing') {
      const duration = this.stage.track.durationMs || this.stage.lyric?.durationMs || 0;
      const current = this._stageNow(Date.now());
      this.stage.anchorPos = this.stage.playState === 'stopped' || (duration > 0 && current.positionMs >= duration) ? 0 : current.positionMs;
      this.stage.anchorAt = Date.now();
      this.stage.playState = 'playing';
      this._scheduleStageEnd();
    }
    this._syncNow({ publish: true });
    return this.getState();
  }

  async toggleStage() {
    if (!this.stage.track) {
      return this.playStage({ demo: this.demos[0].id });
    }
    const now = Date.now();
    const current = this._stageNow(now);
    const duration = current.durationMs || 0;
    if (this.stage.playState === 'playing') {
      this.stage.anchorPos = current.positionMs;
      this.stage.anchorAt = now;
      this.stage.playState = 'paused';
      if (this._stageTimer) {
        clearTimeout(this._stageTimer);
        this._stageTimer = null;
      }
      this.log?.info?.('点歌台已暂停');
    } else {
      this.stage.anchorPos = this.stage.playState === 'stopped' || (duration > 0 && current.positionMs >= duration) ? 0 : current.positionMs;
      this.stage.anchorAt = now;
      this.stage.playState = 'playing';
      this._scheduleStageEnd();
      this.log?.info?.('点歌台继续播放');
    }
    this._syncNow({ publish: true });
    return this.getState();
  }

  async seekStage(positionMs) {
    if (!this.stage.track) throw new ControllerError('点歌台还没有载入曲目', 409);
    const duration = this.stage.track.durationMs || this.stage.lyric?.durationMs || 0;
    let pos = finiteNumber(positionMs, 0);
    pos = duration > 0 ? clamp(pos, 0, duration) : Math.max(0, pos);
    this.stage.anchorPos = pos;
    this.stage.anchorAt = Date.now();
    if (this.stage.playState === 'stopped') this.stage.playState = 'paused';
    this._scheduleStageEnd();
    this._syncNow({ publish: true });
    return this.getState();
  }

  _scheduleStageEnd() {
    if (this._stageTimer) {
      clearTimeout(this._stageTimer);
      this._stageTimer = null;
    }
    if (this.mode !== 'stage' || this.stage.playState !== 'playing' || !this.stage.track) return;
    const duration = this.stage.track.durationMs || this.stage.lyric?.durationMs || 0;
    if (duration <= 0) return;
    const cur = this._stageNow(Date.now());
    const remaining = Math.max(0, duration - cur.positionMs);
    this._stageTimer = setTimeout(() => {
      this._stageTimer = null;
      if (this.stopping || this.stage.playState !== 'playing' || this.mode !== 'stage') return;
      // 循环播放：回到开头，重新计时
      this.stage.anchorPos = 0;
      this.stage.anchorAt = Date.now();
      this._scheduleStageEnd();
      this._syncNow({ publish: true });
    }, remaining + 30);
  }

  // ───────────────────────────── lyrics actions ─────────────────────────────

  setOffset(offsetMs) {
    const n = Number(offsetMs);
    if (!Number.isFinite(n)) throw new ControllerError('歌词偏移必须是数字', 400);
    const value = clamp(Math.round(n), -30000, 30000);
    this.config.lyricOffsetMs = value;
    try { this.configStore.save(); } catch {}
    this.lyrics.offsetMs = value;
    this._publish();
    return this.getState();
  }

  async refreshLyrics({ force = false, clearManual = true } = {}) {
    const track = this.currentTrack || this._computeNow().track;
    if (!track) {
      this.lyrics = emptyLyrics('idle', this.config.lyricOffsetMs || 0);
      this.lyricsKey = null;
      this._publish();
      return this.getState();
    }
    if (clearManual && this.manualLyric?.key === track.key) this.manualLyric = null;
    if (force) {
      try {
        if (this.lyrics.provider && this.lyrics.id) this.lyricsService.clearCache?.(this.lyrics.provider, this.lyrics.id);
        const ov = this.config.lyricOverrides?.[track.key];
        if (ov) this.lyricsService.clearCache?.(ov.provider, String(ov.id));
      } catch {}
    }
    const token = ++this._lyricToken;
    const preset = this._presetFor(track.key, track);
    if (preset) {
      this._applyLyric(preset.bundle, { locked: preset.locked, matched: true });
      this._publish();
      return this.getState();
    }
    this.lyrics = emptyLyrics('loading', this.config.lyricOffsetMs || 0);
    this.lyricsKey = null;
    this._publish();
    const override = this.config.lyricOverrides?.[track.key] || null;
    await this._resolveAndApply(track, token, override).catch((err) => {
      if (token !== this._lyricToken) return;
      this.lyrics = this._errorLyrics(err);
      this.lyricsKey = this.currentTrackKey;
    });
    if (token === this._lyricToken) this._publish();
    return this.getState();
  }

  async searchLyrics(query, provider = null, { limit = 8 } = {}) {
    const q = cleanText(query, 120);
    if (!q) throw new ControllerError('请输入要搜索的歌名或歌手', 400);
    const providerId = provider && provider !== 'auto' ? provider : 'netease';
    let results;
    try {
      results = await this.lyricsService.search(providerId, q, { limit: clamp(Number(limit) || 8, 1, 20) });
    } catch (err) {
      throw new ControllerError(`歌词搜索失败：${err.message}`, 502);
    }
    return { provider: providerId, results: Array.isArray(results) ? results : [] };
  }

  async selectLyric(provider, id) {
    if (!provider || id === undefined || id === null || id === '') throw new ControllerError('缺少歌词来源或歌曲 ID', 400);
    const current = this.currentTrack || this._computeNow().track;
    if (!current) throw new ControllerError('当前没有正在播放的歌曲，请先用点歌台试听或切换到播放源', 409);
    let bundle;
    try {
      bundle = await this.lyricsService.fetchById(String(provider), String(id));
    } catch (err) {
      throw new ControllerError(`无法获取所选歌词：${err.message}`, 502);
    }
    if (!bundle) throw new ControllerError('所选歌曲没有可用歌词', 404);
    const track = this.currentTrack || current;
    this.manualLyric = { key: track.key, bundle, locked: true };
    const cfg = this.config;
    cfg.lyricOverrides = cfg.lyricOverrides || {};
    cfg.lyricOverrides[track.key] = { provider: String(provider), id: String(id) };
    const keys = Object.keys(cfg.lyricOverrides);
    if (keys.length > 120) {
      for (const k of keys.slice(0, keys.length - 120)) delete cfg.lyricOverrides[k];
    }
    try { this.configStore.save(); } catch {}
    this._lyricToken += 1;
    this._applyLyric(bundle, { locked: true, matched: true });
    this.log?.info?.(`手动锁定歌词：${track.title} — ${track.artist} ← ${bundle.providerName || provider}`);
    this._publish();
    return this.getState();
  }

  async clearOverride() {
    const track = this.currentTrack || this._computeNow().track;
    const key = track?.key || null;
    if (key) {
      if (this.config.lyricOverrides && this.config.lyricOverrides[key]) {
        delete this.config.lyricOverrides[key];
        try { this.configStore.save(); } catch {}
      }
      if (this.manualLyric?.key === key) this.manualLyric = null;
    }
    await this.refreshLyrics({ force: false, clearManual: true });
    return this.getState();
  }

  _parseLocalBundle(lrcText, { filename = '', title = '', artist = '', album = '', provider = 'local', providerName = '本地 LRC', id = null } = {}) {
    const { parseLrc, parsePlainLyrics } = require('./lrc');
    const text = String(lrcText ?? '').replace(/^\uFEFF/, '');
    if (!text.trim()) throw new ControllerError('歌词内容为空', 400);
    if (text.length > 500 * 1024) throw new ControllerError('歌词内容过长（上限 500KB）', 400);
    let parsed = parseLrc(text);
    let synced = parsed.synced !== false && parsed.lines.some((l) => l.timeMs > 0 || l.timeMs === 0);
    // 若没有任何带时间戳的行且不是纯音乐，则按纯文本处理
    const hasTimestamps = /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/.test(text);
    if (!hasTimestamps && !parsed.instrumental) {
      const plain = parsePlainLyrics(text);
      parsed = { ...plain, meta: parsed.meta || plain.meta || {} };
      synced = false;
    } else if (!parsed.instrumental && !synced) {
      const plain = parsePlainLyrics(text);
      parsed = { ...plain, meta: parsed.meta || plain.meta || {} };
    }
    const fallbackTitle = cleanText(filename.replace(/\.[^.]+$/, ''), 200) || '本地歌词';
    const meta = parsed.meta || {};
    const lines = normalizeLines(parsed.lines);
    const lastTime = lines.length ? lines[lines.length - 1].timeMs : 0;
    const isDemo = provider === 'demo';
    const bundle = {
      provider,
      providerName,
      id: id !== null ? String(id) : `${provider}-${hashText(text)}`,
      title: cleanText(title || meta.title, 200) || fallbackTitle,
      artist: cleanText(artist || meta.artist, 200) || '未知歌手',
      album: cleanText(album || meta.album, 200),
      albumArt: '',
      durationMs: lines.length ? Math.max(15000, lastTime + 10000) : 60000,
      lines,
      synced,
      instrumental: Boolean(parsed.instrumental),
      rawLrc: text,
      fetchedAt: Date.now(),
    };
    return bundle;
  }

  async applyLocalLrc({ lrc, filename = '', applyTo = 'auto', title = '', artist = '', album = '' } = {}) {
    if (typeof lrc !== 'string' || !lrc.trim()) throw new ControllerError('请提供有效的 .lrc 歌词内容', 400);
    let target = applyTo;
    if (!['auto', 'current', 'stage'].includes(target)) target = 'auto';
    const current = this.currentTrack || this._computeNow().track;
    if (target === 'current' && !current) throw new ControllerError('当前没有正在播放的歌曲，无法应用到当前曲目', 409);
    const useStage = target === 'stage' || (target === 'auto' && !current);
    const filenameText = String(filename || '').slice(0, 200);
    if (useStage) {
      const bundle = this._parseLocalBundle(lrc, { filename: filenameText, title, artist, album });
      const track = {
        key: `local:${bundle.id}`,
        title: bundle.title,
        artist: bundle.artist,
        album: bundle.album,
        albumArt: '',
        durationMs: bundle.durationMs,
        appId: 'stage:local',
        appName: '本地 LRC',
        providerHint: null,
      };
      this.stage = {
        track,
        lyric: bundle,
        playState: 'playing',
        anchorPos: 0,
        anchorAt: Date.now(),
        demoId: null,
        provider: 'local',
        id: bundle.id,
      };
      this.manualLyric = null;
      this._autoChoice = null;
      this._setMode('stage');
      this._syncNow({ publish: true });
      this.log?.info?.(`载入本地歌词到舞台：${bundle.title}`);
      return this.getState();
    }
    // 应用到当前曲目（仅本次运行有效）
    const track = current;
    const bundle = this._parseLocalBundle(lrc, {
      filename: filenameText,
      title: title || track.title,
      artist: artist || track.artist,
      album: album || track.album,
    });
    bundle.durationMs = track.durationMs || bundle.durationMs;
    this.manualLyric = { key: track.key, bundle, locked: true };
    this._lyricToken += 1;
    this._applyLyric(bundle, { locked: true, matched: true });
    this.log?.info?.(`已应用本地歌词到当前歌曲：${track.title}`);
    this._publish();
    return this.getState();
  }

  // ───────────────────────────── external ingest ─────────────────────────────

  _parseIngestLyrics(lyrics, track, sourceName = '外部推流') {
    const { parseLrc, parsePlainLyrics } = require('./lrc');
    if (typeof lyrics === 'string') {
      const text = lyrics.replace(/^\uFEFF/, '');
      let parsed = /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/.test(text) ? parseLrc(text) : parsePlainLyrics(text);
      const lines = normalizeLines(parsed.lines);
      return {
        provider: 'external',
        providerName: sourceName,
        id: `external-${hashText(text)}`,
        title: track.title,
        artist: track.artist,
        album: track.album,
        albumArt: track.albumArt || '',
        durationMs: lines.length ? Math.max(15000, lines[lines.length - 1].timeMs + 10000) : 60000,
        lines,
        synced: parsed.synced !== false,
        instrumental: Boolean(parsed.instrumental),
        fetchedAt: Date.now(),
      };
    }
    if (lyrics && typeof lyrics === 'object') {
      let lines = [];
      let synced = true;
      let instrumental = false;
      if (Array.isArray(lyrics.lines)) {
        lines = normalizeLines(lyrics.lines);
        synced = lyrics.synced !== false;
        instrumental = Boolean(lyrics.instrumental);
      } else if (typeof lyrics.lrc === 'string') {
        const parsed = parseLrc(lyrics.lrc, {
          translationText: typeof lyrics.translation === 'string' ? lyrics.translation : undefined,
          romajiText: typeof lyrics.romaji === 'string' ? lyrics.romaji : undefined,
        });
        lines = normalizeLines(parsed.lines);
        synced = parsed.synced !== false;
        instrumental = Boolean(parsed.instrumental);
      } else if (typeof lyrics.plain === 'string') {
        const parsed = parsePlainLyrics(lyrics.plain);
        lines = normalizeLines(parsed.lines);
        synced = false;
      } else {
        return null;
      }
      if (!lines.length && !instrumental) return null;
      return {
        provider: 'external',
        providerName: sourceName,
        id: `external-${hashText(JSON.stringify(lyrics))}`,
        title: track.title,
        artist: track.artist,
        album: track.album,
        albumArt: track.albumArt || '',
        durationMs: lines.length ? Math.max(15000, lines[lines.length - 1].timeMs + 10000) : 60000,
        lines,
        synced,
        instrumental,
        fetchedAt: Date.now(),
      };
    }
    return null;
  }

  async ingest(body) {
    if (!body || typeof body !== 'object') throw new ControllerError('请求体必须是 JSON 对象', 400);
    const title = cleanText(body.title, 200);
    if (!title) throw new ControllerError('title 不能为空', 400);
    const artist = cleanText(body.artist, 200) || '未知歌手';
    const album = cleanText(body.album, 200);
    const albumArt = typeof body.albumArt === 'string' ? body.albumArt.slice(0, 2000) : '';
    const status = ['playing', 'paused', 'stopped'].includes(body.status) ? body.status : 'playing';
    const durationMs = Math.max(0, finiteNumber(body.durationMs, 0));
    const positionMs = Math.max(0, finiteNumber(body.positionMs, 0));
    const sourceName = cleanText(body.sourceName, 60) || '外部推流';
    const providerHint = typeof body.providerHint === 'string' ? body.providerHint.slice(0, 30) : null;
    const rawKey = body.trackKey !== undefined && body.trackKey !== null && String(body.trackKey).trim()
      ? String(body.trackKey).trim().slice(0, 200)
      : `${normKey(title)}:${normKey(artist)}`;
    const key = `external:${rawKey}`;
    const now = Date.now();
    const baseTrack = {
      key,
      title,
      artist,
      album,
      albumArt,
      durationMs,
      appId: 'external',
      appName: sourceName,
      providerHint,
    };
    let lyric = null;
    if (body.lyrics !== undefined && body.lyrics !== null) {
      lyric = this._parseIngestLyrics(body.lyrics, baseTrack, sourceName);
      if (!lyric && body.lyrics !== '') {
        // 无法解析的 lyrics 不阻断播放，回退自动匹配；但空字符串视为“无歌词”
      }
    }
    const finalTrack = { ...baseTrack, durationMs: durationMs || lyric?.durationMs || 0 };
    this.external = {
      track: finalTrack,
      lyric,
      status,
      anchorPos: positionMs,
      anchorAt: now,
      lastIngestAt: now,
    };
    this._autoChoice = null;
    const activate = body.activate !== false;
    const sameExternalTrack = this.mode === 'external' && this.currentTrackKey === key;
    if (activate) {
      this._setMode('external');
      if (!sameExternalTrack || lyric) this.currentTrackKey = null;
      this._syncNow({ publish: true });
    } else {
      if (this.mode === 'external') {
        if (!sameExternalTrack || lyric) this.currentTrackKey = null;
        this._syncNow({ publish: true });
      }
      else this._publish();
    }
    return this.getState();
  }

  // ───────────────────────────── plugin polling ─────────────────────────────

  async _pollPlugins() {
    if (!this.pluginManager || this._pollingPlugins || this.stopping) return;
    const sources = this.pluginManager.getSources();
    if (!sources.length) {
      if (this.pluginErrors.size || this.pluginSnapshots.size) {
        this.pluginErrors.clear();
        this.pluginSnapshots.clear();
      }
      return;
    }
    const validSourceKeys = new Set(sources.map((s) => s.key));
    for (const key of [...this.pluginSnapshots.keys()]) {
      if (!validSourceKeys.has(key)) {
        this.pluginSnapshots.delete(key);
        this.pluginErrors.delete(key);
      }
    }
    this._pollingPlugins = true;
    let changed = false;
    try {
      await Promise.all(sources.map(async (source) => {
        try {
          const raw = await withTimeout(Promise.resolve().then(() => source.poll()), 1600, '插件轮询超时');
          const snap = this._normalizePluginSnapshot(raw, source);
          if (snap) {
            this.pluginSnapshots.set(source.key, snap);
            this.pluginManager.reportPoll(source.key, { ok: true, snapshot: snap });
            changed = true;
          } else {
            if (this.pluginSnapshots.delete(source.key)) changed = true;
            this.pluginManager.reportPoll(source.key, { ok: true });
          }
          if (this.pluginErrors.delete(source.key)) changed = true;
        } catch (err) {
          if (this.pluginSnapshots.delete(source.key)) changed = true;
          this.pluginManager.reportPoll(source.key, { ok: false, error: String(err?.message || err) });
          this.pluginErrors.set(source.key, String(err?.message || err));
        }
      }));
    } finally {
      this._pollingPlugins = false;
    }
    if (this.stopping) return;
    if (this.mode === 'auto') {
      if (changed || sources.length) this._syncNow({ publish: true });
    } else if (changed) {
      this._publish();
    }
  }

  _normalizePluginSnapshot(raw, source) {
    if (!raw || typeof raw !== 'object' || !raw.track || typeof raw.track !== 'object') return null;
    const t = raw.track;
    const title = cleanText(t.title, 200);
    if (!title) return null;
    const status = ['playing', 'paused', 'stopped'].includes(raw.status) ? raw.status : 'playing';
    return {
      sourceKey: source.key,
      pluginName: source.pluginName,
      sourceName: source.name,
      priority: source.priority,
      status,
      positionMs: Math.max(0, finiteNumber(raw.positionMs, 0)),
      durationMs: Math.max(0, finiteNumber(raw.durationMs, finiteNumber(t.durationMs, 0))),
      updatedAt: Date.now(),
      providerHint: t.providerHint || raw.providerHint || null,
      track: {
        title,
        artist: cleanText(t.artist, 200) || '未知歌手',
        album: cleanText(t.album, 200),
        albumArt: typeof t.albumArt === 'string' ? t.albumArt : '',
        durationMs: Math.max(0, finiteNumber(t.durationMs, finiteNumber(raw.durationMs, 0))),
        providerHint: t.providerHint || raw.providerHint || null,
      },
    };
  }
}

module.exports = {
  Controller,
  ControllerError,
  normalizeSmtcSnapshot,
  emptyLyrics,
};

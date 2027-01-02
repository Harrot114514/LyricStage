/*!
 * LyricStage · 歌词舞台 —— 舞台运行时（overlay-runtime）
 * v1.0.0 · 无外部依赖 / 原生 JS / OBS Chromium 兼容
 *
 * 职责：
 *   1. 读取 window.__LYRICSTAGE_BOOT__，连接 WS（hello / state / skin），断线退避重连；
 *   2. 服务端时钟外推，逐帧计算当前句 / 下一句 / 上一句 / 翻译 / 罗马音 / 进度；
 *   3. 参数 → :root 的 CSS 变量（--<key>）与 data-param-<小写 key>，注入 customCss；
 *   4. 按 data-lyric 绑定写入文本 / 封面 / 行列表（.ls-line），按需做 .ls-enter 过渡；
 *   5. 将 #ls-stage（默认 1920×1080；皮肤可通过 stageWidth / stageHeight 设定舞台像素）
 *      等比缩放并居中，并向服务端上报当前视口像素（供极简页核对 OBS 浏览器源宽高）；
 *   6. 暴露 window.LyricStage（ready / getView / onState / onFrame / on / off）。
 *
 * 安全：只使用 textContent 写入服务端文本；customCss 属于本地受信设置。
 */
(function () {
  'use strict';

  var existing = window.LyricStage;
  if (existing && existing.__lsRuntime) return;

  var VERSION = '1.0.0';
  var DESIGN_W = 1920;
  var DESIGN_H = 1080;
  var stageW = DESIGN_W;
  var stageH = DESIGN_H;
  var root = document.documentElement;

  /* 设计基准缩放由运行时统一处理：皮肤默认按 1920×1080 px 设计；
   * 若皮肤参数提供 --stageWidth / --stageHeight（纯歌词即如此），则按该舞台像素缩放。 */
  var BASE_CSS = [
    'html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }',
    'html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }',
    '#ls-stage { position: fixed; left: 50%; top: 50%; width: ' + DESIGN_W + 'px; height: ' + DESIGN_H + 'px;',
    '  transform-origin: center center; transform: translate(-50%, -50%) scale(var(--ls-stage-scale, 1));',
    '  overflow: hidden; background: transparent; }',
    'html, body, #ls-stage { scrollbar-width: none; -ms-overflow-style: none; }',
    '* { scrollbar-width: none; }',
    '*::-webkit-scrollbar { width: 0 !important; height: 0 !important; display: none !important; }',
    '[data-lyric="lines"] { overflow-anchor: none; }'
  ].join('\n');

  var TEXT_KEYS = {
    title: 1, artist: 1, album: 1,
    current: 1, translation: 1, romaji: 1,
    next: 1, nextTranslation: 1, prev: 1, prevTranslation: 1,
    time: 1, duration: 1, progressPercent: 1,
    sourceName: 1, providerName: 1
  };
  var ENTER_KEYS = {
    current: 1, translation: 1, romaji: 1,
    next: 1, nextTranslation: 1, prev: 1, prevTranslation: 1
  };
  var MODE_NAMES = { auto: '自动捕获', stage: 'LyricStage 点歌台', external: '外部推流' };
  var EMPTY_NOW_PLAYING = { status: 'stopped', positionMs: 0, durationMs: 0, updatedAt: 0, track: null };
  var EMPTY_LYRICS = { status: 'idle', lines: [], synced: false, instrumental: false, offsetMs: 0, providerName: null, provider: null, error: null };

  /* ------------------------------------------------------------------ *
   * 基础工具
   * ------------------------------------------------------------------ */
  function isObj(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }
  function hasOwn(o, k) {
    return Object.prototype.hasOwnProperty.call(o, k);
  }
  function num(v, fallback) {
    var n = Number(v);
    return isFinite(n) ? n : fallback;
  }
  function finite(v) {
    return typeof v === 'number' && isFinite(v);
  }
  function str(v) {
    return v === null || v === undefined ? '' : String(v);
  }
  function clamp(n, min, max) {
    return n < min ? min : (n > max ? max : n);
  }
  function shallowCopy(o) {
    var out = {};
    for (var k in o) if (hasOwn(o, k)) out[k] = o[k];
    return out;
  }
  function nowPerf() {
    return (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') ? performance.now() : Date.now();
  }
  function fmtTime(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n < 0) n = 0;
    var total = Math.floor(n / 1000);
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    if (h > 0) return h + ':' + (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }
  function fnv1a(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }
  function safeCall(fn, args, label) {
    try {
      fn.apply(null, args);
    } catch (err) {
      warnInternal(label + ' 回调出错：', err);
    }
  }
  var internalWarnCount = 0;
  function warnInternal() {
    if (internalWarnCount >= 6) return;
    internalWarnCount++;
    try {
      var args = ['[LyricStage]'].concat(Array.prototype.slice.call(arguments));
      console.warn.apply(console, args);
    } catch (e) { /* ignore */ }
  }
  function dispatchWindow(name, detail) {
    try {
      window.dispatchEvent(new CustomEvent(name, { detail: detail }));
    } catch (e) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ *
   * boot 与全局状态
   * ------------------------------------------------------------------ */
  var boot = isObj(window.__LYRICSTAGE_BOOT__) ? window.__LYRICSTAGE_BOOT__ : null;
  var bootHasParams = !!(boot && isObj(boot.params));
  var bootHasCss = !!(boot && typeof boot.customCss === 'string');

  var rawState = null;
  var clockOffset = 0;
  var connected = false;
  var initialized = false;
  var unloading = false;
  var reloading = false;
  var skinId = '';
  var skinName = '';
  var params = {};
  var customCss = '';
  var paramSchema = null;
  var stageEl = null;
  var scaleObserver = null;
  var stageScale = 1;
  var stageViewportW = -1;
  var stageViewportH = -1;
  var ws = null;
  var wsAttempts = 0;
  var reconnectTimer = null;
  var stateFallbackTimer = null;
  var wsDeliveredState = false;
  var rafId = 0;
  var lastRafAt = 0;
  var lastUpdateAt = 0;
  var watchdogTimer = null;

  function extractBootSchema() {
    if (!boot) return null;
    if (Array.isArray(boot.paramsSchema)) return boot.paramsSchema;
    if (boot.manifest && Array.isArray(boot.manifest.params)) return boot.manifest.params;
    if (boot.skin && Array.isArray(boot.skin.params)) return boot.skin.params;
    return null;
  }

  if (boot) {
    skinId = str(boot.skinId);
    skinName = str(boot.skinName);
    if (bootHasParams) params = shallowCopy(boot.params);
    if (bootHasCss) customCss = boot.customCss;
    paramSchema = extractBootSchema();
    if (isObj(boot.state)) {
      rawState = boot.state;
      connected = true; /* boot 自带初始 state 时乐观视为在线，避免首屏闪烁；WS 断开后置 false。 */
    }
    if (finite(boot.serverTime)) clockOffset = boot.serverTime - Date.now();
  }

  var view = {
    connected: false,
    skinId: '',
    skinName: '',
    status: 'stopped',
    sourceMode: '',
    placeholder: 'no-track',
    lyricsStatus: 'idle',
    synced: false,
    instrumental: false,
    hasTrack: false,
    hasArt: false,
    nowPlaying: EMPTY_NOW_PLAYING,
    lyrics: EMPTY_LYRICS,
    positionMs: 0,
    durationMs: 0,
    progress: 0,
    effectiveMs: 0,
    activeIndex: -1,
    lineProgress: 0,
    current: '',
    translation: '',
    romaji: '',
    nextLine: '',
    nextTranslation: '',
    prevLine: '',
    prevTranslation: '',
    currentLine: null,
    nextLineData: null,
    prevLineData: null,
    title: '',
    artist: '',
    album: '',
    albumArt: '',
    time: '0:00',
    duration: '0:00',
    progressPercent: '0%',
    sourceName: '',
    providerName: '',
    lines: [],
    lineKey: undefined,
    trackKey: '',
    error: null,
    hasCurrent: false,
    hasTranslation: false,
    hasNext: false,
    hasPrev: false,
    hasLyrics: false,
    hasSource: false,
    hasProvider: false,
    playing: false
  };

  var lyricsCache = { lyrics: null, rawLines: null, length: -1, status: null, lines: [], times: [], hash: '' };

  /* ------------------------------------------------------------------ *
   * 基础样式、舞台缩放
   * ------------------------------------------------------------------ */
  function injectBaseStyle() {
    if (document.getElementById('ls-runtime-base')) return;
    var style = document.createElement('style');
    style.id = 'ls-runtime-base';
    style.textContent = BASE_CSS;
    var head = document.head || root;
    if (head.firstChild) head.insertBefore(style, head.firstChild);
    else head.appendChild(style);
  }

  function ensureStage() {
    var stage = document.getElementById('ls-stage');
    if (stage) return stage;
    /* 独立加载运行时 / 未包裹舞台时的兜底：创建 #ls-stage 并搬运可见内容。 */
    stage = document.createElement('div');
    stage.id = 'ls-stage';
    var body = document.body || root;
    var moving = [];
    for (var i = 0; i < body.childNodes.length; i++) {
      var n = body.childNodes[i];
      if (n.nodeType === 1) {
        var tag = n.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK' || tag === 'NOSCRIPT') continue;
      }
      moving.push(n);
    }
    for (var j = 0; j < moving.length; j++) stage.appendChild(moving[j]);
    body.appendChild(stage);
    return stage;
  }

  function applyStageScale() {
    if (!stageEl) return;
    var cssW = NaN;
    var cssH = NaN;
    try {
      var cs = window.getComputedStyle(root);
      cssW = parseFloat(cs.getPropertyValue('--stageWidth'));
      cssH = parseFloat(cs.getPropertyValue('--stageHeight'));
    } catch (e) { /* ignore */ }
    if (!isFinite(cssW) || cssW < 320) cssW = DESIGN_W;
    if (!isFinite(cssH) || cssH < 180) cssH = DESIGN_H;
    stageW = Math.round(cssW);
    stageH = Math.round(cssH);
    stageEl.style.width = stageW + 'px';
    stageEl.style.height = stageH + 'px';
    var w = window.innerWidth || root.clientWidth || stageW;
    var h = window.innerHeight || root.clientHeight || stageH;
    /* 记录本次缩放所依据的视口尺寸；渲染循环里发现视口变化会再校正，避免预览 iframe
     * 初始化后尺寸才稳定时错过 resize/ResizeObserver 而一直停留在错误的缩放比例。 */
    stageViewportW = window.innerWidth || 0;
    stageViewportH = window.innerHeight || 0;
    var s = Math.min(w / stageW, h / stageH);
    if (!isFinite(s) || s <= 0) s = 1;
    s = Math.round(s * 100000) / 100000;
    stageScale = s;
    stageEl.style.setProperty('--ls-stage-scale', String(s));
    root.style.setProperty('--ls-stage-scale', String(s));
  }

  /* ------------------------------------------------------------------ *
   * 参数 → CSS 变量 / data-param-*
   * ------------------------------------------------------------------ */
  var appliedCss = {};
  var appliedAttrs = {};

  function buildParamDefs() {
    var defs = {};
    if (Array.isArray(paramSchema)) {
      for (var i = 0; i < paramSchema.length; i++) {
        var d = paramSchema[i];
        if (isObj(d) && typeof d.key === 'string' && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(d.key)) defs[d.key] = d;
      }
    }
    return defs;
  }

  function normalizeParamValue(raw, def) {
    var type = def && typeof def.type === 'string' ? def.type : '';
    if (!type) {
      if (typeof raw === 'boolean') type = 'toggle';
      else if (typeof raw === 'number') type = 'range';
      else type = 'text';
    }
    if (type === 'toggle') {
      var on;
      if (raw === undefined || raw === null) on = def && def.default !== undefined ? !!def.default : false;
      else on = raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
      return { css: on ? '1' : '0', data: on ? '1' : '0' };
    }
    if (type === 'range') {
      var n;
      var cssUnit = def && def.cssUnit ? String(def.cssUnit) : '';
      if (typeof raw === 'string') {
        var m = raw.trim().match(/^(-?(?:\d+\.?\d*|\.\d+))\s*([a-zA-Z%]*)$/);
        if (m) {
          n = Number(m[1]);
          if (!cssUnit && m[2]) cssUnit = m[2];
        }
      } else {
        n = Number(raw);
      }
      if (!isFinite(n)) {
        n = def ? Number(def.default) : 0;
        if (!isFinite(n)) n = 0;
      }
      return { css: cssUnit ? String(n) + cssUnit : String(n), data: String(n) };
    }
    var value;
    if (raw === undefined || raw === null) value = def && def.default !== undefined ? def.default : '';
    else value = raw;
    if (typeof value === 'boolean') return { css: value ? '1' : '0', data: value ? '1' : '0' };
    if (typeof value === 'number') return { css: String(value), data: String(value) };
    if (typeof value === 'object') {
      try { value = JSON.stringify(value); } catch (e) { value = ''; }
    }
    value = String(value);
    return { css: value, data: value };
  }

  function applyParams() {
    var defs = buildParamDefs();
    var nextProps = {};
    var nextAttrs = {};
    var keys = {};
    var k;
    for (k in defs) if (hasOwn(defs, k)) keys[k] = true;
    for (k in params) if (hasOwn(params, k)) keys[k] = true;
    for (k in keys) {
      if (!hasOwn(keys, k) || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(k)) continue;
      var def = defs[k];
      var raw = hasOwn(params, k) ? params[k] : (def ? def.default : undefined);
      var nv = normalizeParamValue(raw, def);
      if (nv.css === null || nv.css === undefined) continue;
      var lower = k.toLowerCase();
      nextProps['--' + k] = nv.css;
      nextProps['--' + lower] = nv.css; /* 小写别名，方便 CSS 全小写书写 */
      var dataValue = nv.data === null || nv.data === undefined ? '' : String(nv.data);
      nextAttrs['data-param-' + lower] = dataValue; /* 契约口径：data-param-<key 全小写> */
      var kebab = k.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
      if (kebab !== lower) nextAttrs['data-param-' + kebab] = dataValue; /* 兼容别名：data-param-show-art */
    }
    var p;
    for (p in appliedCss) if (hasOwn(appliedCss, p) && !hasOwn(nextProps, p)) root.style.removeProperty(p);
    for (p in appliedAttrs) if (hasOwn(appliedAttrs, p) && !hasOwn(nextAttrs, p)) root.removeAttribute(p);
    for (p in nextProps) if (hasOwn(nextProps, p) && appliedCss[p] !== nextProps[p]) root.style.setProperty(p, nextProps[p]);
    for (p in nextAttrs) if (hasOwn(nextAttrs, p) && appliedAttrs[p] !== nextAttrs[p]) root.setAttribute(p, nextAttrs[p]);
    appliedCss = nextProps;
    appliedAttrs = nextAttrs;
    /* 舞台像素可能随参数变化（stageWidth / stageHeight），立即重算舞台尺寸与缩放。 */
    applyStageScale();
  }

  function applyCustomCss() {
    var el = document.getElementById('ls-custom-css');
    if (!el) {
      el = document.createElement('style');
      el.id = 'ls-custom-css';
      var head = document.head || root;
      head.appendChild(el);
    }
    if (el.textContent !== customCss) el.textContent = customCss;
  }

  /* ------------------------------------------------------------------ *
   * 歌词数据 / 模型计算
   * ------------------------------------------------------------------ */
  function getLyricsData(lyrics) {
    var rawLines = Array.isArray(lyrics.lines) ? lyrics.lines : [];
    if (lyricsCache.lyrics === lyrics &&
        lyricsCache.rawLines === rawLines &&
        lyricsCache.length === rawLines.length &&
        lyricsCache.status === lyrics.status) {
      return lyricsCache;
    }
    var lines = [];
    var times = [];
    var parts = [];
    for (var i = 0; i < rawLines.length; i++) {
      var l = isObj(rawLines[i]) ? rawLines[i] : {};
      var t = num(l.timeMs, 0);
      if (t < 0) t = 0;
      var text = l.text === null || l.text === undefined ? '' : String(l.text);
      var tr = l.translation === null || l.translation === undefined ? '' : String(l.translation);
      var ro = l.romaji === null || l.romaji === undefined ? '' : String(l.romaji);
      lines.push({ timeMs: t, text: text, translation: tr, romaji: ro });
      times.push(t);
      parts.push(t + '\u0001' + text + '\u0001' + tr + '\u0001' + ro);
    }
    lyricsCache = {
      lyrics: lyrics,
      rawLines: rawLines,
      length: rawLines.length,
      status: lyrics.status,
      lines: lines,
      times: times,
      hash: fnv1a(parts.join('\u0002'))
    };
    return lyricsCache;
  }

  function findActiveIndex(times, effective) {
    var lo = 0;
    var hi = times.length - 1;
    var ans = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (times[mid] <= effective) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function joinLines(lines, field) {
    var out = [];
    for (var i = 0; i < lines.length; i++) out.push(str(lines[i][field]));
    /* current（text）保持逐行换行；翻译 / 罗马音用间隔点连接，避免在单行字幕里连成一句。 */
    var sep = field === 'text' ? '\n' : ' · ';
    var joined = out.join(sep);
    if (joined.replace(/[\s\u00a0]/g, '') === '') return '';
    return joined;
  }

  function computeModel() {
    var state = rawState;
    var np = state && isObj(state.nowPlaying) ? state.nowPlaying : EMPTY_NOW_PLAYING;
    var lyrics = state && isObj(state.lyrics) ? state.lyrics : EMPTY_LYRICS;
    var status = typeof np.status === 'string' && np.status ? np.status : 'stopped';
    var track = isObj(np.track) ? np.track : null;
    var sourceMode = state && typeof state.sourceMode === 'string' ? state.sourceMode : '';
    var lyricsStatus = typeof lyrics.status === 'string' && lyrics.status ? lyrics.status : 'idle';
    var ly = getLyricsData(lyrics);
    var allLines = ly.lines;
    var times = ly.times;
    var offsetMs = num(lyrics.offsetMs, 0);
    var hasTrack = !!track;
    var instrumental = !!lyrics.instrumental;

    var duration = 0;
    var d0 = num(np.durationMs, 0);
    if (d0 > 0) duration = d0;
    if (!duration && track) {
      var d1 = num(track.durationMs, 0);
      if (d1 > 0) duration = d1;
    }
    if (!duration) {
      var d2 = num(lyrics.durationMs, 0);
      if (d2 > 0) duration = d2;
    }

    var serverNow = Date.now() + clockOffset;
    var position = num(np.positionMs, 0);
    if (position < 0) position = 0;
    if (status === 'playing') {
      var updatedAt = num(np.updatedAt, 0);
      if (updatedAt > 0) position += Math.max(0, serverNow - updatedAt);
    }
    if (duration > 0 && position > duration) position = duration;
    if (position < 0) position = 0;
    var progress = duration > 0 ? clamp(position / duration, 0, 1) : 0;
    var effective = position - offsetMs;

    var synced = lyricsStatus === 'ready' && lyrics.synced === true && allLines.length > 0;
    var activeIndex = -1;
    var lineProgress = progress;
    var placeholder = '';
    var current = '';
    var translation = '';
    var romaji = '';
    var nextLine = '';
    var nextTranslation = '';
    var prevLine = '';
    var prevTranslation = '';
    var currentLine = null;
    var nextLineData = null;
    var prevLineData = null;
    var showLines = false;

    if (!hasTrack) {
      placeholder = 'no-track';
      current = '等待音乐';
    } else if (lyricsStatus === 'loading') {
      placeholder = 'loading';
      current = '正在寻找歌词…';
    } else if (lyricsStatus === 'missing' || lyricsStatus === 'error') {
      placeholder = lyricsStatus;
      current = '暂未找到歌词';
    } else if (instrumental) {
      placeholder = 'instrumental';
      current = '纯音乐 · 请欣赏';
    } else if (lyricsStatus === 'ready' && !synced && allLines.length > 0) {
      placeholder = 'unsynced';
      current = joinLines(allLines, 'text');
      translation = joinLines(allLines, 'translation');
      romaji = joinLines(allLines, 'romaji');
      showLines = true;
    } else if (lyricsStatus === 'ready' && allLines.length > 0) {
      /* 此时 lyrics.synced === true */
      activeIndex = findActiveIndex(times, effective);
      showLines = true;
      if (activeIndex < 0) {
        placeholder = 'prelude';
        current = '♪';
        nextLineData = allLines[0];
        nextLine = nextLineData.text;
        nextTranslation = nextLineData.translation;
        var firstAt = allLines[0].timeMs;
        lineProgress = firstAt > 0 ? clamp(effective / firstAt, 0, 1) : 0;
      } else {
        currentLine = allLines[activeIndex];
        current = currentLine.text;
        translation = currentLine.translation;
        romaji = currentLine.romaji;
        if (activeIndex + 1 < allLines.length) {
          nextLineData = allLines[activeIndex + 1];
          nextLine = nextLineData.text;
          nextTranslation = nextLineData.translation;
        }
        if (activeIndex > 0) {
          prevLineData = allLines[activeIndex - 1];
          prevLine = prevLineData.text;
          prevTranslation = prevLineData.translation;
        }
        var start = currentLine.timeMs;
        var end;
        if (nextLineData) end = nextLineData.timeMs;
        else end = duration > start ? duration : start + 8000;
        if (!(end > start)) end = start + 8000;
        lineProgress = clamp((effective - start) / (end - start), 0, 1);
      }
    } else {
      /* lyrics.status=idle，或 ready 但没有可显示的行（例如纯器乐未被标记） */
      placeholder = lyricsStatus === 'ready' ? 'prelude' : 'idle';
      current = '♪';
    }

    var title;
    var artist;
    var album;
    if (!track) {
      title = 'LyricStage';
      artist = '等待音乐';
      album = '';
    } else {
      title = str(track.title) || str(lyrics.title) || '未知曲目';
      artist = str(track.artist) || str(lyrics.artist);
      album = str(track.album) || str(lyrics.album);
    }
    var albumArt = (track && str(track.albumArt)) || str(lyrics.albumArt) || '';
    var sourceName = '';
    if (track) sourceName = str(track.appName) || str(track.appId) || MODE_NAMES[sourceMode] || '';
    var providerName = str(lyrics.providerName);
    var trackKey = track ? (str(track.key) || (str(track.title) + '|' + str(track.artist))) : '';
    var lyricsHash = ly.hash;
    var lineKey;
    if (placeholder) lineKey = 'ph:' + placeholder + '|' + trackKey + '|' + lyricsHash;
    else lineKey = (synced ? 'ln' : 'tx') + '|' + trackKey + '|' + lyricsHash + '|' + (activeIndex >= 0 ? activeIndex : '-');

    var displayLines = showLines ? allLines : [];
    var progressPercent = Math.round(progress * 100) + '%';

    return {
      connected: connected,
      skinId: skinId,
      skinName: skinName,
      status: status,
      playing: status === 'playing',
      sourceMode: sourceMode,
      placeholder: placeholder,
      lyricsStatus: lyricsStatus,
      synced: synced,
      instrumental: instrumental,
      hasTrack: hasTrack,
      nowPlaying: np,
      lyrics: lyrics,
      positionMs: position,
      durationMs: duration,
      progress: progress,
      effectiveMs: effective,
      activeIndex: activeIndex,
      lineProgress: lineProgress,
      current: current,
      translation: translation,
      romaji: romaji,
      nextLine: nextLine,
      nextTranslation: nextTranslation,
      prevLine: prevLine,
      prevTranslation: prevTranslation,
      currentLine: currentLine,
      nextLineData: nextLineData,
      prevLineData: prevLineData,
      title: title,
      artist: artist,
      album: album,
      albumArt: albumArt,
      artUrl: albumArt,
      time: fmtTime(position),
      duration: fmtTime(duration),
      progressPercent: progressPercent,
      sourceName: sourceName,
      providerName: providerName,
      lines: displayLines,
      lineKey: lineKey,
      trackKey: trackKey,
      lyricsHash: lyricsHash,
      error: lyrics.error === null || lyrics.error === undefined ? null : String(lyrics.error),
      hasCurrent: current !== '',
      hasTranslation: translation !== '',
      hasNext: nextLine !== '',
      hasPrev: prevLine !== '',
      hasLyrics: lyricsStatus === 'ready' && allLines.length > 0 && !instrumental,
      hasSource: sourceName !== '',
      hasProvider: providerName !== ''
    };
  }

  /* ------------------------------------------------------------------ *
   * DOM 绑定：文本 / 封面 / 行列表
   * ------------------------------------------------------------------ */
  var textBindings = [];
  var imageBindings = [];
  var lineLists = [];
  var rootAttrCache = {};
  var dynVarCache = {};
  var artUrl = '';
  var artState = 'empty'; /* empty | loading | ok | error */
  var artSeq = 0;

  function setRootAttr(name, value) {
    if (value === null || value === undefined) value = '';
    value = String(value);
    if (rootAttrCache[name] === value) return;
    rootAttrCache[name] = value;
    root.setAttribute(name, value);
  }
  function setRootAttrs(map) {
    for (var name in map) if (hasOwn(map, name)) setRootAttr(name, map[name]);
  }
  function setDynVar(name, value) {
    if (dynVarCache[name] === value) return;
    dynVarCache[name] = value;
    root.style.setProperty(name, value);
  }
  function setDynVars(model) {
    setDynVar('--ls-progress', String(Math.round(model.progress * 10000) / 10000));
    setDynVar('--ls-line-progress', String(Math.round(model.lineProgress * 10000) / 10000));
    setDynVar('--ls-position-ms', String(Math.round(model.positionMs)));
    setDynVar('--ls-duration-ms', String(Math.round(model.durationMs)));
  }
  function cssUrl(u) {
    return 'url("' + u.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, '') + '")';
  }
  function setArtVars() {
    var show = !!artUrl && artState !== 'error' && artState !== 'empty';
    var cssVal = 'none';
    var rawVal = '';
    if (show) {
      var abs = artUrl;
      try { abs = new URL(artUrl, location.href).href; } catch (e) { /* keep raw */ }
      cssVal = cssUrl(abs);
      rawVal = abs;
    }
    setDynVar('--ls-art-url', cssVal);
    setDynVar('--ls-art', rawVal);
  }
  function syncArtDom() {
    var has = artState === 'loading' || artState === 'ok';
    setRootAttr('data-has-art', has ? 'true' : 'false');
    view.hasArt = has;
    for (var i = 0; i < imageBindings.length; i++) {
      var el = imageBindings[i].el;
      if (!el.isConnected) continue;
      if (!artUrl || artState === 'empty' || artState === 'error') {
        el.setAttribute('data-empty', 'true');
        el.removeAttribute('src'); /* 加载失败也不留下破图请求 */
      } else {
        el.removeAttribute('data-empty');
      }
    }
    setArtVars();
  }
  function applyArtUrl(url) {
    url = url || '';
    if (url === artUrl) return;
    artUrl = url;
    artSeq++;
    if (!url) {
      artState = 'empty';
      for (var i = 0; i < imageBindings.length; i++) {
        var el = imageBindings[i].el;
        if (!el.isConnected) continue;
        el.removeAttribute('src');
        el.setAttribute('data-empty', 'true');
        el.__lsArtSeq = artSeq;
      }
    } else {
      artState = 'loading';
      for (var j = 0; j < imageBindings.length; j++) {
        var img = imageBindings[j].el;
        if (!img.isConnected) continue;
        img.removeAttribute('data-empty');
        img.__lsArtSeq = artSeq;
        img.setAttribute('src', url);
      }
    }
    syncArtDom();
  }
  function afterArtChange() {
    commit(computeModel(), 'art', true);
    dispatchUpdate('art');
  }
  function bindImage(el) {
    imageBindings.push({ el: el, name: 'albumArt' });
    el.addEventListener('load', function () {
      if (el.__lsArtSeq !== artSeq || !artUrl) return;
      if (artState === 'ok') return;
      artState = 'ok';
      syncArtDom();
      afterArtChange();
    });
    el.addEventListener('error', function () {
      if (el.__lsArtSeq !== artSeq || !artUrl) return;
      if (artState !== 'loading') return;
      artState = 'error';
      syncArtDom();
      afterArtChange();
    });
    if (artUrl && (artState === 'loading' || artState === 'ok')) {
      el.removeAttribute('data-empty');
      el.__lsArtSeq = artSeq;
      el.setAttribute('src', artUrl);
    } else {
      el.removeAttribute('src');
      el.setAttribute('data-empty', 'true');
    }
  }

  function doScroll(container, top, instant) {
    if (instant) {
      var prev = container.style.scrollBehavior;
      container.style.scrollBehavior = 'auto';
      container.scrollTop = top;
      container.style.scrollBehavior = prev;
    } else if (typeof container.scrollTo === 'function') {
      try {
        container.scrollTo({ top: top, behavior: 'smooth' });
      } catch (e) {
        container.scrollTop = top;
      }
    } else {
      container.scrollTop = top;
    }
  }
  function isFollowEnabled(container) {
    var follow = container.getAttribute('data-follow');
    return follow !== null && follow !== 'false' && follow !== 'off';
  }
  function followScroll(container, instant) {
    if (!container || !container.isConnected || !isFollowEnabled(container)) return;
    var mode = container.__lsMode || 'timed';
    var max = container.scrollHeight - container.clientHeight;
    var current = container.scrollTop;
    if (max <= 0) {
      if (current !== 0) container.scrollTop = 0;
      return;
    }
    var active = mode === 'timed' ? container.querySelector('.ls-line[data-state="active"]') : null;
    if (!active) {
      if (current !== 0) doScroll(container, 0, instant);
      return;
    }
    /* #ls-stage 整体缩放，getBoundingClientRect 是屏幕坐标；换算回设计稿 CSS px。 */
    var s = stageScale || 1;
    var cRect = container.getBoundingClientRect();
    var aRect = active.getBoundingClientRect();
    var contentTop = (aRect.top - cRect.top) / s - (container.clientTop || 0) + current;
    var target = contentTop + (aRect.height / s) / 2 - container.clientHeight / 2;
    target = Math.max(0, Math.min(max, target));
    if (Math.abs(target - current) < 1.5) return;
    doScroll(container, target, instant);
  }
  function refollowAll(instant) {
    for (var i = 0; i < lineLists.length; i++) {
      if (lineLists[i].el.isConnected) followScroll(lineLists[i].el, instant !== false);
    }
  }
  var followRaf = 0;
  var followQueue = [];
  function scheduleFollowInstant(el) {
    if (!el || followQueue.indexOf(el) !== -1) return;
    followQueue.push(el);
    if (followRaf) return;
    followRaf = requestAnimationFrame(function () {
      followRaf = 0;
      var q = followQueue;
      followQueue = [];
      for (var i = 0; i < q.length; i++) followScroll(q[i], true);
    });
  }
  var resizeObserver = null;
  function observeLineList(el) {
    if (typeof ResizeObserver === 'undefined') return;
    if (!resizeObserver) {
      resizeObserver = new ResizeObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) scheduleFollowInstant(entries[i].target);
      });
    }
    try { resizeObserver.observe(el); } catch (e) { /* ignore */ }
  }

  function buildLines(rec, model, mode) {
    var el = rec.el;
    var lines = mode === 'none' ? [] : model.lines;
    var activeIndex = mode === 'timed' ? model.activeIndex : -1;
    var frag = document.createDocumentFragment();
    var els = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var row = document.createElement('div');
      row.className = 'ls-line';
      row.setAttribute('data-index', String(i));
      var state;
      if (mode === 'all') state = 'active';
      else if (mode === 'timed') state = i < activeIndex ? 'past' : (i === activeIndex ? 'active' : 'future');
      else state = 'future';
      row.setAttribute('data-state', state);
      var textEl = document.createElement('div');
      textEl.className = 'ls-line__text';
      textEl.textContent = line.text;
      if (!line.text) textEl.setAttribute('data-empty', 'true');
      var trEl = document.createElement('div');
      trEl.className = 'ls-line__translation';
      trEl.textContent = line.translation;
      if (!line.translation) trEl.setAttribute('data-empty', 'true');
      var roEl = document.createElement('div');
      roEl.className = 'ls-line__romaji';
      roEl.textContent = line.romaji;
      if (!line.romaji) roEl.setAttribute('data-empty', 'true');
      row.appendChild(textEl);
      row.appendChild(trEl);
      row.appendChild(roEl);
      frag.appendChild(row);
      els.push(row);
    }
    el.textContent = '';
    el.appendChild(frag);
    rec.lines = els;
    rec.activeIndex = activeIndex;
    rec.el.__lsMode = mode;
    if (el.scrollTop !== 0) el.scrollTop = 0;
  }
  function applyLineStates(rec, activeIndex) {
    for (var i = 0; i < rec.lines.length; i++) {
      var state = i < activeIndex ? 'past' : (i === activeIndex ? 'active' : 'future');
      if (rec.lines[i].getAttribute('data-state') !== state) rec.lines[i].setAttribute('data-state', state);
    }
    rec.activeIndex = activeIndex;
  }
  function updateLineLists(model) {
    var mode = model.placeholder === 'unsynced' ? 'all'
      : ((model.placeholder === '' || model.placeholder === 'prelude') ? 'timed' : 'none');
    var sig = mode + '|' + (model.synced ? '1' : '0') + '|' + model.lyricsHash + '|' + model.lines.length + '|' + model.placeholder;
    for (var i = 0; i < lineLists.length; i++) {
      var rec = lineLists[i];
      if (!rec.el.isConnected) continue;
      if (rec.sig !== sig) {
        buildLines(rec, model, mode);
        rec.sig = sig;
        followScroll(rec.el, true);
      } else if (mode === 'timed' && rec.activeIndex !== model.activeIndex) {
        applyLineStates(rec, model.activeIndex);
        followScroll(rec.el, false);
      }
    }
  }

  function present(model) {
    /* 封面：URL 变化时同步所有 img[data-lyric="albumArt"] */
    if (model.artUrl !== artUrl) applyArtUrl(model.artUrl);

    setDynVars(model);
    setRootAttrs({
      'data-status': model.status,
      'data-playing': model.playing ? 'true' : 'false',
      'data-live': connected ? 'true' : 'false',
      'data-connected': connected ? 'true' : 'false',
      'data-has-track': model.hasTrack ? 'true' : 'false',
      'data-lyrics-status': model.lyricsStatus,
      'data-has-lyrics': model.hasLyrics ? 'true' : 'false',
      'data-has-current': model.hasCurrent ? 'true' : 'false',
      'data-has-translation': model.hasTranslation ? 'true' : 'false',
      'data-has-next': model.hasNext ? 'true' : 'false',
      'data-has-prev': model.hasPrev ? 'true' : 'false',
      'data-synced': model.synced ? 'true' : 'false',
      'data-instrumental': model.instrumental ? 'true' : 'false',
      'data-source-mode': model.sourceMode,
      'data-has-art': (artState === 'ok' || artState === 'loading') ? 'true' : 'false',
      'data-has-source': model.hasSource ? 'true' : 'false',
      'data-has-provider': model.hasProvider ? 'true' : 'false',
      'data-has-artist': model.artist ? 'true' : 'false',
      'data-has-album': model.album ? 'true' : 'false',
      'data-placeholder': model.placeholder,
      'data-line-key': model.lineKey,
      'data-skin-id': model.skinId,
      'data-skin-name': model.skinName
    });

    for (var i = 0; i < textBindings.length; i++) {
      var b = textBindings[i];
      if (!b.el.isConnected) continue;
      /* data-lyric 的 next / prev 对应 view.nextLine / view.prevLine（短名绑定，长名视图）。 */
      var field = b.name === 'next' ? 'nextLine' : (b.name === 'prev' ? 'prevLine' : b.name);
      var v = model[field];
      if (v === undefined || v === null) v = '';
      if (typeof v !== 'string') v = String(v);
      if (b.value !== v) {
        b.el.textContent = v;
        b.value = v;
      }
      var empty = v === '';
      if (b.empty !== empty) {
        b.empty = empty;
        if (empty) b.el.setAttribute('data-empty', 'true');
        else b.el.removeAttribute('data-empty');
      }
      var multi = v.indexOf('\n') !== -1;
      if (b.multi !== multi) {
        b.multi = multi;
        if (multi) b.el.setAttribute('data-multiline', 'true');
        else b.el.removeAttribute('data-multiline');
      }
    }

    updateLineLists(model);
  }

  function triggerEnter() {
    var els = [];
    for (var i = 0; i < textBindings.length; i++) {
      var b = textBindings[i];
      if (ENTER_KEYS[b.name] && b.el.isConnected) els.push(b.el);
    }
    if (!els.length) return;
    for (var j = 0; j < els.length; j++) els[j].classList.remove('ls-enter');
    /* 读取一次布局，确保移除/添加类之间动画能重新开始。每句只做一次。 */
    void root.offsetWidth;
    for (var k = 0; k < els.length; k++) els[k].classList.add('ls-enter');
  }

  /* 扫描 / 监听动态添加的绑定元素（skin.js 可后置插入节点）。 */
  function scanBindings() {
    textBindings = textBindings.filter(function (b) { return b.el.__lsBound === b.name; });
    imageBindings = imageBindings.filter(function (b) { return b.el.__lsBound === b.name; });
    lineLists = lineLists.filter(function (b) { return b.el.__lsBound === 'lines'; });
    var nodes = document.querySelectorAll('[data-lyric]');
    var added = 0;
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var name = el.getAttribute('data-lyric');
      if (!name || el.__lsBound === name) continue;
      if (name !== 'lines' && name !== 'albumArt' && !TEXT_KEYS[name]) continue;
      el.__lsBound = name;
      added++;
      if (name === 'lines') {
        var rec = { el: el, sig: null, lines: [], activeIndex: -2 };
        lineLists.push(rec);
        observeLineList(el);
      } else if (name === 'albumArt') {
        bindImage(el);
      } else {
        textBindings.push({ el: el, name: name, value: undefined, empty: undefined, multi: undefined });
      }
    }
    if (added && initialized) {
      /* 给新绑定元素补当前值；不触发 .ls-enter / line 事件（lineKey 未变）。 */
      commit(computeModel(), 'bindings', false);
    }
    return added;
  }

  function bindObserver() {
    if (typeof MutationObserver === 'undefined') return;
    var scanTimer = 0;
    var mo = new MutationObserver(function (mutations) {
      var relevant = false;
      for (var i = 0; i < mutations.length && !relevant; i++) {
        var m = mutations[i];
        if (m.type === 'attributes') {
          if (m.target && m.target.nodeType === 1) relevant = true;
          continue;
        }
        var groups = [m.addedNodes, m.removedNodes];
        for (var g = 0; g < groups.length && !relevant; g++) {
          var list = groups[g];
          for (var k = 0; k < list.length; k++) {
            var n = list[k];
            if (n.nodeType !== 1) continue;
            if ((n.matches && n.matches('[data-lyric]')) || (n.querySelector && n.querySelector('[data-lyric]'))) {
              relevant = true;
              break;
            }
          }
        }
      }
      if (!relevant) return;
      if (scanTimer) clearTimeout(scanTimer);
      scanTimer = setTimeout(function () {
        scanTimer = 0;
        try { scanBindings(); } catch (err) { warnInternal('重新绑定失败：', err); }
      }, 0);
    });
    mo.observe(document.body || root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-lyric']
    });
  }

  /* ------------------------------------------------------------------ *
   * 事件总线 / 回调 / 对外 API
   * ------------------------------------------------------------------ */
  var stateListeners = [];
  var frameListeners = [];
  var bus = { state: [], skin: [], line: [], connect: [], disconnect: [], ready: [] };
  var readySettled = false;
  var readyResolve = null;
  var readyPromise = new Promise(function (resolve) { readyResolve = resolve; });

  function removeFrom(list, fn) {
    var idx = list.indexOf(fn);
    if (idx !== -1) list.splice(idx, 1);
  }
  function emit(event, a, b) {
    var list = bus[event];
    if (!list || !list.length) return;
    var copy = list.slice();
    for (var i = 0; i < copy.length; i++) safeCall(copy[i], [a, b], 'on(\'' + event + '\')');
  }
  function notifyStateListeners() {
    var copy = stateListeners.slice();
    for (var i = 0; i < copy.length; i++) safeCall(copy[i], [view, rawState], 'onState');
  }
  function callFrameListeners() {
    var copy = frameListeners.slice();
    for (var i = 0; i < copy.length; i++) safeCall(copy[i], [view, rawState], 'onFrame');
  }

  var api = {
    __lsRuntime: true,
    version: VERSION,
    ready: readyPromise,
    getView: function () { return view; },
    getState: function () { return rawState; },
    getParams: function () { return params; },
    onState: function (fn) {
      if (typeof fn !== 'function') return function () {};
      stateListeners.push(fn);
      safeCall(fn, [view, rawState], 'onState');
      return function () { removeFrom(stateListeners, fn); };
    },
    onFrame: function (fn) {
      if (typeof fn !== 'function') return function () {};
      frameListeners.push(fn);
      return function () { removeFrom(frameListeners, fn); };
    },
    on: function (event, fn) {
      if (typeof fn !== 'function' || !event) return function () {};
      if (event === 'frame') return api.onFrame(fn);
      if (!bus[event]) bus[event] = [];
      bus[event].push(fn);
      return function () { removeFrom(bus[event], fn); };
    },
    off: function (event, fn) {
      if (event === 'frame') { removeFrom(frameListeners, fn); return; }
      if (bus[event]) removeFrom(bus[event], fn);
    },
    refresh: function () {
      commit(computeModel(), 'manual', false);
      /* 手动刷新时顺带把 data-follow 列表重新对齐（用于字体/布局变化后的纠正）。 */
      try { refollowAll(true); } catch (e) { /* ignore */ }
    }
  };
  window.LyricStage = api;

  function dispatchUpdate(reason) {
    lastUpdateAt = Date.now();
    dispatchWindow('lyricstage:update', { view: view, state: rawState, reason: reason });
  }
  function dispatchLineEvent() {
    emit('line', view, rawState);
    dispatchWindow('lyricstage:line', {
      lineKey: view.lineKey,
      activeIndex: view.activeIndex,
      trackKey: view.trackKey,
      placeholder: view.placeholder
    });
  }
  function resolveReady() {
    if (readySettled) return;
    readySettled = true;
    try { readyResolve(api); } catch (e) { /* ignore */ }
    emit('ready', view, rawState);
    dispatchWindow('lyricstage:ready', { view: view, state: rawState });
  }

  /* ------------------------------------------------------------------ *
   * 提交 / 刷新
   * ------------------------------------------------------------------ */
  function commit(model, reason, notifyState) {
    var prevKey = view.lineKey;
    for (var k in model) if (hasOwn(model, k)) view[k] = model[k];
    present(model);
    var lineChanged = view.lineKey !== prevKey;
    if (lineChanged) {
      triggerEnter();
      dispatchLineEvent();
    }
    if (notifyState) notifyStateListeners();
    return lineChanged;
  }
  function refresh(reason, notifyState) {
    return commit(computeModel(), reason, notifyState);
  }

  /* ------------------------------------------------------------------ *
   * 状态 / 皮肤消息
   * ------------------------------------------------------------------ */
  function applySkinMessage(msg) {
    var incomingId = msg.skinId === null || msg.skinId === undefined ? '' : String(msg.skinId);
    /* 新增/删除自定义字体时服务端会带 reload:true，让已打开的 OBS 叠加页重新加载 @font-face。 */
    if ((incomingId && skinId && incomingId !== skinId) || msg.reload === true) {
      if (reloading) return;
      reloading = true;
      unloading = true;
      try { if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; } } catch (e) {}
      try { if (stateFallbackTimer) { clearTimeout(stateFallbackTimer); stateFallbackTimer = null; } } catch (e) {}
      try { if (ws) ws.close(); } catch (e) {}
      try { location.reload(); } catch (e) {}
      return;
    }
    if (incomingId && !skinId) skinId = incomingId;
    var settings = isObj(msg.settings) ? msg.settings : { params: msg.params, customCss: msg.customCss };
    if (isObj(settings.params)) {
      /* 服务端发送完整合并参数；这里做浅合并，兼容只发变更键的实现。 */
      var next = shallowCopy(params);
      for (var k in settings.params) if (hasOwn(settings.params, k)) next[k] = settings.params[k];
      params = next;
    }
    if (typeof settings.customCss === 'string') customCss = settings.customCss;
    if (finite(msg.serverTime)) clockOffset = msg.serverTime - Date.now();
    applyParams();
    applyCustomCss();
    refresh('skin', true); /* 皮肤参数变化也会通知 onState（与 SKIN_PACK_GUIDE 对齐） */
    emit('skin', view, rawState);
    dispatchWindow('lyricstage:skin', { skinId: skinId, params: params, customCss: customCss });
    dispatchUpdate('skin');
  }

  function applyBootstrap(data, httpServerTime) {
    if (!isObj(data)) return false;
    var skins = Array.isArray(data.skins) ? data.skins : [];
    var activeId = data.config && isObj(data.config) ? str(data.config.activeSkin) : '';
    var info = null;
    var i;
    if (skinId) {
      for (i = 0; i < skins.length; i++) if (isObj(skins[i]) && skins[i].id === skinId) { info = skins[i]; break; }
    }
    if (!info && activeId) {
      for (i = 0; i < skins.length; i++) if (isObj(skins[i]) && skins[i].id === activeId) { info = skins[i]; break; }
    }
    if (!info && skins.length) info = skins[0];
    if (!skinId) skinId = (info && str(info.id)) || activeId || '';
    if (!skinName && info && info.name) skinName = str(info.name);
    if (info && Array.isArray(info.params)) paramSchema = info.params;
    var adoptedParams = false;
    var adoptedCss = false;
    if ((!boot || !bootHasParams) && info) {
      if (info.settings && isObj(info.settings.params)) {
        params = shallowCopy(info.settings.params);
        adoptedParams = true;
      } else if (isObj(info.defaults)) {
        params = shallowCopy(info.defaults);
        adoptedParams = true;
      }
    }
    if ((!boot || !bootHasCss) && info && info.settings && typeof info.settings.customCss === 'string') {
      customCss = info.settings.customCss;
      adoptedCss = true;
    }
    applyParams();
    if (adoptedCss) applyCustomCss();
    var adoptedState = false;
    if (!rawState && !wsDeliveredState && isObj(data.state)) {
      if (finite(httpServerTime)) clockOffset = httpServerTime - Date.now();
      else if (finite(data.serverTime)) clockOffset = data.serverTime - Date.now();
      rawState = data.state;
      adoptedState = true;
    }
    if (adoptedState) {
      refresh('state', true);
      emit('state', view, rawState);
      dispatchUpdate('state');
    } else {
      refresh('skin', true);
      emit('skin', view, rawState);
      dispatchWindow('lyricstage:skin', { skinId: skinId, params: params, customCss: customCss });
      dispatchUpdate('skin');
    }
    return true;
  }

  /* ------------------------------------------------------------------ *
   * WebSocket：连接、消息、断线退避重连
   * ------------------------------------------------------------------ */
  function resolveWsUrl() {
    var p = boot && typeof boot.wsPath === 'string' ? boot.wsPath : '';
    if (!p) p = '/ws?role=overlay';
    if (/^wss?:\/\//i.test(p)) return p;
    if (/^https?:\/\//i.test(p)) return p.replace(/^http/i, 'ws');
    if (!/^https?:$/i.test(location.protocol) || !location.host) return null;
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + (p.charAt(0) === '/' ? p : '/' + p);
  }
  function clearStateFallbackTimer() {
    if (stateFallbackTimer) {
      clearTimeout(stateFallbackTimer);
      stateFallbackTimer = null;
    }
  }
  function startStateFallbackTimer() {
    clearStateFallbackTimer();
    stateFallbackTimer = setTimeout(function () {
      stateFallbackTimer = null;
      if (wsDeliveredState || !ws || ws.readyState !== 1) return;
      fetchJson('/api/state', 2000).then(function (res) {
        var st = res && res.data && isObj(res.data.state) ? res.data.state : null;
        if (!st || wsDeliveredState || !ws || ws.readyState !== 1) return;
        wsDeliveredState = true;
        if (finite(res.headerTime)) clockOffset = res.headerTime - Date.now();
        else if (finite(res.data.serverTime)) clockOffset = res.data.serverTime - Date.now();
        rawState = st;
        refresh('state', true);
        emit('state', view, rawState);
        dispatchUpdate('state');
      }).catch(function () { /* 静默：WS 正常时只是兜底 */ });
    }, 2500);
  }
  function handleMessage(data) {
    var msg;
    try {
      msg = typeof data === 'string' ? JSON.parse(data) : data;
    } catch (e) {
      return;
    }
    if (!isObj(msg)) return;
    if (msg.type === 'hello') {
      if (finite(msg.serverTime)) clockOffset = msg.serverTime - Date.now();
      setConnected(true);
      return;
    }
    if (msg.type === 'state') {
      if (!isObj(msg.state)) return;
      wsDeliveredState = true;
      clearStateFallbackTimer();
      var was = connected;
      connected = true;
      if (finite(msg.serverTime)) clockOffset = msg.serverTime - Date.now();
      rawState = msg.state;
      commit(computeModel(), 'state', true);
      emit('state', view, rawState);
      dispatchUpdate('state');
      if (!was) emit('connect', view, rawState);
      return;
    }
    if (msg.type === 'skin') {
      applySkinMessage(msg);
      return;
    }
    /* 极简页拖动时的临时预览（不落盘）：只更新对应 CSS 变量，让 OBS 叠加页也能实时跟随。
     * 松手后服务端会广播正式的 skin 消息（完整参数），覆盖这里的临时值。 */
    if (msg.type === 'preview-params') {
      if (msg.skinId && skinId && String(msg.skinId) !== String(skinId)) return;
      if (!isObj(msg.params)) return;
      var previewNext = shallowCopy(params);
      for (var pk in msg.params) if (hasOwn(msg.params, pk)) previewNext[pk] = msg.params[pk];
      params = previewNext;
      applyParams();
    }
  }
  function scheduleReconnect() {
    if (unloading || reconnectTimer) return;
    wsAttempts = Math.min(wsAttempts + 1, 10);
    var base = Math.min(8000, 400 * Math.pow(1.7, wsAttempts - 1));
    var delay = Math.round(base + Math.random() * 300);
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      connectWs();
    }, delay);
  }
  var viewportTimer = null;
  function sendViewport() {
    if (!ws || ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify({
        type: 'viewport',
        width: window.innerWidth || root.clientWidth || 0,
        height: window.innerHeight || root.clientHeight || 0,
        preview: root.getAttribute('data-preview') === '1'
      }));
    } catch (e) { /* ignore */ }
  }
  function scheduleViewportReport() {
    if (viewportTimer) return;
    viewportTimer = setTimeout(function () {
      viewportTimer = null;
      sendViewport();
    }, 180);
  }
  function connectWs() {
    if (unloading) return;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    var url = resolveWsUrl();
    if (!url) return;
    var socket;
    try {
      socket = new WebSocket(url);
    } catch (e) {
      setConnected(false);
      scheduleReconnect();
      return;
    }
    ws = socket;
    socket.onopen = function () {
      if (ws !== socket) return;
      wsAttempts = 0;
      setConnected(true);
      startStateFallbackTimer();
      /* 让极简页知道 OBS 叠加页实际拿到的像素，用来核对「舞台像素」是否一致。
       * 预览 iframe 会带 preview:true，服务端不会把它当成 OBS 实际视口。 */
      sendViewport();
    };
    socket.onmessage = function (ev) {
      if (ws !== socket) return;
      try { handleMessage(ev.data); } catch (err) { warnInternal('WS 消息处理失败：', err); }
    };
    socket.onerror = function () { /* onclose 统一处理重连 */ };
    socket.onclose = function () {
      if (ws !== socket) return;
      ws = null;
      clearStateFallbackTimer();
      setConnected(false);
      scheduleReconnect();
    };
  }
  function setConnected(v) {
    v = !!v;
    if (connected === v) return;
    connected = v;
    if (!initialized) return;
    commit(computeModel(), v ? 'connect' : 'disconnect', true);
    emit(v ? 'connect' : 'disconnect', view, rawState);
    dispatchUpdate(v ? 'connect' : 'disconnect');
  }
  function fetchJson(url, timeoutMs) {
    if (typeof fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
    var ctrl = null;
    var timer = null;
    try {
      if (typeof AbortController !== 'undefined') {
        ctrl = new AbortController();
        timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, timeoutMs || 2200);
      }
    } catch (e) { ctrl = null; }
    var opts = { cache: 'no-store', credentials: 'same-origin' };
    if (ctrl) opts.signal = ctrl.signal;
    function clearTimer() {
      if (timer) { clearTimeout(timer); timer = null; }
    }
    return fetch(url, opts).then(function (res) {
      clearTimer();
      if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : '?'));
      var headerTime = null;
      try {
        var d = res.headers && typeof res.headers.get === 'function' ? res.headers.get('date') : null;
        if (d) {
          var parsed = Date.parse(d);
          if (finite(parsed)) headerTime = parsed;
        }
      } catch (e) { /* ignore */ }
      return res.json().then(function (data) {
        return { data: data, headerTime: headerTime };
      });
    }, function (err) {
      clearTimer();
      throw err;
    });
  }

  /* ------------------------------------------------------------------ *
   * 主循环：rAF + 隐藏/降级 watchdog
   * ------------------------------------------------------------------ */
  function runTick() {
    var model = computeModel();
    var lineChanged = commit(model, 'frame', false);
    var t = Date.now();
    if (lineChanged) {
      dispatchUpdate('line');
    } else if (view.playing && t - lastUpdateAt >= 250) {
      dispatchUpdate('frame');
    }
    callFrameListeners();
  }
  function safeTick() {
    try {
      var vw = window.innerWidth || 0;
      var vh = window.innerHeight || 0;
      if (vw !== stageViewportW || vh !== stageViewportH) applyStageScale();
      runTick();
    } catch (err) { warnInternal('帧更新失败：', err); }
  }
  function rafLoop() {
    rafId = requestAnimationFrame(rafLoop);
    lastRafAt = nowPerf();
    safeTick();
  }
  function startLoops() {
    if (!rafId) rafId = requestAnimationFrame(rafLoop);
    if (!watchdogTimer) {
      /* rAF 被浏览器挂起（后台/隐藏）时用 setTimeout 降级，保证 time/进度仍前进。 */
      watchdogTimer = setInterval(function () {
        if (nowPerf() - lastRafAt > 700) safeTick();
      }, 350);
    }
  }

  /* ------------------------------------------------------------------ *
   * 启动流程
   * ------------------------------------------------------------------ */
  function init() {
    injectBaseStyle();
    stageEl = ensureStage();
    applyStageScale();
    window.addEventListener('resize', function () {
      try {
        applyStageScale();
        refollowAll(true);
        scheduleViewportReport();
      } catch (e) { /* ignore */ }
    });
    /* 预览 iframe 可能在尺寸尚未稳定（隐藏/刚插入 DOM）时初始化，导致缩放停在 1；
     * 用 ResizeObserver + 下一帧 + load 再校正一次，保证后台隐藏的预览切出来也能正确等比缩放。 */
    try {
      if (typeof ResizeObserver !== 'undefined') {
        if (!scaleObserver) {
          scaleObserver = new ResizeObserver(function () {
            try { applyStageScale(); } catch (e) { /* ignore */ }
          });
        }
        scaleObserver.observe(root);
      }
    } catch (e) { /* ignore */ }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () { try { applyStageScale(); } catch (e) { /* ignore */ } });
    }
    window.addEventListener('load', function () { try { applyStageScale(); } catch (e) { /* ignore */ } });

    applyParams();
    applyCustomCss();
    scanBindings();
    bindObserver();

    /* 首次渲染（同步，尽量早；此时 DOM 文本已就绪） */
    commit(computeModel(), 'init', false);
    initialized = true;
    dispatchUpdate('init');

    startLoops();
    connectWs();

    if (typeof document !== 'undefined' && document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
      document.fonts.ready.then(function () { refollowAll(true); }).catch(function () {});
    }

    /* ready：boot 自带 schema 时立即（下一宏任务）；否则短暂等待 bootstrap 补 schema / 独立加载补参数与状态。 */
    var hadBootSchema = !!(boot && paramSchema);
    if (hadBootSchema) {
      setTimeout(resolveReady, 0);
      return;
    }
    var bootPresent = !!boot;
    var timeoutMs = bootPresent ? 1600 : 2600;
    var done = false;
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      resolveReady();
    }, timeoutMs);
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveReady();
    }
    fetchJson('/api/bootstrap', bootPresent ? 1200 : 2200).then(function (res) {
      applyBootstrap(res.data, res.headerTime);
    }).catch(function () {
      if (!bootPresent) {
        return fetchJson('/api/state', 1800).then(function (res) {
          var st = res && res.data && isObj(res.data.state) ? res.data.state : null;
          if (st && !rawState && !wsDeliveredState) {
            if (finite(res.headerTime)) clockOffset = res.headerTime - Date.now();
            else if (finite(res.data.serverTime)) clockOffset = res.data.serverTime - Date.now();
            rawState = st;
            refresh('state', true);
            emit('state', view, rawState);
            dispatchUpdate('state');
          }
        }).catch(function () {});
      }
      return null;
    }).then(function () { finish(); }, function () { finish(); });
  }

  /* 页面生命周期：离开时停止重连；恢复可见/网络恢复时立即重连。 */
  window.addEventListener('beforeunload', function () {
    unloading = true;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    clearStateFallbackTimer();
    try { if (ws) ws.close(); } catch (e) { /* ignore */ }
  });
  window.addEventListener('pagehide', function () { unloading = true; });
  window.addEventListener('online', function () {
    if (unloading || ws) return;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    wsAttempts = 0;
    connectWs();
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden || unloading) return;
    if (!ws) {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      wsAttempts = 0;
      connectWs();
    }
  });

  init();
})();

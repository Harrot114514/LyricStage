/* ==========================================================================
   LyricStage 示例皮肤 · 深夜电台 / MIDNIGHT RADIO — skin.js
   --------------------------------------------------------------------------
   本文件演示皮肤可选的 JS 能力（加载顺序：overlay-runtime.js → 本文件）：
     · window.LyricStage.ready.then(...)     等待运行时与参数就绪
     · window.LyricStage.onState(fn)          订阅播放状态（播放 / 暂停 / 停止）
     · window.LyricStage.onFrame(fn)          每个动画帧读取 view，驱动电平条与指示灯
     · window.LyricStage.on('line', fn)       歌词切行时让调频指针“轻颤”一下
   没有运行时 / 被静态托管时也会优雅降级（直接读 <html data-playing> 与本地时钟）。
   文案绑定（标题、歌手、当前句、翻译、时间、封面）仍由 data-lyric 交给运行时。
   ========================================================================== */
(function () {
  'use strict';

  var root = document.documentElement;
  var bar = document.querySelector('.radio');
  if (!bar) return;

  var api = window.LyricStage;
  var clockEl = bar.querySelector('[data-radio-clock]');
  var secEl = bar.querySelector('[data-radio-seconds]');
  var bars = Array.prototype.slice.call(bar.querySelectorAll('[data-radio-vu] i'));
  var lamp = bar.querySelector('.radio__lamp');
  var stationEl = bar.querySelector('.radio__station');
  var reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  /* ---------- 台名：text 参数通过 getParams()/skin 事件同步 ---------- */
  function applyStation(params) {
    if (!stationEl) return;
    var name = params && params.stationName !== undefined && params.stationName !== null
      ? String(params.stationName).trim()
      : '';
    if (!name) {
      if (params && params.stationName !== undefined) {
        stationEl.textContent = '';
        stationEl.style.display = 'none';
      }
      return;
    }
    stationEl.style.display = '';
    stationEl.textContent = name.slice(0, 40);
  }
  try {
    if (api && typeof api.getParams === 'function') applyStation(api.getParams());
    else if (window.__LYRICSTAGE_BOOT__ && window.__LYRICSTAGE_BOOT__.params) applyStation(window.__LYRICSTAGE_BOOT__.params);
  } catch (e) { /* ignore */ }
  window.addEventListener('lyricstage:skin', function (ev) {
    if (ev && ev.detail && ev.detail.params) applyStation(ev.detail.params);
  });

  var playing = false;
  var lastMinuteKey = '';
  var levels = bars.map(function () { return 0.14; });
  var tuneTimer = 0;

  function pad2(n) {
    return n < 10 ? '0' + n : '' + n;
  }

  /* ---------- 时钟：本地时间，每个动画帧检查，另设 500ms 兜底定时器 ---------- */
  function tickClock(force) {
    var d = new Date();
    var key = d.getHours() + ':' + d.getMinutes() + ':' + d.getSeconds();
    if (!force && key === lastMinuteKey) return;
    lastMinuteKey = key;
    if (clockEl) clockEl.textContent = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    if (secEl) secEl.textContent = pad2(d.getSeconds());
  }
  tickClock(true);
  var clockTimer = setInterval(function () { tickClock(false); }, 500);
  window.addEventListener('pagehide', function () { clearInterval(clockTimer); }, { once: true });

  /* ---------- 播放状态 ---------- */
  function setPlaying(value) {
    playing = !!value;
    if (!playing) {
      if (lamp) lamp.style.opacity = '0.38';
    }
  }

  function isPlayingFromDom() {
    return root.getAttribute('data-playing') === 'true' || root.getAttribute('data-status') === 'playing';
  }

  if (api && typeof api.onState === 'function') {
    /* onState 注册时会立即用当前 (view, state) 调一次 */
    api.onState(function (view) {
      if (view && typeof view.playing === 'boolean') setPlaying(view.playing);
      else if (view && view.status) setPlaying(view.status === 'playing');
      else setPlaying(isPlayingFromDom());
    });
  } else {
    setPlaying(isPlayingFromDom());
    setInterval(function () { setPlaying(isPlayingFromDom()); }, 800);
  }

  /* ---------- 每帧：VU 电平 + ON AIR 指示灯闪烁 ---------- */
  function clamp01(n) {
    return n < 0 ? 0 : n > 1 ? 1 : n;
  }

  function frame(view, now) {
    tickClock(false);
    var t = (typeof now === 'number' ? now : performance.now()) / 1000;
    var live = playing;
    if (view && typeof view.playing === 'boolean') live = view.playing;
    else if (view && view.status) live = view.status === 'playing';

    if (reduceMotion) {
      /* 减少动效：静态但错落的电平图案，指示灯常亮 */
      for (var s = 0; s < bars.length; s++) {
        bars[s].style.setProperty('--vu', (0.26 + 0.42 * Math.abs(Math.sin((s + 1) * 0.66))).toFixed(3));
      }
      if (lamp) lamp.style.opacity = live ? '1' : '0.38';
      return;
    }

    for (var i = 0; i < bars.length; i++) {
      var waveA = Math.abs(Math.sin(t * 2.55 + i * 0.63));
      var waveB = Math.abs(Math.sin(t * 1.42 + i * 0.27 + 1.1));
      var envelope = 0.2 + 0.8 * waveA * (0.56 + 0.44 * waveB);
      var goal = live ? Math.max(0.12, Math.min(1, envelope)) : 0.09 + 0.05 * waveB;
      levels[i] += (goal - levels[i]) * (live ? 0.22 : 0.06);
      bars[i].style.setProperty('--vu', levels[i].toFixed(3));
    }

    if (lamp) {
      if (live) {
        var flick = 0.7 + 0.3 * Math.sin(t * 7.3) * (0.72 + 0.28 * Math.sin(t * 13.1 + 1.7));
        lamp.style.opacity = clamp01(flick).toFixed(3);
      } else {
        lamp.style.opacity = '0.38';
      }
    }
  }

  if (api && typeof api.onFrame === 'function') {
    api.onFrame(frame);
  } else {
    /* 没有运行时时的降级：本地 rAF 驱动 */
    var fallbackLoop = function (now) {
      frame(api && typeof api.getView === 'function' ? api.getView() : null, now);
      requestAnimationFrame(fallbackLoop);
    };
    requestAnimationFrame(fallbackLoop);
  }

  /* ---------- 切行事件：调频指针轻颤 ---------- */
  function onLine() {
    if (reduceMotion) return;
    bar.classList.remove('is-tune');
    void bar.offsetWidth;
    bar.classList.add('is-tune');
    if (tuneTimer) clearTimeout(tuneTimer);
    tuneTimer = setTimeout(function () {
      tuneTimer = 0;
      bar.classList.remove('is-tune');
    }, 560);
  }
  if (api && typeof api.on === 'function') {
    try { api.on('line', onLine); } catch (e) { /* ignore */ }
  } else {
    window.addEventListener('lyricstage:line', onLine);
  }

  /* ---------- ready：runtime 就绪后启用淡入过渡 ---------- */
  if (api && api.ready && typeof api.ready.then === 'function') {
    api.ready.then(function () {
      bar.classList.add('is-ready');
    }).catch(function () { /* ignore */ });
  } else {
    bar.classList.add('is-ready');
  }
})();

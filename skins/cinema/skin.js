/*
 * 胶片情书 · skin.js
 * 唯一职责：让海报级大标题歌词在「最多两行」内自动收字号（超长句不溢出）。
 * 无 JS 时 CSS 的 line-clamp 兜底；其余视觉全部由 CSS / 运行时完成。
 */
(function () {
  'use strict';

  var LS = window.LyricStage;
  if (!LS) return;
  var root = document.documentElement;
  var raf = 0;

  function currentEl() {
    return document.querySelector('[data-lyric="current"]');
  }

  function overflowing(el) {
    var cs = window.getComputedStyle(el);
    var lh = parseFloat(cs.lineHeight);
    if (!isFinite(lh) || lh <= 0) lh = parseFloat(cs.fontSize) * 1.22;
    /* scrollHeight 含上下 padding；两行 + padding 之内都算放得下（允许 2px 亚像素余量）。 */
    var pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    return el.scrollHeight > lh * 2 + pad + 2;
  }

  function fit() {
    var el = currentEl();
    if (!el) return;
    el.style.removeProperty('--fit');
    if (root.getAttribute('data-synced') === 'false') return;
    if (root.getAttribute('data-placeholder')) return;
    if (!overflowing(el)) return;
    var value = 1;
    var guard = 0;
    while (overflowing(el) && value > 0.56 && guard < 18) {
      value = Math.round((value - 0.03) * 1000) / 1000;
      el.style.setProperty('--fit', String(value));
      guard++;
    }
  }

  function schedule() {
    if (raf) cancelAnimationFrame(raf);
    raf = requestAnimationFrame(function () {
      raf = 0;
      try { fit(); } catch (e) { /* 保持静默，不影响歌词显示 */ }
    });
  }

  LS.ready.then(schedule);
  window.addEventListener('lyricstage:line', schedule);
  window.addEventListener('lyricstage:skin', schedule);
  window.addEventListener('resize', schedule);
  if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
    document.fonts.ready.then(schedule).catch(function () {});
  }
  setTimeout(schedule, 700);

  var mo = new MutationObserver(schedule);
  mo.observe(root, {
    attributes: true,
    attributeFilter: [
      'data-line-key', 'data-placeholder', 'data-synced',
      'data-param-lyricsize', 'data-param-lyricfont', 'data-param-lyricweight',
      'data-param-lyrictracking', 'data-param-lyricoffsety',
      'data-param-showmeta', 'data-param-showneighbors', 'data-param-showtranslation'
    ]
  });
})();

/* 02 · Appearance — schema-driven live parameter studio */

import {
  store, on, api, errorMessage, activeSkinId, normalizeSettings, refreshBootstrap, applyState, sendPreviewParams,
} from '../core.js';
import {
  el, icon, cx, toast, withBusy, confirmDialog, fmtMsSigned, setText, clear, append,
  paintRange, slabel, hardenIframe, btn,
} from '../ui.js';

function makeRoom() {
  return el('div', { class: 'room', 'aria-hidden': 'true' },
    el('div', { class: 'room__bg' }),
    el('div', { class: 'room__beam room__beam--1' }),
    el('div', { class: 'room__beam room__beam--2' }),
    el('div', { class: 'room__beam room__beam--3' }),
    el('div', { class: 'room__beam room__beam--4' }),
    el('div', { class: 'room__floor' }),
    el('div', { class: 'room__horizon' }),
    el('div', { class: 'room__word' }, 'LIVE'),
    el('div', { class: 'room__stamp' }, el('span', {}, 'LS / Look & Feel'), el('i'), el('span', {}, 'Live Preview')),
    el('div', { class: 'room__grain' }),
    el('div', { class: 'room__vignette' }),
    el('div', { class: 'room__tag' }, el('i', { class: 'dot' }), 'Tune it live'),
  );
}

export function createAppearanceView() {
  const root = el('section', { class: 'view view--appearance', 'aria-label': '外观' });

  /* ------------------------------------------------------------------ state */

  let skinId = null;
  let skin = null;
  let defs = new Map();
  let controls = new Map();
  let confirmedParams = {};
  let confirmedCss = '';
  let pendingParams = {};
  let pendingCss; // undefined | string
  let inFlight = false;
  let flushTimer = null;
  let waiters = [];
  let lastError = false;
  let cssDirty = false;
  let cssApplying = false;
  let manifestSig = '';
  let lastSaveState = '';
  let epoch = 0;
  let groupDrag = false;
  let dragState = null;
  let fontTargetKey = null;
  let fontBusy = false;

  // offset
  let shownOffset = 0;
  let offsetDragging = false;
  let offsetBusy = false;
  let offsetDesired = null;
  let offsetTimer = null;

  /* ------------------------------------------------------------- static DOM */

  const headBadge = el('span', { class: 'inline-flex' });
  const resetBtn = el('button', { class: 'btn btn--sm btn--danger', type: 'button' }, icon('refresh'), el('span', { class: 'btn__label' }, '恢复默认外观'));
  resetBtn.addEventListener('click', onResetDefaults);

  const head = el('header', { class: 'page-head' },
    el('div', { class: 'page-head__main' },
      el('div', { class: 'eyebrow' }, 'Appearance 02', el('span', { class: 'sep' }, '/'), el('span', { class: 'eyebrow__dim' }, 'Look & Feel')),
      el('h1', { class: 'page-title' },
        el('span', { class: 'page-title__cn' }, '外观'),
        el('span', { class: 'page-title__en' }, 'Look'),
      ),
      el('p', { class: 'page-lead' }, '像调音台一样调整舞台。每一次拖动都会实时保存，并同步到控制台预览与 OBS 叠加画面。'),
    ),
    el('div', { class: 'page-head__actions' },
      headBadge,
      resetBtn,
      el('a', { class: 'btn btn--ghost', href: '#/skins' }, icon('skins'), el('span', { class: 'btn__label' }, '皮肤库')),
    ),
  );

  /* ---------------------------------------------------------------- preview */

  const iframe = el('iframe', { src: '/overlay?preview=1', title: '舞台实时预览（/overlay）', loading: 'eager', tabindex: '-1' });
  iframe.setAttribute('allowtransparency', 'true');
  /* 预览本身不需要交互；把指针事件留给外层 .monitor__screen，用于拖动组件定位。 */
  iframe.style.pointerEvents = 'none';
  hardenIframe(iframe);

  const reloadBtn = el('button', { class: 'monitor__reload', type: 'button', title: '重载叠加预览', 'aria-label': '重载叠加预览' }, icon('refresh'));
  reloadBtn.addEventListener('click', () => {
    reloadBtn.classList.add('is-spinning');
    try {
      if (iframe.contentWindow) iframe.contentWindow.location.reload(); else iframe.src = '/overlay?preview=1';
    } catch { iframe.src = '/overlay?preview=1'; }
    window.setTimeout(() => reloadBtn.classList.remove('is-spinning'), 800);
  });
  const previewSkinChip = el('span', { class: 'monitor__skin', title: '当前预览皮肤' }, '—');
  previewSkinChip.style.cursor = 'default';
  const previewScreen = el('div', { class: 'monitor__screen' }, makeRoom(), iframe);
  const previewRes = el('span', { class: 'monitor__res' }, '舞台 2560 × 1440');

  /* 纯歌词专用：拖动预览里的组件 / 整组移动 / 恢复默认位置 */
  const groupDragBtn = el('button', {
    class: 'preview-dragbar__toggle', type: 'button', 'aria-pressed': 'false',
    title: '打开后，在上方预览里拖任意位置会整体移动所有组件',
  }, '整体拖动');
  const resetPositionsBtn = el('button', { class: 'preview-dragbar__reset', type: 'button' }, icon('refresh'), '恢复默认位置');
  const dragbar = el('div', { class: 'preview-dragbar' },
    el('span', { class: 'preview-dragbar__hint' }, '拖动上方组件调位置（实时预览，松手保存）'),
    el('span', { class: 'preview-dragbar__spacer' }),
    groupDragBtn,
    resetPositionsBtn,
  );
  dragbar.hidden = true;

  const previewCard = el('section', { class: 'panel preview-card', 'aria-label': '实时预览' },
    el('div', { class: 'monitor__bar' },
      el('span', { class: 'monitor__onair is-live' }, el('i', { class: 'dot' }), 'Live Preview'),
      el('span', { class: 'monitor__divider', 'aria-hidden': 'true' }),
      el('span', { class: 'monitor__sub' }, '实时预览'),
      el('div', { class: 'monitor__bar-right' },
        previewSkinChip,
        el('span', { class: 'monitor__divider', 'aria-hidden': 'true' }),
        previewRes,
        reloadBtn,
      ),
    ),
    el('div', { class: 'monitor__viewport' },
    previewScreen,
    ),
    el('div', { class: 'preview-caption' },
      el('span', { class: 'preview-caption__dot' }),
      el('span', {}, '参数保存后立即应用到上方画面；纯歌词可直接拖动预览里的组件调位置；换肤时叠加层会自动重载。'),
    ),
    dragbar,
  );

  /* ----------------------------------------------------------------- offset */

  const offsetValueEl = el('span', { class: 'offset-value' }, '+0');
  const offsetDirectionEl = el('span', { class: 'offset-direction' }, '歌词与播放进度保持同步');
  const offsetRange = el('input', {
    class: 'range', type: 'range', min: '-5000', max: '5000', step: '50', value: '0',
    'aria-label': '歌词同步偏移（毫秒）',
  });
  const offsetMinus = el('button', { class: 'btn btn--sm btn--ghost', type: 'button' }, '−100 ms');
  const offsetZero = el('button', { class: 'btn btn--sm btn--ghost', type: 'button' }, '归零');
  const offsetPlus = el('button', { class: 'btn btn--sm btn--ghost', type: 'button' }, '+100 ms');
  const offsetState = el('span', { class: 'offset-state' }, '已同步');

  const offsetCard = el('section', { class: 'panel offset-card', 'aria-label': '歌词同步偏移' },
    el('div', { class: 'offset-head' },
      slabel('03', 'Sync Offset', '歌词同步偏移'),
      offsetState,
    ),
    el('div', { class: 'offset-body' },
      el('div', { class: 'offset-readout' }, offsetValueEl, el('span', { class: 'offset-unit' }, 'ms'), offsetDirectionEl),
      el('div', { class: 'offset-controls' },
        offsetRange,
        el('div', { class: 'offset-steps' }, offsetMinus, offsetZero, offsetPlus),
      ),
    ),
    el('p', { class: 'offset-help' }, '正值让歌词延后出现，负值让歌词提前。等效位置 = 播放位置 − 偏移量；快捷键 ±100 ms，保存后立即作用于舞台。'),
  );

  const lookNotes = el('section', { class: 'panel look-notes', 'aria-label': '调参笔记' },
    slabel('Note', 'Look Notes', '调参笔记'),
    el('ul', { class: 'look-notes__list' },
      el('li', {}, el('b', {}, '自动保存'), '改动会防抖写入并广播给舞台与 OBS，无需手动提交。'),
      el('li', {}, el('b', {}, '偏移独立'), '歌词偏移只影响时间轴，不会改动皮肤参数或自定义 CSS。'),
      el('li', {}, el('b', {}, '随包带走'), '导出 .lskin 时会附带当前参数与 CSS，导入后即可复现。'),
    ),
    el('div', { class: 'look-notes__actions' },
      el('a', { class: 'btn btn--sm btn--primary', href: '#/stage' }, icon('stage'), el('span', { class: 'btn__label' }, '去舞台查看')),
      el('a', { class: 'btn btn--sm btn--ghost', href: '#/skins' }, icon('skins'), el('span', { class: 'btn__label' }, '皮肤库')),
    ),
  );

  const previewRail = el('div', { class: 'preview-rail' }, previewCard, offsetCard, lookNotes);

  /* ------------------------------------------------------------------ panel */

  const skinNameEl = el('div', { class: 'params-skin__name' }, '—');
  const skinMetaEl = el('div', { class: 'params-skin__meta' }, '');
  const saveDot = el('i', { class: 'dot' });
  const saveText = el('span', {}, '已同步');
  const saveStateEl = el('span', { class: 'save-state', id: 'param-save-state', title: '所有修改已保存' }, saveDot, saveText);
  const paramsHeadRight = el('div', { class: 'params-head__right' }, saveStateEl);

  const groupNav = el('div', { class: 'group-nav', 'aria-label': '参数分组' });
  const groupsHost = el('div', { class: 'params-groups' });

  // custom CSS
  const cssChipSlot = el('span', { class: 'inline-flex' });
  const cssArea = el('textarea', {
    class: 'textarea textarea--code custom-css__area',
    id: 'ap-custom-css',
    spellcheck: 'false',
    rows: '5',
    'aria-label': '自定义 CSS',
  });
  cssArea.placeholder = '/* 例如：微调当前歌词字距 */\n.ls-current { letter-spacing: .06em; }\n\n/* 或覆盖皮肤变量 */\n:root { --ls-line-glow: 0.9; }';
  const cssHint = el('span', { class: 'custom-css__hint' }, '尚未应用修改');
  const cssApplyBtn = el('button', { class: 'btn btn--primary btn--sm', type: 'button' }, el('span', { class: 'btn__label' }, '应用 CSS'));
  const cssClearBtn = el('button', { class: 'btn btn--ghost btn--sm', type: 'button' }, el('span', { class: 'btn__label' }, '清空'));
  const customCssDetails = el('details', { class: 'custom-css' },
    el('summary', { class: 'custom-css__summary' },
      el('span', { class: 'custom-css__summary-left' }, slabel('CSS', 'Custom CSS', '自定义样式')),
      el('span', { class: 'custom-css__summary-right' }, cssChipSlot, icon('chevron-down', 'custom-css__chevron')),
    ),
    el('div', { class: 'custom-css__body' },
      el('p', { class: 'field__help' }, '以下 CSS 会在当前皮肤样式之后注入叠加层，可微调字形、间距或变量。请勿粘贴来自不可信来源的 @import 或外链样式。'),
      cssArea,
      el('div', { class: 'custom-css__actions' }, cssHint, cssClearBtn, cssApplyBtn),
    ),
  );

  // custom fonts（上传 / 列表 / 删除；字体选项本身由 /api/bootstrap 的皮肤参数提供）
  const customFontsChips = el('div', { class: 'custom-fonts__chips' });
  const customFontsCount = el('span', { class: 'custom-fonts__count' }, '0');
  const customFontsDetails = el('details', { class: 'custom-css custom-fonts' },
    el('summary', { class: 'custom-css__summary' },
      el('span', { class: 'custom-css__summary-left' }, slabel('Fonts', 'Custom Fonts', '自定义字体')),
      el('span', { class: 'custom-css__summary-right' }, customFontsCount, icon('chevron-down', 'custom-css__chevron')),
    ),
    el('div', { class: 'custom-css__body' },
      el('p', { class: 'field__help' }, '在任意字体下拉旁点「＋ 字体」上传本地字体（TTF / OTF / WOFF / WOFF2，最大 15 MB）。上传后自动应用到当前组件，并出现在所有字体下拉里；OBS 叠加页会自动重载加载新字体。'),
      customFontsChips,
    ),
  );
  const fontInput = el('input', {
    id: 'ap-font-file',
    type: 'file',
    accept: '.ttf,.otf,.woff,.woff2,font/ttf,font/otf,font/woff,font/woff2',
    'aria-hidden': 'true',
    tabindex: '-1',
  });
  fontInput.hidden = true;
  fontInput.addEventListener('change', () => {
    const file = fontInput.files && fontInput.files[0];
    fontInput.value = '';
    if (file) handleFontFile(file).catch(() => {});
  });

  const paramsPanel = el('section', { class: 'appearance-panel panel', 'aria-label': '外观参数' },
    el('div', { class: 'params-head' },
      el('div', { class: 'params-skin' },
        skinNameEl,
        skinMetaEl,
      ),
      paramsHeadRight,
    ),
    groupNav,
    el('div', { class: 'params-body' }, groupsHost, customFontsDetails, customCssDetails),
  );

  const grid = el('div', { class: 'appearance-grid' }, previewRail, paramsPanel);
  append(root, [head, grid, fontInput]);

  /* =============================================================== skin load */

  function updateHeadBadge() {
    clear(headBadge);
    if (!skin) return;
    append(headBadge, el('a', { class: 'chip chip--lime', href: '#/skins', title: '前往皮肤库' },
      icon('layers'), `${skin.name || skin.id}${skin.version ? ` · v${skin.version}` : ''}`));
  }

  function loadSkin(id, { quiet = false } = {}) {
    const target = store.boot?.skins?.find((s) => s.id === id);
    if (!target) { skinId = null; skin = null; return; }
    if (dragState) {
      dragState = null;
      previewScreen.classList.remove('is-dragging');
      previewScreen.style.cursor = '';
    }
    skinId = id;
    skin = target;
    epoch += 1;
    const settings = normalizeSettings(target.settings);
    confirmedParams = { ...(target.defaults || {}), ...settings.params };
    confirmedCss = settings.customCss;
    pendingParams = {};
    pendingCss = undefined;
    clearTimeout(flushTimer);
    flushTimer = null;
    cssDirty = false;
    cssApplying = false;
    lastError = false;

    defs = new Map();
    controls = new Map();
    manifestSig = JSON.stringify((target.params || []).map((p) => [p.key, p.type, p.default, p.group, p.options]));

    // header copy
    setText(skinNameEl, target.name || target.id);
    clear(skinMetaEl);
    append(skinMetaEl, [
      target.subtitle ? el('span', {}, target.subtitle) : null,
      target.author ? el('span', {}, `by ${target.author}`) : null,
      el('span', { class: 'mono' }, `v${target.version || '—'}`),
      el('span', {}, `${(target.params || []).length} 项参数`),
    ]);
    skinMetaEl.title = skinMetaEl.textContent;
    setText(previewSkinChip, `${target.name || target.id}`);
    previewSkinChip.title = `当前预览皮肤：${target.name || target.id}`;
    updateHeadBadge();
    renderCustomFonts();

    buildParams();
    refreshPreviewTools();
    syncCssFromServer();
    updateCssState();
    updateSaveState('saved');
    syncOffsetUI(serverOffset(), { force: true });
    if (!quiet && skinId) {
      // nothing else — preview iframe is permanent
    }
  }

  function serverOffset() {
    const lyrics = store.state?.lyrics;
    if (lyrics && Number.isFinite(lyrics.offsetMs)) return lyrics.offsetMs;
    const c = store.boot?.config?.lyricOffsetMs;
    return Number.isFinite(c) ? c : 0;
  }

  /* ============================================================ param controls */

  function paramValue(key) {
    return confirmedParams[key] !== undefined ? confirmedParams[key] : defs.get(key)?.default;
  }

  function effectiveParam(key) {
    return pendingParams[key] !== undefined ? pendingParams[key] : paramValue(key);
  }

  /* 单个数值的默认值：位置按当前对齐方式 + 舞台像素算（左对齐→左边缘、居中→中心、右对齐→右边缘），
   * 字号/宽度按舞台比例算，整体位置归零。 */
  function defaultParamValue(def) {
    const key = def.key;
    const sw = Number(effectiveParam('stageWidth')) || 2560;
    const sh = Number(effectiveParam('stageHeight')) || 1440;
    const align = effectiveParam('align') || 'center';
    const margin = Math.round(sw * (187 / 2560));
    if (key.startsWith('pos')) {
      if (key.endsWith('Y')) {
        const base = Number(def.default);
        return Number.isFinite(base) ? Math.round(base * (sh / 1440)) : 0;
      }
      if (align === 'left') return margin;
      if (align === 'right') return sw - margin;
      return Math.round(sw / 2);
    }
    if (key === 'offsetX' || key === 'offsetY') return 0;
    if (['titleSize', 'artistSize', 'fontSize', 'translationSize', 'progressWidth'].includes(key)) {
      const base = Number(def.default);
      return Number.isFinite(base) ? Math.round(base * (sw / 2560)) : base;
    }
    return def.default;
  }

  /* 颜色等非数值字段的单字段 ↺：恢复成当前皮肤默认值，只影响该字段。 */
  function makeParamReset(def) {
    const b = el('button', {
      class: 'param-reset', type: 'button', 'data-reset': def.key,
      title: `恢复默认值：${def.label || def.key}`,
      'aria-label': `恢复默认值：${def.label || def.key}`,
    }, '↺');
    b.addEventListener('click', () => {
      const v = defaultParamValue(def);
      if (v === undefined || v === null) return;
      setPreviewVar(def.key, v);
      controls.get(def.key)?.sync?.(v);
      onParamInput(def, v);
      toast(`${def.label || def.key} 已恢复默认`, 'info', { duration: 1800 });
    });
    return b;
  }

  /* 改舞台宽/高时，按同一比例缩放依赖它的字号、位置与整体偏移（与极简页一致）。 */
  function applyAdminStageScale(key, newValue) {
    if (key !== 'stageWidth' && key !== 'stageHeight') return;
    const prev = Number(effectiveParam(key));
    if (!Number.isFinite(prev) || prev <= 0) return;
    const ratio = Number(newValue) / prev;
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio === 1) return;
    const sizes = ['titleSize', 'artistSize', 'fontSize', 'translationSize', 'progressWidth'];
    const xs = ['posTitleX', 'posArtistX', 'posCurrentX', 'posTranslationX', 'posProgressX', 'offsetX'];
    const ys = ['posTitleY', 'posArtistY', 'posCurrentY', 'posTranslationY', 'posProgressY', 'offsetY'];
    const list = key === 'stageWidth' ? [...sizes, ...xs] : ys;
    for (const k of list) {
      const def = defs.get(k);
      if (!def) continue;
      const cur = Number(effectiveParam(k));
      if (!Number.isFinite(cur)) continue;
      const next = Math.min(Number(def.max ?? 99999), Math.max(Number(def.min ?? -99999), Math.round(cur * ratio)));
      if (next === cur) continue;
      controls.get(k)?.sync?.(next);
      setPreviewVar(k, next);
      pendingParams[k] = next;
    }
  }

  /* 直接把数值写进预览 iframe 的 CSS 变量：拉滑杆 / 手填 / 拖动时预览立即变化。 */
  function setPreviewVar(key, value) {
    try {
      const doc = iframe.contentDocument;
      if (!doc || !doc.documentElement) return;
      const def = defs.get(key);
      const css = typeof value === 'number'
        ? `${value}${def && def.type === 'range' && def.cssUnit ? def.cssUnit : ''}`
        : String(value);
      doc.documentElement.style.setProperty(`--${key}`, css);
      doc.documentElement.style.setProperty(`--${key.toLowerCase()}`, css);
    } catch { /* ignore */ }
  }

  function supportsPositioning() {
    return ['stageWidth', 'stageHeight', 'offsetX', 'offsetY', 'posTitleX', 'posCurrentX', 'posProgressX'].every((k) => defs.has(k));
  }

  function updatePreviewRes() {
    if (!previewRes) return;
    const w = defs.has('stageWidth') ? Number(effectiveParam('stageWidth')) : 1920;
    const h = defs.has('stageHeight') ? Number(effectiveParam('stageHeight')) : 1080;
    setText(previewRes, `舞台 ${Number.isFinite(w) ? w : 1920} × ${Number.isFinite(h) ? h : 1080}`);
  }

  function onParamInput(def, value) {
    pendingParams[def.key] = value;
    lastError = false;
    if (def.type === 'range') setPreviewVar(def.key, value);
    if (def.key === 'stageWidth' || def.key === 'stageHeight') updatePreviewRes();
    updateSaveState('saving');
    scheduleFlush();
  }

  function makeRangeControl(def, initial) {
    const min = Number.isFinite(def.min) ? def.min : 0;
    const max = Number.isFinite(def.max) ? def.max : 100;
    const step = Number.isFinite(def.step) && def.step > 0 ? def.step : 1;
    const unit = def.unit || def.cssUnit || '';
    const input = el('input', {
      class: 'range', type: 'range', min: String(min), max: String(max), step: String(step), value: String(initial),
      id: `ap-${def.key}`, 'aria-label': def.label || def.key,
    });
    const numInput = el('input', {
      class: 'param-num', type: 'number', min: String(min), max: String(max), step: String(step),
      value: String(initial), id: `ap-${def.key}-num`, inputmode: 'decimal',
      'aria-label': `${def.label || def.key}（可直接输入）`,
    });
    paintRange(input);
    const apply = (n, source) => {
      input.value = String(n);
      paintRange(input);
      if (source !== 'num' || Number(numInput.value) !== n) numInput.value = String(n);
      if (def.key === 'stageWidth' || def.key === 'stageHeight') applyAdminStageScale(def.key, n);
      onParamInput(def, n);
    };
    input.addEventListener('input', () => {
      const v = Number(input.value);
      if (Number.isFinite(v)) apply(v, 'slider');
    });
    numInput.addEventListener('input', () => {
      if (numInput.value === '' || numInput.value === '-' || numInput.value === '.') return;
      const v = Number(numInput.value);
      if (!Number.isFinite(v) || v < min || v > max) return;
      apply(v, 'num');
    });
    numInput.addEventListener('change', () => {
      let v = Number(numInput.value);
      if (!Number.isFinite(v)) v = Number(effectiveParam(def.key));
      if (!Number.isFinite(v)) v = Number(def.default) || 0;
      v = Math.min(max, Math.max(min, v));
      numInput.value = String(v);
      apply(v, 'reset');
    });
    const reset = el('button', {
      class: 'param-reset', type: 'button', 'data-reset': def.key,
      title: `恢复默认值：${def.label || def.key}（${def.default}${unit}）`,
      'aria-label': `恢复默认值：${def.label || def.key}`,
    }, '↺');
    reset.addEventListener('click', () => {
      const v = defaultParamValue(def);
      input.value = String(v);
      numInput.value = String(v);
      paintRange(input);
      if (def.key === 'stageWidth' || def.key === 'stageHeight') applyAdminStageScale(def.key, v);
      onParamInput(def, v);
    });
    const valueEl = el('span', { class: 'param-value param-value--edit' },
      numInput,
      unit ? el('span', { class: 'param-unit' }, unit) : null,
      reset,
    );
    const sync = (v) => {
      const n = Number(v);
      if (input.value !== String(n)) input.value = String(n);
      if (document.activeElement !== numInput || Number(numInput.value) !== n) numInput.value = String(n);
      paintRange(input);
    };
    return { el: valueEl, input, sync };
  }

  function makeColorControl(def, initial) {
    let current = String(initial || '#c9f25f');
    const safeHex = /^#[0-9a-fA-F]{6}$/.test(current) ? current.toLowerCase() : '#c9f25f';
    const swatch = el('input', { type: 'color', class: 'color-swatch', value: safeHex, 'aria-label': `${def.label || def.key} 颜色选择器` });
    const hex = el('input', {
      type: 'text', class: 'input input--mono input--sm color-hex', value: current.toUpperCase(), maxlength: '7',
      spellcheck: 'false', autocomplete: 'off', 'aria-label': `${def.label || def.key} 十六进制颜色`,
    });
    swatch.addEventListener('input', () => {
      current = swatch.value.toLowerCase();
      hex.value = current.toUpperCase();
      hex.classList.remove('is-invalid');
      onParamInput(def, current);
    });
    hex.addEventListener('input', () => {
      let v = hex.value.trim();
      if (!v.startsWith('#')) v = `#${v}`;
      if (/^#[0-9a-fA-F]{6}$/.test(v)) {
        hex.classList.remove('is-invalid');
        current = v.toLowerCase();
        swatch.value = current;
        onParamInput(def, current);
      } else {
        hex.classList.add('is-invalid');
      }
    });
    hex.addEventListener('blur', () => {
      if (!/^#[0-9a-fA-F]{6}$/.test(hex.value.trim().startsWith('#') ? hex.value.trim() : `#${hex.value.trim()}`)) {
        hex.value = current.toUpperCase();
        hex.classList.remove('is-invalid');
      }
    });
    const sync = (v) => {
      current = String(v);
      if (/^#[0-9a-fA-F]{6}$/.test(current)) {
        swatch.value = current.toLowerCase();
        if (document.activeElement !== hex) hex.value = current.toUpperCase();
        hex.classList.remove('is-invalid');
      }
    };
    return { el: el('div', { class: 'color-row' }, swatch, hex), sync };
  }

  function findOption(def, value) {
    return (def.options || []).find((o) => String(o.value) === String(value));
  }

  function makeSelectControl(def, initial) {
    const opts = Array.isArray(def.options) ? def.options : [];
    const isSeg = !def._forceSelect && opts.length > 0 && opts.length <= 3 && opts.every((o) => String(o.label ?? o.value).length <= 6);
    const currentOption = findOption(def, initial) || opts[0];
    if (isSeg) {
      let current = currentOption ? currentOption.value : initial;
      const buttons = opts.map((opt) => {
        const b = el('button', {
          class: cx('seg__btn', String(opt.value) === String(current) && 'is-active'),
          type: 'button',
          'aria-pressed': String(opt.value) === String(current) ? 'true' : 'false',
          onclick: () => {
            if (String(opt.value) === String(current)) return;
            current = opt.value;
            for (const btnEl of buttons) {
              const active = btnEl.dataset.value === String(current);
              btnEl.classList.toggle('is-active', active);
              btnEl.setAttribute('aria-pressed', active ? 'true' : 'false');
            }
            onParamInput(def, current);
          },
        }, String(opt.label ?? opt.value));
        b.dataset.value = String(opt.value);
        return b;
      });
      const seg = el('div', { class: 'seg seg--params', role: 'group', 'aria-label': def.label || def.key }, buttons);
      const sync = (v) => {
        current = v;
        for (const btnEl of buttons) {
          const active = btnEl.dataset.value === String(v);
          btnEl.classList.toggle('is-active', active);
          btnEl.setAttribute('aria-pressed', active ? 'true' : 'false');
        }
      };
      return { el: seg, sync };
    }
    const select = el('select', { class: 'select select--sm', id: `ap-${def.key}`, 'aria-label': def.label || def.key });
    for (const opt of opts) {
      const o = el('option', { value: String(opt.value) }, String(opt.label ?? opt.value));
      select.append(o);
    }
    if (currentOption) select.value = String(currentOption.value);
    select.addEventListener('change', () => {
      const opt = findOption(def, select.value);
      onParamInput(def, opt ? opt.value : select.value);
    });
    const sync = (v) => {
      const opt = findOption(def, v);
      const target = opt ? String(opt.value) : String(v);
      if (select.value !== target) select.value = target;
    };
    return { el: select, sync };
  }

  function makeFontControl(def, initial) {
    const base = makeSelectControl({ ...def, options: def.options || [], _forceSelect: true }, initial);
    let current = initial;
    const preview = el('div', { class: 'font-preview', 'aria-hidden': 'true' });
    const applyPreview = (v) => {
      const fam = String(v || '').trim();
      preview.style.fontFamily = fam ? `"${fam.replace(/"/g, '')}", "LyricStage Serif", serif` : '';
      clear(preview);
      append(preview, [el('span', { class: 'font-preview__aa' }, 'Aa'), el('span', {}, '星河入梦 · Starlight Lullaby')]);
    };
    applyPreview(initial);
    const select = base.el;
    select.addEventListener('change', () => {
      const opt = findOption(def, select.value);
      current = opt ? opt.value : select.value;
      applyPreview(current);
    });
    const sync = (v) => {
      current = v;
      base.sync(v);
      applyPreview(v);
    };
    const addBtn = el('button', {
      class: 'font-add', type: 'button',
      title: '添加本地字体文件（TTF / OTF / WOFF / WOFF2）',
      'aria-label': `为${def.label || def.key}添加本地字体`,
    }, '＋ 字体');
    addBtn.addEventListener('click', () => {
      fontTargetKey = def.key;
      fontInput.value = '';
      fontInput.click();
    });
    const row = el('div', { class: 'font-row' }, base.el, addBtn);
    return { el: el('div', { class: 'font-control' }, row, preview), sync };
  }

  function readFileBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || '').replace(/^data:[^;]+;base64,/, ''));
      reader.onerror = () => reject(new Error('读取字体文件失败'));
      reader.readAsDataURL(file);
    });
  }

  function renderCustomFonts() {
    if (!customFontsChips) return;
    clear(customFontsChips);
    const fonts = Array.isArray(store.boot?.fonts) ? store.boot.fonts : [];
    if (customFontsCount) customFontsCount.textContent = String(fonts.length);
    if (fonts.length) customFontsDetails.open = true;
    if (!fonts.length) {
      customFontsChips.append(el('span', { class: 'custom-fonts__empty' }, '还没有自定义字体。点任意字体下拉旁的「＋ 字体」上传。'));
      return;
    }
    for (const f of fonts) {
      const chip = el('span', { class: 'font-chip' }, el('span', { class: 'font-chip__name' }, f.name || f.fileName || '自定义字体'));
      const remove = el('button', {
        class: 'font-chip__remove', type: 'button',
        title: `删除字体「${f.name || ''}」`,
        'aria-label': `删除自定义字体 ${f.name || ''}`,
      }, '×');
      remove.addEventListener('click', () => { removeCustomFont(f).catch(() => {}); });
      chip.append(remove);
      customFontsChips.append(chip);
    }
  }

  async function handleFontFile(file) {
    if (!file || fontBusy) return;
    const targetKey = fontTargetKey && defs.has(fontTargetKey) ? fontTargetKey : (defs.has('fontFamily') ? 'fontFamily' : null);
    fontBusy = true;
    try {
      if (file.size > 15 * 1024 * 1024) throw new Error('字体文件过大（上限 15 MB）');
      const dataBase64 = await readFileBase64(file);
      if (Object.keys(pendingParams).length || pendingCss !== undefined) await flushNow();
      const res = await api('/api/fonts', { method: 'POST', body: { filename: file.name, dataBase64 } });
      await refreshBootstrap({ silent: true });
      // bootstrap 在字体选项变化时会自动 loadSkin；这里兜底确保控件已带新字体选项。
      if (skinId && targetKey && !defs.get(targetKey)?.options?.some((o) => o.value === res?.font?.value)) loadSkin(skinId);
      renderCustomFonts();
      const newValue = res?.font?.value;
      if (targetKey && newValue) {
        const def = defs.get(targetKey);
        if (def) {
          onParamInput(def, newValue);
          controls.get(targetKey)?.sync?.(newValue);
        }
      }
      toast(`已添加字体「${res?.font?.name || file.name}」${targetKey ? '并应用到当前组件' : ''}`, 'success', { duration: 3200 });
    } catch (err) {
      toast(errorMessage(err, '字体添加失败'), 'error');
    } finally {
      fontBusy = false;
    }
  }

  async function removeCustomFont(font) {
    if (!font || fontBusy) return;
    fontBusy = true;
    try {
      if (Object.keys(pendingParams).length || pendingCss !== undefined) await flushNow();
      await api(`/api/fonts/${encodeURIComponent(font.id)}`, { method: 'DELETE' });
      await refreshBootstrap({ silent: true });
      renderCustomFonts();
      if (skinId) loadSkin(skinId);
      toast(`已删除字体「${font.name || ''}」`, 'success', { duration: 2600 });
    } catch (err) {
      toast(errorMessage(err, '删除字体失败'), 'error');
    } finally {
      fontBusy = false;
    }
  }

  function makeToggleControl(def, initial) {
    const input = el('input', { type: 'checkbox', role: 'switch', id: `ap-${def.key}`, 'aria-label': def.label || def.key, checked: Boolean(initial) });
    const sw = el('label', { class: 'switch' }, input, el('span', { class: 'switch__track', 'aria-hidden': 'true' }));
    input.addEventListener('change', () => onParamInput(def, input.checked));
    const sync = (v) => { input.checked = Boolean(v); };
    return { el: sw, sync };
  }

  function makeTextControl(def, initial) {
    const isArea = def.type === 'textarea';
    const input = isArea
      ? el('textarea', { class: 'textarea', id: `ap-${def.key}`, rows: '2', maxlength: '2000', 'aria-label': def.label || def.key })
      : el('input', { class: 'input input--sm', type: 'text', id: `ap-${def.key}`, maxlength: '200', autocomplete: 'off', 'aria-label': def.label || def.key });
    input.value = initial == null ? '' : String(initial);
    input.addEventListener('input', () => onParamInput(def, input.value));
    const sync = (v) => {
      const value = v == null ? '' : String(v);
      if (document.activeElement === input) return;
      if (input.value !== value) input.value = value;
    };
    return { el: input, sync };
  }

  function createControl(def) {
    const initial = paramValue(def.key);
    switch (def.type) {
      case 'color': return makeColorControl(def, initial);
      case 'range': return makeRangeControl(def, initial);
      case 'select': return makeSelectControl(def, initial);
      case 'font': return makeFontControl(def, initial);
      case 'toggle': return makeToggleControl(def, initial);
      case 'text':
      case 'textarea': return makeTextControl(def, initial);
      default: return makeTextControl({ ...def, type: 'text' }, initial);
    }
  }

  function buildParams() {
    clear(groupsHost);
    clear(groupNav);
    controls = new Map();
    const manifest = Array.isArray(skin?.params) ? skin.params : [];

    if (!manifest.length) {
      append(groupsHost, el('div', { class: 'empty' },
        el('div', { class: 'empty__icon' }, icon('appearance')),
        el('div', { class: 'empty__title' }, '这套皮肤没有可调参数'),
        el('div', { class: 'empty__text' }, '它仍然可以通过自定义 CSS 做微调，或去皮肤库换一套可调的外观。'),
      ));
      return;
    }

    const groups = [];
    const groupMap = new Map();
    for (const def of manifest) {
      const groupName = def.group || '其他';
      if (!groupMap.has(groupName)) {
        const g = { name: groupName, items: [] };
        groupMap.set(groupName, g);
        groups.push(g);
      }
      groupMap.get(groupName).items.push(def);
    }

    groups.forEach((group, gi) => {
      const idx = String(gi + 1).padStart(2, '0');
      const gridEl = el('div', { class: 'param-grid' });
      for (const def of group.items) {
        defs.set(def.key, def);
        const control = createControl(def);
        controls.set(def.key, control);
        const isWide = def.type === 'textarea' || def.type === 'text' || def.type === 'font';
        const labelFor = def.type === 'toggle' ? null : `ap-${def.key}`;
        const top = el('div', { class: 'param-field__top' },
          labelFor
            ? el('label', { class: 'param-label', for: labelFor }, def.label || def.key)
            : el('span', { class: 'param-label' }, def.label || def.key),
          def.type === 'toggle' ? control.el : (def.type === 'range' ? control.el : (def.type === 'color' ? makeParamReset(def) : null)),
        );
    const field = el('div', { class: cx('param-field', isWide && 'param-field--wide', `param-field--${def.type || 'text'}`) },
          top,
          def.type === 'range' || def.type === 'color' || def.type === 'select' || def.type === 'font' || def.type === 'text' || def.type === 'textarea'
            ? (def.type === 'range' ? control.input : null)
            : null,
          def.type === 'range' ? null : (def.type === 'toggle' ? null : control.el),
          def.help ? el('div', { class: 'param-help' }, def.help) : null,
        );
        // color/toggle controls render their own row; avoid duplicates
        if (def.type === 'toggle') {
          // field top already contains switch; remove the generic control append below
        }
        gridEl.append(field);
      }

      const headEl = el('div', { class: 'param-group__head', id: `ap-group-${gi + 1}` },
        el('span', { class: 'param-group__idx' }, idx),
        el('h3', { class: 'param-group__title' }, group.name),
        el('span', { class: 'param-group__count' }, `${group.items.length} 项`),
        el('i', { class: 'param-group__line', 'aria-hidden': 'true' }),
      );
      const section = el('section', { class: 'param-group', 'data-group': group.name, 'aria-label': group.name }, headEl, gridEl);
      groupsHost.append(section);

      const navBtn = el('button', { class: 'group-nav__btn', type: 'button', onclick: () => {
        headEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } }, el('span', { class: 'group-nav__idx' }, idx), group.name);
      groupNav.append(navBtn);
    });

    if (groups.length) {
      groupNav.append(el('button', { class: 'group-nav__btn group-nav__btn--css', type: 'button', onclick: () => {
        customCssDetails.open = true;
        customCssDetails.scrollIntoView({ behavior: 'smooth', block: 'start' });
        cssArea.focus({ preventScroll: true });
      } }, el('span', { class: 'group-nav__idx' }, 'CSS'), '自定义样式'));
    }
  }

  function syncAllControls() {
    for (const [key, ctl] of controls) ctl.sync(paramValue(key));
    updatePreviewRes();
  }

  /* ================================================== 预览拖动定位（纯歌词） */

  const ADMIN_DRAG_COMPONENTS = [
    { name: 'progress', xKey: 'posProgressX', yKey: 'posProgressY' },
    { name: 'translation', xKey: 'posTranslationX', yKey: 'posTranslationY' },
    { name: 'current', xKey: 'posCurrentX', yKey: 'posCurrentY' },
    { name: 'artist', xKey: 'posArtistX', yKey: 'posArtistY' },
    { name: 'title', xKey: 'posTitleX', yKey: 'posTitleY' },
  ];
  const clampNum = (n, min, max) => Math.max(min, Math.min(max, n));

  function previewFrame() {
    try {
      const doc = iframe.contentDocument;
      const win = iframe.contentWindow;
      if (!doc || !win || !doc.documentElement) return null;
      const stage = doc.getElementById('ls-stage');
      if (!stage) return null;
      return { doc, win, stage };
    } catch {
      return null;
    }
  }

  function previewMapping() {
    const p = previewFrame();
    if (!p) return null;
    const frameRect = iframe.getBoundingClientRect();
    if (frameRect.width < 2 || frameRect.height < 2) return null;
    const sr = p.stage.getBoundingClientRect();
    if (sr.width < 2 || sr.height < 2) return null;
    const iw = p.win.innerWidth || 1;
    const ih = p.win.innerHeight || 1;
    const kx = frameRect.width / iw;
    const ky = frameRect.height / ih;
    let sw = Number(effectiveParam('stageWidth')) || 0;
    let sh = Number(effectiveParam('stageHeight')) || 0;
    try {
      const cs = p.win.getComputedStyle(p.doc.documentElement);
      sw = parseFloat(cs.getPropertyValue('--stageWidth')) || sw;
      sh = parseFloat(cs.getPropertyValue('--stageHeight')) || sh;
    } catch { /* ignore */ }
    if (!sw || !sh) return null;
    const left = frameRect.left + sr.left * kx;
    const top = frameRect.top + sr.top * ky;
    const width = sr.width * kx;
    const height = sr.height * ky;
    return {
      ...p, frameRect, kx, ky, left, top, width, height, sw, sh,
      toStage(clientX, clientY) {
        return {
          x: ((clientX - left) / width) * sw,
          y: ((clientY - top) / height) * sh,
          inside: clientX >= left && clientX <= left + width && clientY >= top && clientY <= top + height,
        };
      },
    };
  }

  function hitPreviewComponent(clientX, clientY, map) {
    for (const comp of ADMIN_DRAG_COMPONENTS) {
      const elx = map.doc.querySelector(`.pure__slot[data-ls-comp="${comp.name}"]`);
      if (!elx) continue;
      let cs;
      try { cs = map.win.getComputedStyle(elx); } catch { continue; }
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
      const r = elx.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const l = map.frameRect.left + r.left * map.kx;
      const t = map.frameRect.top + r.top * map.ky;
      const w = r.width * map.kx;
      const h = r.height * map.ky;
      const pad = 6;
      if (clientX >= l - pad && clientX <= l + w + pad && clientY >= t - pad && clientY <= t + h + pad) return comp;
    }
    return null;
  }

  function ensureAdminDragStyle(doc) {
    if (!doc || doc.getElementById('ap-drag-style')) return;
    const st = doc.createElement('style');
    st.id = 'ap-drag-style';
    st.textContent = [
      '.pure__slot { outline: 2px dashed transparent; outline-offset: 10px; border-radius: 4px; transition: outline-color .15s ease; }',
      '.pure__slot.is-edit-hover { outline-color: rgba(201, 242, 95, 0.62); }',
      '.pure__slot.is-edit-active { outline-color: #c9f25f; outline-style: solid; }',
    ].join('\n');
    (doc.head || doc.documentElement).appendChild(st);
  }

  function setAdminHighlight(doc, activeName, hoverName) {
    if (!doc) return;
    ensureAdminDragStyle(doc);
    doc.querySelectorAll('.pure__slot').forEach((elx) => {
      const name = elx.getAttribute('data-ls-comp');
      const active = activeName === '__all__' || (Boolean(activeName) && name === activeName);
      const hover = hoverName === '__all__' || (Boolean(hoverName) && name === hoverName);
      elx.classList.toggle('is-edit-active', active);
      elx.classList.toggle('is-edit-hover', hover && !active);
    });
  }

  function clearAdminHighlight() {
    const p = previewFrame();
    if (p) setAdminHighlight(p.doc, null, null);
  }

  function setGroupDrag(on) {
    groupDrag = Boolean(on);
    groupDragBtn.setAttribute('aria-pressed', String(groupDrag));
    groupDragBtn.classList.toggle('is-on', groupDrag);
    if (!dragState) {
      if (groupDrag) previewScreen.style.cursor = '';
      const p = previewFrame();
      if (p) setAdminHighlight(p.doc, null, groupDrag ? '__all__' : null);
    }
  }
  groupDragBtn.addEventListener('click', () => setGroupDrag(!groupDrag));

  function resetAdminPositions() {
    if (!supportsPositioning()) return;
    const keys = [...defs.keys()].filter((k) => k.startsWith('pos') || k.startsWith('offset'));
    if (!keys.length) return;
    for (const key of keys) {
      const def = defs.get(key);
      if (!def) continue;
      const v = defaultParamValue(def);
      setPreviewVar(key, v);
      controls.get(key)?.sync?.(v);
      onParamInput(def, v);
    }
    toast('已恢复默认位置（含整体位置）', 'success', { duration: 2400 });
  }
  resetPositionsBtn.addEventListener('click', resetAdminPositions);

  function refreshPreviewTools() {
    const ok = supportsPositioning();
    dragbar.hidden = !ok;
    if (!ok && groupDrag) setGroupDrag(false);
    updatePreviewRes();
    clearAdminHighlight();
    previewScreen.style.cursor = '';
  }

  function onAdminPreviewDown(e) {
    if (e.button !== 0 || dragState || !supportsPositioning()) return;
    const map = previewMapping();
    if (!map) return;
    const pt = map.toStage(e.clientX, e.clientY);
    if (!pt.inside) return;
    if (groupDrag) {
      const ox = Number(effectiveParam('offsetX')) || 0;
      const oy = Number(effectiveParam('offsetY')) || 0;
      e.preventDefault();
      dragState = {
        mode: 'group', map, pointerId: e.pointerId,
        startPt: { x: pt.x, y: pt.y },
        startX: ox, startY: oy,
        lastX: Math.round(ox), lastY: Math.round(oy),
        moved: false,
      };
    } else {
      const comp = hitPreviewComponent(e.clientX, e.clientY, map);
      if (!comp) return;
      const x0 = Number(effectiveParam(comp.xKey));
      const y0 = Number(effectiveParam(comp.yKey));
      if (!Number.isFinite(x0) || !Number.isFinite(y0)) return;
      e.preventDefault();
      dragState = {
        mode: 'slot', comp, map, pointerId: e.pointerId,
        offsetX: pt.x - x0, offsetY: pt.y - y0,
        startX: x0, startY: y0,
        lastX: Math.round(x0), lastY: Math.round(y0),
        moved: false,
      };
    }
    try { previewScreen.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    previewScreen.classList.add('is-dragging');
    previewScreen.style.cursor = 'grabbing';
    setAdminHighlight(map.doc, groupDrag ? '__all__' : dragState.comp.name, null);
  }

  function onAdminPreviewMove(e) {
    if (dragState) {
      const d = dragState;
      if (e.pointerId !== d.pointerId) return;
      const pt = d.map.toStage(e.clientX, e.clientY);
      if (d.mode === 'group') {
        const nx = Math.round(clampNum(d.startX + pt.x - d.startPt.x, -d.map.sw, d.map.sw));
        const ny = Math.round(clampNum(d.startY + pt.y - d.startPt.y, -d.map.sh, d.map.sh));
        if (nx === d.lastX && ny === d.lastY) return;
        d.lastX = nx;
        d.lastY = ny;
        d.moved = true;
        setPreviewVar('offsetX', nx);
        setPreviewVar('offsetY', ny);
        controls.get('offsetX')?.sync?.(nx);
        controls.get('offsetY')?.sync?.(ny);
        sendPreviewParams(skinId, { offsetX: nx, offsetY: ny });
        return;
      }
      const nx = Math.round(clampNum(pt.x - d.offsetX, 0, d.map.sw));
      const ny = Math.round(clampNum(pt.y - d.offsetY, 0, d.map.sh));
      if (nx === d.lastX && ny === d.lastY) return;
      d.lastX = nx;
      d.lastY = ny;
      d.moved = true;
      setPreviewVar(d.comp.xKey, nx);
      setPreviewVar(d.comp.yKey, ny);
      controls.get(d.comp.xKey)?.sync?.(nx);
      controls.get(d.comp.yKey)?.sync?.(ny);
      sendPreviewParams(skinId, { [d.comp.xKey]: nx, [d.comp.yKey]: ny });
      return;
    }
    const map = previewMapping();
    if (!map) {
      previewScreen.style.cursor = '';
      return;
    }
    const pt = map.toStage(e.clientX, e.clientY);
    if (groupDrag) {
      previewScreen.style.cursor = pt.inside ? 'move' : '';
      setAdminHighlight(map.doc, null, pt.inside ? '__all__' : null);
      return;
    }
    const comp = pt.inside ? hitPreviewComponent(e.clientX, e.clientY, map) : null;
    previewScreen.style.cursor = comp ? 'grab' : '';
    setAdminHighlight(map.doc, null, comp ? comp.name : null);
  }

  function finishAdminPreviewDrag(e, canceled = false) {
    const d = dragState;
    if (!d || (e && e.pointerId !== undefined && e.pointerId !== d.pointerId)) return;
    dragState = null;
    previewScreen.classList.remove('is-dragging');
    previewScreen.style.cursor = '';
    try { previewScreen.releasePointerCapture(d.pointerId); } catch { /* ignore */ }
    setAdminHighlight(d.map.doc, null, null);
    const restore = () => {
      if (d.mode === 'group') {
        setPreviewVar('offsetX', d.startX);
        setPreviewVar('offsetY', d.startY);
        controls.get('offsetX')?.sync?.(d.startX);
        controls.get('offsetY')?.sync?.(d.startY);
        sendPreviewParams(skinId, { offsetX: d.startX, offsetY: d.startY });
      } else {
        setPreviewVar(d.comp.xKey, d.startX);
        setPreviewVar(d.comp.yKey, d.startY);
        controls.get(d.comp.xKey)?.sync?.(d.startX);
        controls.get(d.comp.yKey)?.sync?.(d.startY);
        sendPreviewParams(skinId, { [d.comp.xKey]: d.startX, [d.comp.yKey]: d.startY });
      }
    };
    if (canceled) {
      if (d.moved) restore();
      return;
    }
    if (!d.moved) return;
    if (d.mode === 'group') {
      const defX = defs.get('offsetX');
      const defY = defs.get('offsetY');
      if (defX) onParamInput(defX, d.lastX);
      if (defY) onParamInput(defY, d.lastY);
    } else {
      const defX = defs.get(d.comp.xKey);
      const defY = defs.get(d.comp.yKey);
      if (defX) onParamInput(defX, d.lastX);
      if (defY) onParamInput(defY, d.lastY);
    }
  }

  previewScreen.addEventListener('pointerdown', onAdminPreviewDown);
  previewScreen.addEventListener('pointermove', onAdminPreviewMove);
  previewScreen.addEventListener('pointerup', (e) => finishAdminPreviewDrag(e, false));
  previewScreen.addEventListener('pointercancel', (e) => finishAdminPreviewDrag(e, true));
  previewScreen.addEventListener('pointerleave', () => {
    if (dragState) return;
    previewScreen.style.cursor = '';
    clearAdminHighlight();
  });
  window.addEventListener('blur', () => {
    if (dragState) finishAdminPreviewDrag(null, true);
  });

  /* ============================================================ save pipeline */

  function updateSaveState(state) {
    // state: 'saved' | 'saving' | 'error'
    if (state === lastSaveState) return;
    lastSaveState = state;
    saveStateEl.classList.toggle('is-saving', state === 'saving');
    saveStateEl.classList.toggle('is-error', state === 'error');
    if (state === 'saved') {
      setText(saveText, '已同步');
      saveStateEl.title = '所有修改已保存，并同步到舞台与 OBS';
    } else if (state === 'saving') {
      setText(saveText, '保存中…');
      saveStateEl.title = '正在保存修改';
    } else {
      setText(saveText, '保存失败');
      saveStateEl.title = '最近一次保存失败，已回滚到上次保存的值';
    }
  }

  function scheduleFlush() {
    clearTimeout(flushTimer);
    flushTimer = window.setTimeout(() => {
      flushTimer = null;
      if (!inFlight) runFlush();
    }, 280);
  }

  function flushNow() {
    clearTimeout(flushTimer);
    flushTimer = null;
    return new Promise((resolve) => {
      waiters.push(resolve);
      if (!inFlight) runFlush();
    });
  }

  function applyServerSettings(rawSettings, resSkinId) {
    if (!skinId || (resSkinId && resSkinId !== skinId)) return;
    const s = normalizeSettings(rawSettings);
    for (const [key, value] of Object.entries(s.params)) {
      if (!defs.has(key)) continue;
      confirmedParams[key] = value;
      if (!(key in pendingParams)) controls.get(key)?.sync(value);
    }
    confirmedCss = s.customCss;
    if (pendingCss === undefined && !cssDirty) syncCssFromServer();
    const target = store.boot?.skins?.find((x) => x.id === skinId);
    if (target) target.settings = s;
    lastError = false;
    updateCssState();
    updatePreviewRes();
  }

  function rollbackBatch(batch, css) {
    for (const key of Object.keys(batch)) {
      if (key in pendingParams) continue;
      const fallback = confirmedParams[key] !== undefined ? confirmedParams[key] : defs.get(key)?.default;
      if (fallback !== undefined) controls.get(key)?.sync(fallback);
    }
    if (css !== undefined && pendingCss === undefined && !cssDirty) syncCssFromServer();
    updateCssState();
  }

  async function runFlush() {
    if (inFlight) return;
    inFlight = true;
    const myEpoch = epoch;
    while (Object.keys(pendingParams).length || pendingCss !== undefined) {
      const batch = pendingParams;
      pendingParams = {};
      const hasCss = pendingCss !== undefined;
      const css = hasCss ? pendingCss : undefined;
      if (hasCss) pendingCss = undefined;
      const payload = { id: skinId };
      if (Object.keys(batch).length) payload.params = batch;
      if (hasCss) payload.customCss = css;
      updateSaveState('saving');
      try {
        const res = await api('/api/skin/params', { method: 'PATCH', body: payload });
        if (myEpoch === epoch) applyServerSettings(res?.settings, res?.skinId);
        lastError = false;
      } catch (err) {
        if (myEpoch !== epoch) continue;
        lastError = true;
        rollbackBatch(batch, css);
        toast(errorMessage(err, '保存外观失败，已恢复为上一次保存的值。'), 'error');
      }
    }
    inFlight = false;
    if (myEpoch === epoch && (Object.keys(pendingParams).length || pendingCss !== undefined)) {
      // Newer edits arrived at the very end; loop again.
      await runFlush();
      return;
    }
    if (myEpoch === epoch) updateSaveState(lastError ? 'error' : 'saved');
    const list = waiters;
    waiters = [];
    for (const fn of list) fn();
  }

  /* ============================================================== custom CSS */

  function syncCssFromServer() {
    if (document.activeElement === cssArea && cssDirty) return;
    if (cssArea.value !== confirmedCss) cssArea.value = confirmedCss;
    cssDirty = false;
  }

  function updateCssState() {
    clear(cssChipSlot);
    let label = '未启用';
    let cls = 'chip--ghost';
    if (cssApplying) { label = '应用中…'; cls = 'chip--amber'; }
    else if (cssArea.value !== confirmedCss) { label = '未应用'; cls = 'chip--amber'; }
    else if (confirmedCss) { label = '已应用'; cls = 'chip--lime'; }
    append(cssChipSlot, el('span', { class: cx('chip chip--sm', cls) }, label));

    if (cssApplying) {
      cssHint.textContent = '正在应用到叠加层…';
      cssHint.className = 'custom-css__hint is-saving';
    } else if (cssArea.value !== confirmedCss) {
      cssHint.textContent = '有尚未应用的修改';
      cssHint.className = 'custom-css__hint is-dirty';
    } else if (confirmedCss) {
      cssHint.textContent = '已应用 · 随皮肤一起导出与保存';
      cssHint.className = 'custom-css__hint is-applied';
    } else {
      cssHint.textContent = '尚未添加自定义样式';
      cssHint.className = 'custom-css__hint';
    }
    cssClearBtn.disabled = cssApplying;
    cssApplyBtn.disabled = cssApplying || (cssArea.value === confirmedCss && cssDirty === false);
  }

  cssArea.addEventListener('input', () => {
    cssDirty = cssArea.value !== confirmedCss;
    updateCssState();
  });

  async function applyCss() {
    if (cssApplying) return;
    const value = cssArea.value;
    if (value.length > 50000) {
      toast('自定义 CSS 太长（最多 50000 字符），请精简后再应用。', 'error');
      return;
    }
    if (value === confirmedCss) {
      cssDirty = false;
      updateCssState();
      toast(confirmedCss ? '当前 CSS 已应用' : '当前没有需要应用的自定义样式', 'info', { duration: 2200 });
      return;
    }
    const before = confirmedCss;
    cssDirty = false;
    const had = Boolean(value.trim());
    cssApplying = true;
    pendingCss = value;
    updateSaveState('saving');
    updateCssState();
    await flushNow();
    cssApplying = false;
    updateCssState();
    if (confirmedCss === value) {
      toast(had ? '自定义 CSS 已应用' : '自定义 CSS 已清空', 'success', { duration: 2600 });
    } else if (confirmedCss === before) {
      // failure already toasted by the queue; ensure the editor shows the saved state
      if (!cssDirty) syncCssFromServer();
    }
    updateSaveState(lastError ? 'error' : 'saved');
  }

  cssApplyBtn.addEventListener('click', (event) => {
    const target = event.currentTarget;
    withBusy(target, applyCss).finally(() => updateCssState());
  });

  cssClearBtn.addEventListener('click', async () => {
    if (cssApplying) return;
    if (!cssArea.value && !confirmedCss) {
      toast('当前没有自定义 CSS', 'info', { duration: 2000 });
      return;
    }
    cssArea.value = '';
    cssDirty = false;
    await withBusy(cssClearBtn, applyCss);
  });

  /* ============================================================== reset skin */

  async function onResetDefaults() {
    if (!skin) return;
    const paramCount = (skin.params || []).length;
    const ok = await confirmDialog({
      title: '恢复默认外观？',
      message: `将重置《${skin.name || skin.id}》的 ${paramCount} 项参数与自定义 CSS，恢复为这套皮肤的出厂默认值。`,
      detail: '舞台与 OBS 叠加画面会立即更新；此操作不可撤销。',
      eyebrow: 'Reset Appearance',
      confirmLabel: '恢复默认',
      cancelLabel: '保留当前外观',
      danger: true,
      iconName: 'refresh',
    });
    if (!ok) return;
    await withBusy(resetBtn, async () => {
      try {
        const res = await api('/api/skin/params/reset', { method: 'POST', body: { id: skinId } });
        if (res?.settings) {
          // Drop any unsaved draft — server is now the source of truth.
          pendingParams = {};
          pendingCss = undefined;
          clearTimeout(flushTimer);
          epoch += 1;
          const s = normalizeSettings(res.settings);
          confirmedParams = { ...(skin.defaults || {}), ...s.params };
          confirmedCss = s.customCss;
          cssDirty = false;
          syncAllControls();
          syncCssFromServer();
          const target = store.boot?.skins?.find((x) => x.id === skinId);
          if (target) target.settings = s;
          updateCssState();
          updateSaveState('saved');
          toast(`已恢复《${skin.name || skin.id}》的默认外观`, 'success', { duration: 3000 });
        }
      } catch (err) {
        toast(errorMessage(err, '恢复默认外观失败，请稍后重试。'), 'error');
      }
    });
  }

  /* ================================================================ offset UI */

  function clampOffset(n) {
    return Math.max(-30000, Math.min(30000, Math.round(n)));
  }

  function renderOffset() {
    const v = shownOffset;
    setText(offsetValueEl, v > 0 ? `+${v}` : String(v));
    offsetValueEl.classList.toggle('is-active', v !== 0);
    offsetRange.value = String(Math.max(-5000, Math.min(5000, v)));
    paintRange(offsetRange);
    if (v === 0) {
      setText(offsetDirectionEl, '歌词与播放进度保持同步');
      offsetDirectionEl.className = 'offset-direction';
    } else if (v > 0) {
      setText(offsetDirectionEl, `歌词延后 ${v} ms 出现`);
      offsetDirectionEl.className = 'offset-direction is-delay';
    } else {
      setText(offsetDirectionEl, `歌词提前 ${Math.abs(v)} ms 出现`);
      offsetDirectionEl.className = 'offset-direction is-early';
    }
  }

  function syncOffsetUI(ms, { force = false } = {}) {
    if (!force && (offsetDragging || offsetBusy)) return;
    shownOffset = clampOffset(Number.isFinite(Number(ms)) ? Number(ms) : 0);
    renderOffset();
  }

  async function applyOffset(next) {
    const target = clampOffset(next);
    offsetDesired = target;
    shownOffset = target;
    renderOffset();
    offsetState.textContent = '保存中…';
    offsetState.classList.add('is-saving');
    if (offsetBusy) return;
    offsetBusy = true;
    while (offsetDesired != null) {
      const value = offsetDesired;
      offsetDesired = null;
      try {
        const res = await api('/api/lyrics/offset', { method: 'POST', body: { offsetMs: value } });
        if (res?.state) applyState(res.state);
      } catch (err) {
        toast(errorMessage(err, '保存歌词偏移失败'), 'error');
        offsetDesired = null;
        offsetBusy = false;
        offsetState.textContent = '已同步';
        offsetState.classList.remove('is-saving');
        syncOffsetUI(serverOffset(), { force: true });
        return;
      }
    }
    offsetBusy = false;
    offsetState.textContent = '已同步';
    offsetState.classList.remove('is-saving');
    syncOffsetUI(serverOffset(), { force: true });
  }

  offsetRange.addEventListener('input', () => {
    offsetDragging = true;
    shownOffset = clampOffset(Number(offsetRange.value));
    renderOffset();
    offsetState.textContent = '保存中…';
    offsetState.classList.add('is-saving');
    clearTimeout(offsetTimer);
    offsetTimer = window.setTimeout(() => {
      offsetDragging = false;
      applyOffset(shownOffset);
    }, 220);
  });
  offsetRange.addEventListener('change', () => {
    clearTimeout(offsetTimer);
    offsetDragging = false;
    applyOffset(Number(offsetRange.value));
  });
  offsetMinus.addEventListener('click', () => applyOffset((offsetDesired ?? shownOffset) - 100));
  offsetPlus.addEventListener('click', () => applyOffset((offsetDesired ?? shownOffset) + 100));
  offsetZero.addEventListener('click', () => {
    if ((offsetDesired ?? shownOffset) === 0 && !offsetBusy) {
      toast('歌词偏移已经是 0 ms', 'info', { duration: 2000 });
      return;
    }
    applyOffset(0);
  });

  /* ================================================================ events */

  on('state', () => {
    const server = serverOffset();
    if (!offsetDragging && !offsetBusy && offsetDesired == null) {
      if (server !== shownOffset) {
        shownOffset = server;
        renderOffset();
      }
    }
  });

  on('skin', ({ skinId: incomingId, settings }) => {
    if (!incomingId) return;
    if (incomingId !== skinId) {
      const target = store.boot?.skins?.find((s) => s.id === incomingId);
      if (target) {
        loadSkin(incomingId);
        toast(`外观已切换为《${target.name || target.id}》`, 'info', { duration: 2800 });
      } else {
        refreshBootstrap({ silent: true }).then(() => {
          if (store.boot?.skins?.some((s) => s.id === incomingId)) loadSkin(incomingId);
        }).catch(() => {});
      }
      return;
    }
    // Same skin: merge only values the user is not currently editing.
    if (dragState) return; // 拖动中不让广播把刚拖到的位置/UI 拉回旧值
    const s = normalizeSettings(settings);
    for (const [key, value] of Object.entries(s.params)) {
      if (!defs.has(key)) continue;
      confirmedParams[key] = value;
      if (!(key in pendingParams)) controls.get(key)?.sync(value);
    }
    confirmedCss = s.customCss;
    if (pendingCss === undefined && !cssDirty) syncCssFromServer();
    const target = store.boot?.skins?.find((x) => x.id === skinId);
    if (target) target.settings = s;
    updateCssState();
    if (!inFlight && !Object.keys(pendingParams).length && pendingCss === undefined) {
      updateSaveState(lastError ? 'error' : 'saved');
    }
    updatePreviewRes();
  });

  on('bootstrap', () => {
    const id = activeSkinId();
    const target = store.boot?.skins?.find((s) => s.id === id);
    if (!target) return;
    if (id !== skinId) {
      loadSkin(id);
      return;
    }
    const sig = JSON.stringify((target.params || []).map((p) => [p.key, p.type, p.default, p.group, p.options]));
    if (sig !== manifestSig) {
      loadSkin(id);
      return;
    }
    const s = normalizeSettings(target.settings);
    for (const [key, value] of Object.entries({ ...(target.defaults || {}), ...s.params })) {
      if (!defs.has(key)) continue;
      confirmedParams[key] = value;
      if (!(key in pendingParams)) controls.get(key)?.sync(value);
    }
    confirmedCss = s.customCss;
    if (pendingCss === undefined && !cssDirty) syncCssFromServer();
    updateCssState();
    updatePreviewRes();
    renderCustomFonts();
  });

  /* =============================================================== lifecycle */

  function activate() {
    if (!skinId) {
      const id = activeSkinId() || store.boot?.skins?.[0]?.id;
      if (id) loadSkin(id);
    }
    const server = serverOffset();
    if (!offsetBusy && !offsetDragging) syncOffsetUI(server, { force: true });
  }

  function deactivate() {
    // flush any pending debounce so changes aren't lost when leaving the page
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
      if (!inFlight) runFlush();
    }
    clearTimeout(offsetTimer);
    if (offsetDragging) {
      offsetDragging = false;
      applyOffset(shownOffset);
    }
  }

  // initial paint
  const bootSkinId = activeSkinId() || store.boot?.skins?.[0]?.id;
  if (bootSkinId) loadSkin(bootSkinId, { quiet: true });

  return { root, activate, deactivate };
}

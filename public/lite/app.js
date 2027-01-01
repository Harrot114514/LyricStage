/* LyricStage 纯歌词模式 — 极简控制页（原生 ES Module，无构建依赖）
 * 左侧预览 / 右侧按组件调样式；支持上传本地字体、实时保存、WS 同步。 */

const $ = (sel) => document.querySelector(sel);

/* 组件标签页：控制哪些参数出现在哪一页；字段全部来自当前皮肤的参数清单。 */
const TABS = [
  {
    id: 'title', label: '标题',
    keys: [
      'showTitle', 'showArtist', 'titleFont', 'titleSize', 'titleColor',
      'posTitleX', 'posTitleY', 'artistSize', 'artistColor', 'posArtistX', 'posArtistY',
    ],
    wide: ['titleFont'],
  },
  {
    id: 'lyrics', label: '歌词',
    keys: ['fontFamily', 'fontSize', 'fontWeight', 'textColor', 'posCurrentX', 'posCurrentY'],
    wide: ['fontFamily', 'fontSize'],
  },
  {
    id: 'translation', label: '翻译',
    keys: ['showTranslation', 'translationFont', 'translationSize', 'translationColor', 'posTranslationX', 'posTranslationY'],
    wide: ['showTranslation', 'translationFont'],
  },
  {
    id: 'progress', label: '进度',
    keys: ['showProgress', 'showTimes', 'progressWidth', 'progressColor', 'posProgressX', 'posProgressY'],
    wide: ['progressWidth', 'progressColor'],
  },
  {
    id: 'layout', label: '布局',
    keys: ['stageWidth', 'stageHeight', 'offsetX', 'offsetY', 'align', 'shadow', 'showBackdrop', 'backdropOpacity', 'motion'],
    wide: ['align', 'shadow', 'motion'],
  },
];
const FONT_KEYS = ['titleFont', 'fontFamily', 'translationFont'];
const SETTING_KEYS = new Set(TABS.flatMap((t) => t.keys));
/* 舞台宽高用纯数字输入框（不用滑杆）；位置/整体位置用「滑杆 + 数字框」。 */
const NUMBER_ONLY_KEYS = new Set(['stageWidth', 'stageHeight']);
const PIXEL_INPUT_KEYS = new Set([
  'stageWidth', 'stageHeight',
  'offsetX', 'offsetY',
  'posTitleX', 'posTitleY', 'posArtistX', 'posArtistY',
  'posCurrentX', 'posCurrentY', 'posTranslationX', 'posTranslationY',
  'posProgressX', 'posProgressY',
]);
const POS_X_KEYS = ['posTitleX', 'posArtistX', 'posCurrentX', 'posTranslationX', 'posProgressX'];
const POS_Y_KEYS = ['posTitleY', 'posArtistY', 'posCurrentY', 'posTranslationY', 'posProgressY'];
const SIZE_KEYS = ['titleSize', 'artistSize', 'fontSize', 'translationSize', 'progressWidth'];
const POS_KEYS = [...POS_X_KEYS, ...POS_Y_KEYS];
const OFFSET_KEYS = ['offsetX', 'offsetY'];
/* 命中优先级 = 从最上层往下（DOM 中越靠后的组件画在越上层）。 */
const DRAG_COMPONENTS = [
  { name: 'progress', xKey: 'posProgressX', yKey: 'posProgressY' },
  { name: 'translation', xKey: 'posTranslationX', yKey: 'posTranslationY' },
  { name: 'current', xKey: 'posCurrentX', yKey: 'posCurrentY' },
  { name: 'artist', xKey: 'posArtistX', yKey: 'posArtistY' },
  { name: 'title', xKey: 'posTitleX', yKey: 'posTitleY' },
];
const FALLBACK_LABELS = {
  showTitle: '显示标题', showArtist: '显示歌手', showTranslation: '显示翻译',
  showProgress: '显示进度条', showTimes: '显示时间数字',
  titleFont: '标题字体', titleSize: '标题字号', titleColor: '标题颜色',
  artistSize: '歌手字号', artistColor: '歌手颜色',
  fontFamily: '歌词字体', fontSize: '歌词字号', fontWeight: '字重', textColor: '歌词颜色',
  translationFont: '翻译字体', translationSize: '翻译字号', translationColor: '翻译颜色',
  progressWidth: '进度条宽度', progressColor: '进度条颜色',
  align: '对齐方式', shadow: '文字阴影', motion: '逐句淡入',
  showBackdrop: '深色底衬', backdropOpacity: '底衬浓度',
  stageWidth: '舞台宽度', stageHeight: '舞台高度',
  offsetX: '整体 X 位置', offsetY: '整体 Y 位置',
  posTitleX: '标题 X 位置', posTitleY: '标题 Y 位置',
  posArtistX: '歌手 X 位置', posArtistY: '歌手 Y 位置',
  posCurrentX: '歌词 X 位置', posCurrentY: '歌词 Y 位置',
  posTranslationX: '翻译 X 位置', posTranslationY: '翻译 Y 位置',
  posProgressX: '进度 X 位置', posProgressY: '进度 Y 位置',
};
const ALIGN_OPTIONS = [
  { value: 'left', label: '左对齐' },
  { value: 'center', label: '居中' },
  { value: 'right', label: '右对齐' },
];

const dom = {
  preview: $('#preview'),
  screen: $('.screen'),
  statusText: $('#statusText'),
  stateDot: $('#stateDot'),
  modePill: $('#modePill'),
  frameSkin: $('#frameSkin'),
  demoBtn: $('#demoBtn'),
  autoBtn: $('#autoBtn'),
  copyBtn: $('#copyBtn'),
  copyLabel: $('#copyLabel'),
  controls: $('#controls'),
  tabs: $('#tabs'),
  saveState: $('#saveState'),
  obsUrl: $('#obsUrl'),
  trackingTip: $('#trackingTip'),
  fontTray: $('#fontTray'),
  fontChips: $('#fontChips'),
  fontFile: $('#fontFile'),
  toast: $('#toast'),
};

const app = {
  boot: null,
  skin: null,
  defs: new Map(),
  baseFontOptions: new Map(),
  customFonts: [],
  params: {},
  pending: {},
  saving: false,
  dirtyAgain: false,
  saveTimer: null,
  ws: null,
  wsRetry: null,
  state: null,
  syncing: new Map(),
  overlayUrl: '',
  activeTab: 'lyrics',
  fontTarget: null,
  fontBusy: false,
  observedViewport: null,
  drag: null,
  groupDrag: false,
};

function addEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function clampNumber(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

/* 滑杆范围：位置跟着当前舞台宽高走，整体位置可取正负一个舞台。 */
function rangeBounds(def) {
  const sw = Number(app.params.stageWidth) || 2560;
  const sh = Number(app.params.stageHeight) || 1440;
  const key = def.key;
  if (key.startsWith('pos')) return key.endsWith('Y') ? { min: 0, max: sh } : { min: 0, max: sw };
  if (key === 'offsetX') return { min: -sw, max: sw };
  if (key === 'offsetY') return { min: -sh, max: sh };
  const min = Number(def.min);
  const max = Number(def.max);
  return {
    min: Number.isFinite(min) ? min : 0,
    max: Number.isFinite(max) ? max : 100,
  };
}

/* 单个数值的默认值：位置按「当前对齐方式 + 当前舞台像素」算，字号/宽度按舞台比例算，
 * 整体位置归零，舞台宽高回到 2560×1440。这样左对齐时点 ↺ 会回到左边缘而不是屏幕中心。 */
function defaultParamValue(key) {
  const def = app.defs.get(key);
  const sw = Number(app.params.stageWidth) || 2560;
  const sh = Number(app.params.stageHeight) || 1440;
  const align = app.params.align || 'center';
  const margin = Math.round(sw * (187 / 2560));
  if (key.startsWith('pos')) {
    if (key.endsWith('Y')) {
      const base = Number(def?.default);
      return Number.isFinite(base) ? Math.round(base * (sh / 1440)) : 0;
    }
    if (align === 'left') return margin;
    if (align === 'right') return sw - margin;
    return Math.round(sw / 2);
  }
  if (key === 'offsetX' || key === 'offsetY') return 0;
  if (key === 'stageWidth' || key === 'stageHeight') {
    return Number(def?.default) || (key === 'stageWidth' ? 2560 : 1440);
  }
  if (SIZE_KEYS.includes(key)) {
    const base = Number(def?.default);
    return Number.isFinite(base) ? Math.round(base * (sw / 2560)) : base;
  }
  return def?.default;
}

function showToast(message, ms = 2400) {
  dom.toast.textContent = message;
  dom.toast.classList.add('is-show');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => dom.toast.classList.remove('is-show'), ms);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  let data = {};
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw new Error(data?.error || `请求失败（${res.status}）`);
  return data;
}

function setSaveState(kind, text) {
  dom.saveState.classList.toggle('is-saving', kind === 'saving');
  dom.saveState.classList.toggle('is-error', kind === 'error');
  dom.saveState.replaceChildren(addEl('span', 'saved__dot'), document.createTextNode(text));
}

function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      resolve(result.includes(',') ? result.slice(result.indexOf(',') + 1) : result);
    };
    reader.onerror = () => reject(new Error('读取字体文件失败'));
    reader.readAsDataURL(file);
  });
}

/* ─────────────────────────────── 控件渲染 ─────────────────────────────── */

function makeSwitchRow(def, isWide) {
  const key = def.key;
  const field = addEl('div', `field field--toggle field--${key}${isWide ? ' field--wide' : ''}`);
  const row = addEl('div', 'switch-row');
  const label = addEl('label', 'switch-label', def.label || FALLBACK_LABELS[key] || key);
  label.htmlFor = `lite-${key}`;
  const sw = document.createElement('button');
  sw.type = 'button';
  sw.id = `lite-${key}`;
  sw.className = 'switch';
  sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-label', def.label || FALLBACK_LABELS[key] || key);
  sw.setAttribute('aria-checked', String(Boolean(app.params[key])));
  sw.addEventListener('click', () => {
    const next = sw.getAttribute('aria-checked') !== 'true';
    sw.setAttribute('aria-checked', String(next));
    queueParam(key, next);
  });
  row.append(label, sw);
  field.append(row);
  app.syncing.set(key, (v) => sw.setAttribute('aria-checked', String(Boolean(v))));
  return field;
}

/* 每个数值字段标题栏上的「↺」：把该字段单独恢复为皮肤默认值（不影响其它字段）。 */
function makeFieldReset(def, labelText) {
  const b = addEl('button', 'field-reset', '↺');
  b.type = 'button';
  b.id = `reset-${def.key}`;
  b.dataset.reset = def.key;
  b.title = `恢复默认值：${labelText}（位置按当前对齐与舞台像素，字号/宽度按当前舞台比例）`;
  b.setAttribute('aria-label', `恢复默认值：${labelText}`);
  b.addEventListener('click', () => resetParamToDefault(def.key));
  return b;
}

function buildField(def, isWide) {
  const key = def.key;
  const id = `lite-${key}`;
  const labelText = def.label || FALLBACK_LABELS[key] || key;
  if (def.type === 'toggle') return makeSwitchRow(def, isWide);

  const field = addEl('div', `field field--${def.type} field--${key}${isWide ? ' field--wide' : ''}`);
  const head = addEl('div', 'field__label');
  const label = addEl('label', '', labelText);
  label.htmlFor = id;
  head.append(label);

  if (key === 'align') {
    const seg = addEl('div', 'seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', labelText);
    const options = def.options?.length ? def.options : ALIGN_OPTIONS;
    const buttons = [];
    options.forEach((opt) => {
      const b = addEl('button', 'seg__btn', opt.label);
      b.type = 'button';
      b.setAttribute('aria-pressed', String(opt.value === app.params[key]));
      b.addEventListener('click', () => {
        buttons.forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
        if (key === 'align') setAlign(opt.value);
        else queueParam(key, opt.value);
      });
      buttons.push(b);
      seg.append(b);
    });
    field.append(head, seg);
    app.syncing.set(key, (v) => buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(options[i].value === v))));
    return field;
  }

  /* 舞台宽度/高度：纯数字输入框（精确到 1px，不用滑杆）。 */
  if (def.type === 'range' && NUMBER_ONLY_KEYS.has(key)) {
    const wrap = addEl('div', 'num-wrap');
    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'num-input';
    input.id = id;
    input.setAttribute('inputmode', 'numeric');
    input.setAttribute('aria-label', labelText);
    input.min = String(def.min ?? 0);
    input.max = String(def.max ?? 99999);
    input.step = String(def.step || 1);
    input.value = String(app.params[key]);
    const unit = addEl('span', 'num-unit', def.unit || 'px');
    const commit = (raw) => {
      const n = Math.round(Number(raw));
      if (!Number.isFinite(n)) return false;
      if (n < Number(def.min) || n > Number(def.max)) return false;
      if (key === 'stageWidth' || key === 'stageHeight') applyStageSize(key, n);
      else {
        /* 先直接改预览里的 CSS 变量，手填/拖动时预览立即跟着动；随后保存并同步 OBS。 */
        previewSetParam(key, n);
        if (n !== Number(app.params[key])) queueParam(key, n);
      }
      return true;
    };
    input.addEventListener('input', () => {
      if (input.value === '' || input.value === '-') return;
      commit(input.value);
    });
    input.addEventListener('change', () => {
      let v = Math.round(Number(input.value));
      if (!Number.isFinite(v)) v = Number(app.params[key]) || Number(def.default) || 0;
      v = clampNumber(v, Number(def.min ?? 0), Number(def.max ?? 99999));
      input.value = String(v);
      if (!commit(v)) {
        if (key === 'stageWidth' || key === 'stageHeight') applyStageSize(key, v);
        else queueParam(key, v);
      }
    });
    wrap.append(input, unit);
    head.append(makeFieldReset(def, labelText));
    field.append(head, wrap);
    app.syncing.set(key, (v) => {
      if (document.activeElement === input && Number(input.value) === Number(v)) return;
      input.value = String(v);
    });
    return field;
  }

  if (def.type === 'range') {
    const bounds = rangeBounds(def);
    const valueEl = addEl('span', 'field__value', `${app.params[key]}${def.unit || ''}`);
    const meta = addEl('span', 'field__meta');
    meta.append(valueEl, makeFieldReset(def, labelText));
    head.append(meta);
    const input = document.createElement('input');
    input.type = 'range';
    input.id = id;
    input.min = String(bounds.min);
    input.max = String(bounds.max);
    input.step = String(def.step || 1);
    input.value = String(app.params[key]);
    input.setAttribute('aria-label', labelText);
    const paint = (v) => {
      const min = Number(input.min);
      const max = Number(input.max);
      const pct = max > min ? ((Number(v) - min) / (max - min)) * 100 : 0;
      input.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct))}%`);
    };
    paint(app.params[key]);
    const wrap = addEl('div', 'range-wrap');
    const numWrap = addEl('span', 'range-num');
    const numInput = document.createElement('input');
    numInput.type = 'number';
    numInput.className = 'range-num__input';
    numInput.id = `${id}-num`;
    numInput.setAttribute('inputmode', 'numeric');
    numInput.setAttribute('aria-label', `${labelText}（可直接输入）`);
    numInput.min = String(bounds.min);
    numInput.max = String(bounds.max);
    numInput.step = String(def.step || 1);
    numInput.value = String(app.params[key]);
    const unit = addEl('span', 'range-num__unit', def.unit || '');
    const applyValue = (raw) => {
      const n = Math.round(Number(raw));
      const min = Number(input.min);
      const max = Number(input.max);
      if (!Number.isFinite(n) || n < min || n > max) return false;
      input.value = String(n);
      paint(n);
      valueEl.textContent = `${n}${def.unit || ''}`;
      if (document.activeElement !== numInput || Number(numInput.value) !== n) numInput.value = String(n);
      /* 预览立即生效（拖动滑杆/手填数字都无需等保存往返） */
      previewSetParam(key, n);
      if (n !== Number(app.params[key])) queueParam(key, n);
      return true;
    };
    input.addEventListener('input', () => { applyValue(input.value); });
    numInput.addEventListener('input', () => {
      if (numInput.value === '' || numInput.value === '-') return;
      applyValue(numInput.value);
    });
    numInput.addEventListener('change', () => {
      let v = Math.round(Number(numInput.value));
      if (!Number.isFinite(v)) v = Number(app.params[key]) || defaultParamValue(key) || 0;
      v = clampNumber(v, Number(input.min), Number(input.max));
      numInput.value = String(v);
      applyValue(v);
    });
    wrap.append(input, numWrap);
    numWrap.append(numInput, unit);
    field.append(head, wrap);
    app.syncing.set(key, (v) => {
      input.value = String(v);
      paint(v);
      valueEl.textContent = `${v}${def.unit || ''}`;
      if (document.activeElement !== numInput || Number(numInput.value) !== Number(v)) numInput.value = String(v);
    });
    return field;
  }

  if (def.type === 'color') {
    const wrap = addEl('div', 'color-wrap');
    const input = document.createElement('input');
    input.type = 'color';
    input.id = id;
    const init = /^#[0-9a-fA-F]{6}$/.test(String(app.params[key])) ? String(app.params[key]).toLowerCase() : '#ffffff';
    input.value = init;
    input.setAttribute('aria-label', `${labelText} 颜色选择器`);
    const hex = addEl('span', 'color-wrap__hex', init.toUpperCase());
    input.addEventListener('input', () => {
      hex.textContent = input.value.toUpperCase();
      previewSetParam(key, input.value);
      queueParam(key, input.value);
    });
    wrap.append(input, hex);
    head.append(makeFieldReset(def, labelText));
    field.append(head, wrap);
    app.syncing.set(key, (v) => {
      const val = /^#[0-9a-fA-F]{6}$/.test(String(v)) ? String(v).toLowerCase() : '#ffffff';
      input.value = val;
      hex.textContent = val.toUpperCase();
    });
    return field;
  }

  if (Array.isArray(def.options) && def.options.length) {
    const wrap = addEl('div', 'select-wrap');
    const select = document.createElement('select');
    select.id = id;
    select.setAttribute('aria-label', labelText);
    def.options.forEach((opt) => {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      if (opt.value === app.params[key]) o.selected = true;
      select.append(o);
    });
    select.addEventListener('change', () => queueParam(key, select.value));
    wrap.append(select);
    if (def.type === 'font') {
      const fontRow = addEl('div', 'font-row');
      const addBtn = addEl('button', 'font-add', '＋ 字体');
      addBtn.type = 'button';
      addBtn.dataset.fontKey = key;
      addBtn.title = '添加本地字体文件（TTF / OTF / WOFF / WOFF2）';
      addBtn.setAttribute('aria-label', `为${labelText}添加本地字体`);
      addBtn.addEventListener('click', () => {
        app.fontTarget = key;
        dom.fontFile.click();
      });
      fontRow.append(wrap, addBtn);
      field.append(head, fontRow);
    } else {
      field.append(head, wrap);
    }
    app.syncing.set(key, (v) => { select.value = String(v); });
    return field;
  }

  return field;
}

function renderControls() {
  dom.controls.replaceChildren();
  app.syncing.clear();
  for (const tab of TABS) {
    const panel = addEl('div', 'tab-panel');
    panel.dataset.tab = tab.id;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-label', tab.label);
    panel.hidden = tab.id !== app.activeTab;
    for (const key of tab.keys) {
      const def = app.defs.get(key);
      if (!def) continue;
      const isWide = tab.wide.includes(key);
      panel.append(buildField(def, isWide));
    }
    dom.controls.append(panel);
  }
  decorateLayoutPanel();
  renderStageHint();
  applyTabVisibility();
}

function applyTabVisibility() {
  dom.tabs.querySelectorAll('.tabs__btn').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === app.activeTab));
  });
  dom.controls.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.hidden = panel.dataset.tab !== app.activeTab;
  });
}

function setActiveTab(id) {
  if (!TABS.some((t) => t.id === id)) return;
  app.activeTab = id;
  applyTabVisibility();
}

function syncControls() {
  for (const [key, fn] of app.syncing) {
    if (app.params[key] !== undefined) fn(app.params[key]);
  }
  refreshDynamicRanges();
}

/* 舞台宽高变化后，位置/整体位置的滑杆范围（0..舞台宽高、正负一个舞台）跟着更新。 */
function refreshDynamicRanges() {
  for (const key of [...POS_X_KEYS, ...POS_Y_KEYS, ...OFFSET_KEYS]) {
    const def = app.defs.get(key);
    if (!def) continue;
    const slider = document.getElementById(`lite-${key}`);
    const num = document.getElementById(`lite-${key}-num`);
    const b = rangeBounds(def);
    if (slider && slider.type === 'range') {
      slider.min = String(b.min);
      slider.max = String(b.max);
      const v = Number(app.params[key]);
      if (Number.isFinite(v)) {
        const pct = b.max > b.min ? ((v - b.min) / (b.max - b.min)) * 100 : 0;
        slider.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct))}%`);
      }
    }
    if (num) {
      num.min = String(b.min);
      num.max = String(b.max);
    }
  }
}

/* ─────────────────────────────── 舞台像素与位置 ─────────────────────────────── */

function renderStageHint() {
  const sw = Number(app.params.stageWidth) || 2560;
  const sh = Number(app.params.stageHeight) || 1440;
  const readout = document.getElementById('stageSizeReadout');
  if (readout) readout.textContent = `${sw} × ${sh}`;
  const inline = document.getElementById('tipStagePx');
  if (inline) inline.textContent = `${sw}×${sh}`;
  const el = document.getElementById('stageObserved');
  if (!el) return;
  el.classList.remove('is-ok', 'is-warn');
  const vp = app.observedViewport;
  if (!vp || !vp.width || !vp.height) {
    el.textContent = 'OBS 叠加页实际像素：还没收到上报。在 OBS 里右键「LyricStage 歌词」→ 刷新（或重开浏览器源）即可；极简页里的预览不计入。';
    return;
  }
  if (Number(vp.width) === sw && Number(vp.height) === sh) {
    el.classList.add('is-ok');
    el.textContent = `OBS 叠加页实际像素：${vp.width} × ${vp.height} ✓ 与舞台一致，1 像素就是 OBS 里的 1 像素。`;
  } else {
    el.classList.add('is-warn');
    el.textContent = `OBS 叠加页实际像素：${vp.width} × ${vp.height}，与舞台 ${sw} × ${sh} 不一致。现在会自动等比缩放，位置比例不变；建议把 OBS 浏览器源的宽度/高度改成 ${sw}×${sh}（或把这里改成 ${vp.width}×${vp.height}）。`;
  }
}

function scaleParam(key, ratio) {
  const def = app.defs.get(key);
  if (!def) return;
  const cur = Number(app.params[key]);
  if (!Number.isFinite(cur) || !Number.isFinite(ratio) || ratio <= 0) return;
  const next = clampNumber(Math.round(cur * ratio), Number(def.min ?? 0), Number(def.max ?? 99999));
  if (next !== cur) queueParam(key, next);
}

/* 直接把参数写进预览 iframe 的 CSS 变量：拖动、拉滑杆、手填数字时预览立即变化，
 * 不用等 130ms 保存 + WS 往返（同值随后到达也不会闪）。 */
function previewSetParam(key, value) {
  const p = previewDoc();
  if (!p) return;
  const def = app.defs.get(key);
  let css;
  if (typeof value === 'number') {
    css = `${value}${def && def.type === 'range' && def.cssUnit ? def.cssUnit : ''}`;
  } else {
    css = String(value);
  }
  try {
    p.doc.documentElement.style.setProperty(`--${key}`, css);
    p.doc.documentElement.style.setProperty(`--${key.toLowerCase()}`, css);
  } catch { /* ignore */ }
}

function applyStageSize(key, value) {
  const def = app.defs.get(key);
  if (!def) return;
  const v = Math.round(clampNumber(Number(value), Number(def.min ?? 0), Number(def.max ?? 99999)));
  const prev = Number(app.params[key]) || Number(def.default) || 0;
  if (!Number.isFinite(v) || v === prev || v <= 0) return;
  const ratio = v / prev;
  if (key === 'stageWidth') {
    /* 改宽度：所有字号/宽度与 X 坐标按比例缩放，保持画面比例。 */
    for (const k of [...SIZE_KEYS, ...POS_X_KEYS, 'offsetX']) scaleParam(k, ratio);
  } else {
    /* 改高度：Y 坐标按比例缩放。 */
    for (const k of [...POS_Y_KEYS, 'offsetY']) scaleParam(k, ratio);
  }
  queueParam(key, v);
  syncControls();
  renderStageHint();
}

function applyStagePreset(width, height) {
  const defW = app.defs.get('stageWidth');
  const defH = app.defs.get('stageHeight');
  if (!defW || !defH) return;
  const prevW = Number(app.params.stageWidth) || Number(defW.default) || 2560;
  const prevH = Number(app.params.stageHeight) || Number(defH.default) || 1440;
  const rx = width / prevW;
  const ry = height / prevH;
  for (const k of SIZE_KEYS) scaleParam(k, rx);
  for (const k of POS_X_KEYS) scaleParam(k, rx);
  for (const k of POS_Y_KEYS) scaleParam(k, ry);
  scaleParam('offsetX', rx);
  scaleParam('offsetY', ry);
  queueParam('stageWidth', width);
  queueParam('stageHeight', height);
  syncControls();
  renderStageHint();
  showToast(`舞台像素已设为 ${width}×${height}，字号与位置已等比缩放`);
}

function resetPositions() {
  for (const key of [...POS_KEYS, ...OFFSET_KEYS]) {
    const def = app.defs.get(key);
    if (!def) continue;
    /* 位置按当前对齐方式还原（左对齐→左边缘，居中→中心，右对齐→右边缘），整体位置归零。 */
    const v = defaultParamValue(key);
    previewSetParam(key, v);
    queueParam(key, v);
  }
  syncControls();
  showToast('位置已按当前对齐方式恢复默认');
}

function resetParamToDefault(key) {
  const def = app.defs.get(key);
  if (!def) return;
  const v = defaultParamValue(key);
  if (key === 'stageWidth' || key === 'stageHeight') {
    if (Number(app.params[key]) !== Number(v)) {
      applyStageSize(key, v);
    } else {
      syncControls();
      renderStageHint();
    }
  } else {
    previewSetParam(key, v);
    if (String(app.params[key]) !== String(v)) queueParam(key, v);
    syncControls();
    renderStageHint();
  }
  showToast(`${def.label || key} 已恢复默认：${v}${def.unit || ''}`);
}

/* 切换对齐方式时，X 的基准从「中心/左边缘/右边缘」之一换成另一个；
 * 按组件当前宽度自动换算 X，保持组件视觉位置不跳。 */
function measureSlotStageWidth(map, name) {
  const el = map.doc.querySelector(`.pure__slot[data-ls-comp="${name}"]`);
  if (!el) return 0;
  const inner = el.firstElementChild;
  let innerWasHidden = false;
  let savedInnerDisplay = '';
  try {
    if (inner && map.win.getComputedStyle(inner).display === 'none') {
      savedInnerDisplay = inner.style.display;
      inner.style.display = 'block';
      innerWasHidden = true;
    }
    const r = el.getBoundingClientRect();
    const sr = map.stage.getBoundingClientRect();
    if (!sr.width) return 0;
    return (r.width / sr.width) * map.sw;
  } catch {
    return 0;
  } finally {
    if (innerWasHidden) inner.style.display = savedInnerDisplay;
  }
}

function setAlign(nextAlign) {
  const prevAlign = app.params.align || 'center';
  if (nextAlign === prevAlign) return;
  const map = stageMapping();
  const anchorOffset = (align, w) => (align === 'left' ? 0 : align === 'right' ? w : w / 2);
  const pairs = [
    ['title', 'posTitleX'],
    ['artist', 'posArtistX'],
    ['current', 'posCurrentX'],
    ['translation', 'posTranslationX'],
    ['progress', 'posProgressX'],
  ];
  if (map) {
    for (const [name, xKey] of pairs) {
      const def = app.defs.get(xKey);
      if (!def) continue;
      const w = measureSlotStageWidth(map, name);
      if (!w) continue;
      const cur = Number(app.params[xKey]);
      if (!Number.isFinite(cur)) continue;
      const next = Math.round(clampNumber(
        cur + anchorOffset(nextAlign, w) - anchorOffset(prevAlign, w),
        Number(def.min ?? 0),
        Number(def.max ?? 99999),
      ));
      queueParam(xKey, next);
    }
  }
  queueParam('align', nextAlign);
  syncControls();
}

function decorateLayoutPanel() {
  const panel = dom.controls.querySelector('.tab-panel[data-tab="layout"]');
  if (!panel) return;

  const posNote = addEl('p', 'field-note field--wide');
  posNote.append(
    addEl('b', '', '怎么调位置：'),
    document.createTextNode(' 左侧预览里直接拖动组件，或者在各组件标签里填 X / Y。X 的基准跟随「文字对齐」：居中 = 组件中心，左对齐 = 左边缘，右对齐 = 右边缘；Y = 组件底边（从舞台顶部往下量）。单位都是舞台像素。「整体 X / Y 位置」是在所有组件之上统一叠加的偏移；打开下面「整体拖动」后，在预览里拖任意位置即可整组移动。'),
  );

  const note = addEl('div', 'stage-note');
  note.id = 'stageNote';
  const head = addEl('div', 'stage-note__head');
  const readout = addEl('span', 'stage-note__value', '');
  readout.id = 'stageSizeReadout';
  head.append(addEl('b', '', '舞台像素 ↔ OBS 浏览器源'), readout);
  const desc = addEl('p', '', 'OBS 浏览器源 → 属性 → 宽度 / 高度，请填成和这里一样。这样组件坐标就是 OBS 里的真实像素；如果不一致，叠加页会自动等比缩放，位置比例不变。');
  const observed = addEl('p', '');
  observed.id = 'stageObserved';
  const actions = addEl('div', 'stage-note__actions');
  const presets = addEl('div', 'stage-presets');
  for (const [label, w, h] of [['1920×1080', 1920, 1080], ['2560×1440', 2560, 1440], ['3840×2160', 3840, 2160]]) {
    const b = addEl('button', 'preset-btn', label);
    b.type = 'button';
    b.id = `stagePreset${w}`;
    b.dataset.w = String(w);
    b.dataset.h = String(h);
    b.title = `按 16:9 缩放到 ${label}（字号与位置等比缩放）`;
    b.addEventListener('click', () => applyStagePreset(w, h));
    presets.append(b);
  }
  const reset = addEl('button', 'reset-btn', '恢复默认位置');
  reset.type = 'button';
  reset.id = 'resetPositionsBtn';
  reset.addEventListener('click', resetPositions);
  actions.append(presets, reset);
  note.append(head, desc, observed, actions);

  panel.append(posNote, note);

  /* 「整体拖动」开关：直接插在整体 X / Y 两个输入框下面，方便找到。 */
  const offsetYField = panel.querySelector('.field--offsetY');
  if (offsetYField) {
    const row = addEl('div', 'field field--toggle field--wide group-drag-field');
    const switchRow = addEl('div', 'switch-row');
    const label = addEl('label', 'switch-label', '整体拖动（在预览里拖任意位置，所有组件一起动）');
    label.htmlFor = 'groupDragBtn';
    const sw = addEl('button', 'switch');
    sw.type = 'button';
    sw.id = 'groupDragBtn';
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-label', '在预览里整体拖动所有组件');
    sw.setAttribute('aria-checked', 'false');
    sw.addEventListener('click', () => {
      app.groupDrag = !app.groupDrag;
      sw.setAttribute('aria-checked', String(app.groupDrag));
      const p = previewDoc();
      if (p) setEditHighlight(p.doc, app.groupDrag ? '__all__' : null, null);
      showToast(app.groupDrag ? '整体拖动已开启：在预览里拖任意位置，所有组件一起移动' : '整体拖动已关闭：拖动单个组件');
    });
    switchRow.append(label, sw);
    row.append(switchRow);
    offsetYField.insertAdjacentElement('afterend', row);
  }
}

/* ─────────────────────────────── 自定义字体 ─────────────────────────────── */

function customFontOptions() {
  return app.customFonts.map((f) => ({ label: `${f.name}（自定义）`, value: f.value }));
}

function applyCustomFontOptions() {
  for (const [key, def] of app.defs) {
    if (def.type !== 'font') continue;
    def.options = [...(app.baseFontOptions.get(key) || []), ...customFontOptions()];
  }
}

function renderFontTray() {
  dom.fontTray.hidden = !app.customFonts.length;
  dom.fontChips.replaceChildren();
  for (const f of app.customFonts) {
    const chip = addEl('span', 'font-chip');
    chip.append(addEl('span', 'font-chip__name', f.name));
    const rm = addEl('button', 'font-chip__remove', '×');
    rm.type = 'button';
    rm.title = `删除字体「${f.name}」`;
    rm.setAttribute('aria-label', `删除自定义字体 ${f.name}`);
    rm.addEventListener('click', () => removeFont(f));
    chip.append(rm);
    dom.fontChips.append(chip);
  }
}

function refreshFontState(fonts) {
  app.customFonts = Array.isArray(fonts) ? fonts : [];
  applyCustomFontOptions();
  renderFontTray();
  renderControls();
  syncControls();
}

async function handleFontFile(file) {
  if (!file || app.fontBusy) return;
  // 从「＋ 字体」进入时会带上目标组件；若直接选择了字体文件，默认应用到歌词字体。
  const targetKey = app.fontTarget && app.defs.has(app.fontTarget) ? app.fontTarget : (app.defs.has('fontFamily') ? 'fontFamily' : null);
  app.fontBusy = true;
  dom.fontFile.disabled = true;
  setSaveState('saving', '正在读取字体…');
  try {
    if (file.size > 15 * 1024 * 1024) throw new Error('字体文件过大（上限 15 MB）');
    const b64 = await readFileBase64(file);
    const res = await api('/api/fonts', { method: 'POST', body: { filename: file.name, dataBase64: b64 } });
    refreshFontState(res.fonts);
    const newValue = res.font?.value;
    if (targetKey && newValue) {
      queueParam(targetKey, newValue);
      setSaveState('saving', '字体已添加，正在应用…');
    } else {
      setSaveState('saved', '字体已添加');
    }
    showToast(`已添加字体「${res.font?.name || file.name}」${targetKey ? '并应用到当前组件' : ''}`, 3200);
  } catch (err) {
    setSaveState('error', '字体添加失败');
    showToast(err.message || '字体添加失败', 3600);
  } finally {
    app.fontBusy = false;
    dom.fontFile.disabled = false;
    dom.fontFile.value = '';
  }
}

async function removeFont(font) {
  if (app.fontBusy) return;
  app.fontBusy = true;
  try {
    await api(`/api/fonts/${encodeURIComponent(font.id)}`, { method: 'DELETE' });
    const fresh = await api('/api/bootstrap');
    const skin = fresh.skins.find((s) => s.id === app.skin.id);
    if (skin) {
      app.params = { ...(skin.settings.params || {}) };
      for (const k of Object.keys(app.pending)) {
        if (!(k in (skin.settings.params || {}))) delete app.pending[k];
      }
    }
    refreshFontState(fresh.fonts || []);
    setSaveState('saved', '自动保存');
    showToast(`已删除字体「${font.name}」`, 2600);
  } catch (err) {
    showToast(err.message || '删除字体失败', 3200);
  } finally {
    app.fontBusy = false;
  }
}

dom.fontFile.addEventListener('change', () => {
  const file = dom.fontFile.files?.[0];
  if (file) handleFontFile(file);
  else dom.fontFile.value = '';
});

dom.tabs.addEventListener('click', (event) => {
  const btn = event.target.closest('.tabs__btn');
  if (btn) setActiveTab(btn.dataset.tab);
});

/* ─────────────────────────────── 参数保存 ─────────────────────────────── */

function queueParam(key, value) {
  app.params[key] = value;
  app.pending[key] = value;
  setSaveState('saving', '保存中…');
  clearTimeout(app.saveTimer);
  app.saveTimer = setTimeout(flushParams, 130);
}

async function flushParams() {
  if (!Object.keys(app.pending).length) return;
  if (app.saving) {
    app.dirtyAgain = true;
    return;
  }
  const patch = { ...app.pending };
  app.pending = {};
  app.saving = true;
  setSaveState('saving', '保存中…');
  try {
    const res = await api('/api/skin/params', {
      method: 'PATCH',
      body: { id: app.skin.id, params: patch },
    });
    if (res?.settings?.params) app.params = { ...app.params, ...res.settings.params };
    setSaveState('saved', '已保存');
  } catch (err) {
    setSaveState('error', '保存失败');
    showToast(err.message || '保存失败，请稍后重试');
    try {
      const fresh = await api('/api/bootstrap');
      const skin = fresh.skins.find((s) => s.id === app.skin.id);
      if (skin) {
        app.skin = skin;
        app.params = { ...skin.settings.params };
        refreshFontState(fresh.fonts || []);
      }
    } catch { /* ignore */ }
  } finally {
    app.saving = false;
    if (Object.keys(app.pending).length || app.dirtyAgain) {
      app.dirtyAgain = false;
      flushParams();
    }
  }
}

/* ─────────────────────────────── 状态与操作 ─────────────────────────────── */

function renderTrackingTip(s, track) {
  const ps = s.nowPlaying?.positionSource || 'none';
  if (!track || s.sourceMode !== 'auto' || ps !== 'window') {
    dom.trackingTip.hidden = true;
    return;
  }
  dom.trackingTip.hidden = false;
  dom.trackingTip.replaceChildren(
    addEl('b', '', '进度为估算：'),
    document.createTextNode(' 暂时读不到当前播放器的真实进度，暂停或拖动可能不会被感知；切歌或重新播放后会再次尝试读取。'),
  );
}

function renderState(s) {
  if (!s) return;
  app.state = s;
  const np = s.nowPlaying || {};
  const track = np.track || null;
  const extra = [];
  let text;
  if (track) {
    text = `${track.title || '未知歌曲'}${track.artist && track.artist !== '未知歌手' ? ` — ${track.artist}` : ''}`;
    if (s.sourceMode === 'stage') extra.push('演示');
    else if (s.sourceMode === 'external') extra.push('外部推流');
    else if (np.positionSource === 'window') extra.push('窗口兜底 · 进度估算');
    else if (np.positionSource === 'netease-memory') extra.push('网易云真实进度');
    else if (s.sourceMode === 'auto') extra.push('自动捕获');
    if (s.lyrics?.instrumental) extra.push('纯音乐');
    else if (s.lyrics?.status === 'loading') extra.push('匹配歌词中');
    else if (s.lyrics?.status === 'missing' || s.lyrics?.status === 'error') extra.push('未找到歌词');
    if (extra.length) text += ` · ${extra.join(' · ')}`;
  } else if (s.sourceMode === 'auto') {
    text = '等待音乐播放 — 网易云等播放器开始播放后，歌词会自动出现';
  } else {
    text = '还没有正在播放的歌曲';
  }
  dom.statusText.textContent = text;
  dom.stateDot.classList.toggle('is-live', Boolean(track));
  dom.modePill.textContent = s.sourceMode === 'stage' ? '演示中' : s.sourceMode === 'external' ? '外部推流' : '自动捕获';
  renderTrackingTip(s, track);

  const inStage = s.sourceMode === 'stage';
  const playing = np.status === 'playing';
  dom.demoBtn.dataset.action = inStage ? 'toggle' : 'demo';
  dom.demoBtn.textContent = inStage ? (playing ? '暂停演示' : '继续播放') : '播放演示';
  dom.demoBtn.disabled = false;
  dom.autoBtn.hidden = s.sourceMode === 'auto';
}

async function refreshState() {
  const res = await api('/api/state');
  if (res.overlay) {
    app.observedViewport = res.overlay.viewport || null;
    renderStageHint();
  }
  renderState(res.state);
}

dom.demoBtn.addEventListener('click', async () => {
  dom.demoBtn.disabled = true;
  try {
    let res;
    if (dom.demoBtn.dataset.action === 'toggle') {
      res = await api('/api/stage/toggle', { method: 'POST', body: {} });
    } else {
      res = await api('/api/stage/play', { method: 'POST', body: { demo: 'starlight' } });
    }
    if (res?.state) renderState(res.state);
  } catch (err) {
    showToast(err.message || '操作失败');
  } finally {
    dom.demoBtn.disabled = false;
  }
});

dom.autoBtn.addEventListener('click', async () => {
  dom.autoBtn.disabled = true;
  try {
    const res = await api('/api/source/mode', { method: 'POST', body: { mode: 'auto' } });
    if (res?.state) renderState(res.state);
  } catch (err) {
    showToast(err.message || '切换失败');
  } finally {
    dom.autoBtn.disabled = false;
  }
});

async function copyOverlayUrl() {
  const url = app.overlayUrl || `${location.origin}/overlay`;
  let ok = false;
  try {
    await navigator.clipboard.writeText(url);
    ok = true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch { ok = false; }
  }
  if (ok) {
    dom.copyBtn.classList.add('is-copied');
    dom.copyLabel.textContent = '已复制，去 OBS 粘贴';
    clearTimeout(copyOverlayUrl.timer);
    copyOverlayUrl.timer = setTimeout(() => {
      dom.copyBtn.classList.remove('is-copied');
      dom.copyLabel.textContent = '复制 OBS 地址';
    }, 1800);
    showToast('OBS 叠加地址已复制');
  } else {
    showToast('复制失败，请手动复制：' + url, 4200);
  }
}
dom.copyBtn.addEventListener('click', copyOverlayUrl);

/* ─────────────────────────────── 预览拖动定位 ───────────────────────────────
 * 预览 iframe 保持 pointer-events:none（不抢页面滚动）；在它上层的 .screen 上
 * 监听指针，用 iframe 内 #ls-stage 与各组件的 getBoundingClientRect 换算到舞台像素。
 * 拖动时先直接改 iframe 的 CSS 变量即时反馈，松手后再一次性保存 X / Y。 */

function previewDoc() {
  try {
    const doc = dom.preview.contentDocument;
    const win = dom.preview.contentWindow;
    if (!doc || !win || !doc.documentElement) return null;
    const stage = doc.getElementById('ls-stage');
    if (!stage) return null;
    return { doc, win, stage };
  } catch {
    return null;
  }
}

function stageMapping() {
  const p = previewDoc();
  if (!p) return null;
  const { doc, win, stage } = p;
  const frameRect = dom.preview.getBoundingClientRect();
  if (frameRect.width < 2 || frameRect.height < 2) return null;
  const sr = stage.getBoundingClientRect();
  if (sr.width < 2 || sr.height < 2) return null;
  const iw = win.innerWidth || 1;
  const ih = win.innerHeight || 1;
  const kx = frameRect.width / iw;
  const ky = frameRect.height / ih;
  let sw = Number(app.params.stageWidth) || 0;
  let sh = Number(app.params.stageHeight) || 0;
  try {
    const cs = win.getComputedStyle(doc.documentElement);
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

function hitComponent(clientX, clientY, map) {
  for (const comp of DRAG_COMPONENTS) {
    const el = map.doc.querySelector(`.pure__slot[data-ls-comp="${comp.name}"]`);
    if (!el) continue;
    let cs;
    try { cs = map.win.getComputedStyle(el); } catch { continue; }
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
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

function ensureEditStyle(doc) {
  if (doc.getElementById('ls-lite-edit-style')) return;
  const st = doc.createElement('style');
  st.id = 'ls-lite-edit-style';
  st.textContent = [
    '.pure__slot { outline: 2px dashed transparent; outline-offset: 10px; border-radius: 4px; transition: outline-color .15s ease; }',
    '.pure__slot.is-edit-hover { outline-color: rgba(201, 242, 95, 0.62); }',
    '.pure__slot.is-edit-active { outline-color: #c9f25f; outline-style: solid; }',
  ].join('\n');
  (doc.head || doc.documentElement).appendChild(st);
}

function setEditHighlight(doc, activeName, hoverName) {
  if (!doc) return;
  ensureEditStyle(doc);
  doc.querySelectorAll('.pure__slot').forEach((el) => {
    const name = el.getAttribute('data-ls-comp');
    const active = activeName === '__all__' || (Boolean(activeName) && name === activeName);
    const hover = hoverName === '__all__' || (Boolean(hoverName) && name === hoverName);
    el.classList.toggle('is-edit-active', active);
    el.classList.toggle('is-edit-hover', hover && !active);
  });
}

function applyPreviewPosition(doc, comp, x, y) {
  app.params[comp.xKey] = x;
  app.params[comp.yKey] = y;
  sendPreviewParams({ [comp.xKey]: x, [comp.yKey]: y });
  try {
    const style = doc.documentElement.style;
    style.setProperty(`--${comp.xKey}`, `${x}px`);
    style.setProperty(`--${comp.xKey.toLowerCase()}`, `${x}px`);
    style.setProperty(`--${comp.yKey}`, `${y}px`);
    style.setProperty(`--${comp.yKey.toLowerCase()}`, `${y}px`);
  } catch { /* ignore */ }
  const ix = document.getElementById(`lite-${comp.xKey}`);
  const iy = document.getElementById(`lite-${comp.yKey}`);
  if (app.syncing.get(comp.xKey)) app.syncing.get(comp.xKey)(x);
  else if (ix) ix.value = String(x);
  if (app.syncing.get(comp.yKey)) app.syncing.get(comp.yKey)(y);
  else if (iy) iy.value = String(y);
}

function applyPreviewOffset(doc, x, y) {
  app.params.offsetX = x;
  app.params.offsetY = y;
  sendPreviewParams({ offsetX: x, offsetY: y });
  try {
    const style = doc.documentElement.style;
    style.setProperty('--offsetX', `${x}px`);
    style.setProperty('--offsetx', `${x}px`);
    style.setProperty('--offsetY', `${y}px`);
    style.setProperty('--offsety', `${y}px`);
  } catch { /* ignore */ }
  const ix = document.getElementById('lite-offsetX');
  const iy = document.getElementById('lite-offsetY');
  if (app.syncing.get('offsetX')) app.syncing.get('offsetX')(x);
  else if (ix) ix.value = String(x);
  if (app.syncing.get('offsetY')) app.syncing.get('offsetY')(y);
  else if (iy) iy.value = String(y);
}

/* 通过 WS 让 OBS 里的叠加页也实时跟随拖动（临时预览，不落盘）。 */
function sendPreviewParams(params) {
  try {
    if (app.ws && app.ws.readyState === 1 && app.skin) {
      app.ws.send(JSON.stringify({ type: 'preview-params', skinId: app.skin.id, params }));
    }
  } catch { /* ignore */ }
}

function finishPreviewDrag(e, canceled = false) {
  const d = app.drag;
  if (!d || (e && e.pointerId !== undefined && e.pointerId !== d.pointerId)) return;
  app.drag = null;
  dom.screen.classList.remove('is-dragging');
  document.body.classList.remove('is-dragging-component');
  try { dom.screen.releasePointerCapture(d.pointerId); } catch { /* ignore */ }
  setEditHighlight(d.map.doc, null, null);
  dom.screen.style.cursor = '';
  if (d.mode === 'group') {
    if (canceled) {
      if (d.moved) applyPreviewOffset(d.map.doc, d.startX, d.startY);
      return;
    }
    if (!d.moved) return;
    queueParam('offsetX', d.lastX);
    queueParam('offsetY', d.lastY);
    return;
  }
  if (canceled) {
    if (d.moved) applyPreviewPosition(d.map.doc, d.comp, d.startX, d.startY);
    return;
  }
  if (!d.moved) return;
  queueParam(d.comp.xKey, d.lastX);
  queueParam(d.comp.yKey, d.lastY);
}

function onPreviewPointerDown(e) {
  if (e.button !== 0 || app.drag) return;
  const map = stageMapping();
  if (!map) return;
  const pt = map.toStage(e.clientX, e.clientY);
  if (!pt.inside) return;
  if (app.groupDrag) {
    const ox = Number(app.params.offsetX) || 0;
    const oy = Number(app.params.offsetY) || 0;
    e.preventDefault();
    app.drag = {
      mode: 'group', map,
      pointerId: e.pointerId,
      startPt: { x: pt.x, y: pt.y },
      startX: ox, startY: oy,
      lastX: Math.round(ox), lastY: Math.round(oy),
      moved: false,
    };
    try { dom.screen.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    dom.screen.classList.add('is-dragging');
    document.body.classList.add('is-dragging-component');
    setEditHighlight(map.doc, '__all__', null);
    return;
  }
  const comp = hitComponent(e.clientX, e.clientY, map);
  if (!comp) return;
  const x0 = Number(app.params[comp.xKey]);
  const y0 = Number(app.params[comp.yKey]);
  if (!Number.isFinite(x0) || !Number.isFinite(y0)) return;
  e.preventDefault();
  app.drag = {
    mode: 'slot', comp, map,
    pointerId: e.pointerId,
    offsetX: pt.x - x0,
    offsetY: pt.y - y0,
    startX: x0, startY: y0,
    lastX: Math.round(x0), lastY: Math.round(y0),
    moved: false,
  };
  try { dom.screen.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  dom.screen.classList.add('is-dragging');
  document.body.classList.add('is-dragging-component');
  setEditHighlight(map.doc, comp.name, null);
}

function onPreviewPointerMove(e) {
  if (app.drag) {
    const d = app.drag;
    if (e.pointerId !== d.pointerId) return;
    const pt = d.map.toStage(e.clientX, e.clientY);
    if (d.mode === 'group') {
      const nx = Math.round(clampNumber(d.startX + pt.x - d.startPt.x, -d.map.sw, d.map.sw));
      const ny = Math.round(clampNumber(d.startY + pt.y - d.startPt.y, -d.map.sh, d.map.sh));
      if (nx === d.lastX && ny === d.lastY) return;
      d.lastX = nx;
      d.lastY = ny;
      d.moved = true;
      applyPreviewOffset(d.map.doc, nx, ny);
      setSaveState('saving', '保存中…');
      return;
    }
    const nx = Math.round(clampNumber(pt.x - d.offsetX, 0, d.map.sw));
    const ny = Math.round(clampNumber(pt.y - d.offsetY, 0, d.map.sh));
    if (nx === d.lastX && ny === d.lastY) return;
    d.lastX = nx;
    d.lastY = ny;
    d.moved = true;
    applyPreviewPosition(d.map.doc, d.comp, nx, ny);
    setSaveState('saving', '保存中…');
    return;
  }
  const map = stageMapping();
  if (!map) {
    dom.screen.style.cursor = '';
    return;
  }
  const pt = map.toStage(e.clientX, e.clientY);
  if (app.groupDrag) {
    dom.screen.style.cursor = pt.inside ? 'move' : '';
    setEditHighlight(map.doc, null, pt.inside ? '__all__' : null);
    return;
  }
  const comp = pt.inside ? hitComponent(e.clientX, e.clientY, map) : null;
  dom.screen.style.cursor = comp ? 'grab' : '';
  setEditHighlight(map.doc, null, comp ? comp.name : null);
}

if (dom.screen) {
  dom.screen.addEventListener('pointerdown', onPreviewPointerDown);
  dom.screen.addEventListener('pointermove', onPreviewPointerMove);
  dom.screen.addEventListener('pointerup', (e) => finishPreviewDrag(e, false));
  dom.screen.addEventListener('pointercancel', (e) => finishPreviewDrag(e, true));
  dom.screen.addEventListener('pointerleave', () => {
    if (app.drag) return;
    dom.screen.style.cursor = '';
    const p = previewDoc();
    if (p) setEditHighlight(p.doc, null, null);
  });
  window.addEventListener('blur', () => {
    if (app.drag) finishPreviewDrag(null, true);
  });
}

/* ─────────────────────────────── WebSocket ─────────────────────────────── */

function connectWs() {
  try {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws?role=admin`);
    app.ws = ws;
    ws.addEventListener('open', () => {
      if (!app.saving && !Object.keys(app.pending).length) setSaveState('saved', '自动保存');
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'state' && msg.state) {
        renderState(msg.state);
        if (msg.overlay) {
          app.observedViewport = msg.overlay.viewport || null;
          renderStageHint();
        }
      } else if (msg.type === 'overlay-viewport') {
        app.observedViewport = msg.viewport || null;
        renderStageHint();
      } else if (msg.type === 'skin' && app.skin && msg.skinId === app.skin.id && msg.settings) {
        if (!app.saving && !Object.keys(app.pending).length && !app.drag) {
          app.params = { ...app.params, ...(msg.settings.params || {}) };
          syncControls();
          renderStageHint();
        }
      }
    });
    ws.addEventListener('close', () => {
      if (app.ws !== ws) return;
      setSaveState('saving', '实时连接中断，重连中…');
      app.wsRetry = setTimeout(connectWs, 1600);
    });
    ws.addEventListener('error', () => { try { ws.close(); } catch { /* ignore */ } });
  } catch {
    app.wsRetry = setTimeout(connectWs, 1800);
  }
}

/* ─────────────────────────────── 启动 ─────────────────────────────── */

function initSkinState(boot, skin) {
  app.customFonts = Array.isArray(boot.fonts) ? boot.fonts : [];
  app.baseFontOptions = new Map();
  app.defs = new Map();
  for (const p of skin?.params || []) {
    const def = { ...p };
    if (def.type === 'font') {
      const base = (def.options || []).filter((o) => !/（自定义）$/.test(String(o.label)) && !/^'LSUser-/.test(String(o.value)));
      app.baseFontOptions.set(def.key, base.map((o) => ({ ...o })));
      def.options = [...base.map((o) => ({ ...o }))];
    }
    app.defs.set(def.key, def);
  }
  applyCustomFontOptions();
  app.params = { ...(skin?.settings?.params || {}) };
  // 只保留极简页认识的键，避免未知字段影响；其余参数仍保留在服务端设置中。
  for (const k of Object.keys(app.params)) if (!SETTING_KEYS.has(k)) delete app.params[k];
}

async function bootApp() {
  setSaveState('saving', '正在连接…');
  const boot = await api('/api/bootstrap');
  let skin = boot.skins.find((s) => s.id === 'pure');
  if (!skin) {
    showToast('未找到「纯歌词」皮肤，已回退到当前皮肤');
    skin = boot.skins.find((s) => s.id === boot.config.activeSkin) || boot.skins[0];
  }
  // 极简模式固定使用「纯歌词」；若之前从高级控制台换过别的皮肤，这里切回纯歌词（其他皮肤设置都保留）。
  if (skin && boot.config.activeSkin !== skin.id) {
    try {
      await api('/api/skin', { method: 'POST', body: { id: skin.id } });
      boot.config.activeSkin = skin.id;
    } catch (err) {
      showToast(err.message || '切换纯歌词皮肤失败');
    }
  }
  app.boot = boot;
  app.skin = skin;
  app.overlayUrl = boot.app?.overlayUrl || `${location.origin}/overlay`;
  app.observedViewport = boot.overlay?.viewport || null;
  initSkinState(boot, skin);
  dom.frameSkin.textContent = skin?.name || '纯歌词';
  dom.obsUrl.textContent = app.overlayUrl;
  dom.preview.src = '/overlay?preview=1';
  renderFontTray();
  renderControls();
  syncControls();
  setActiveTab('lyrics');
  setSaveState('saved', '自动保存');
  renderState(boot.state);
  connectWs();
  try { await refreshState(); } catch { /* WS 会继续推送 */ }
}

bootApp().catch((err) => {
  dom.statusText.textContent = '无法连接 LyricStage 服务，请确认程序正在运行后刷新页面';
  dom.stateDot.classList.remove('is-live');
  setSaveState('error', '连接失败');
  showToast(err.message || '加载失败', 4200);
});

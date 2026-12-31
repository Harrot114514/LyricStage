'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const AdmZip = require('adm-zip');

const SKIN_ID_RE = /^[a-z0-9][a-z0-9-_]{1,39}$/;
const PARAM_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
const PARAM_TYPES = new Set(['color', 'range', 'select', 'toggle', 'text', 'font', 'textarea']);
const ALLOWED_PLACEHOLDER = { param: 40 };
const BUILTIN_ORDER = ['pure', 'aurora', 'cinema', 'neon', 'paper'];
const MAX_IMPORT_BYTES = 40 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 90 * 1024 * 1024;
const MAX_IMPORT_FILES = 500;
const DANGEROUS_EXT = new Set(['.exe', '.bat', '.cmd', '.com', '.ps1', '.vbs', '.vbe', '.scr', '.msi', '.dll', '.node', '.jar', '.lnk', '.reg']);

class SkinError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'SkinError';
    this.status = status;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function safeRelPath(p, { allowEmpty = false } = {}) {
  if (typeof p !== 'string') return null;
  let value = p.trim().replace(/\\/g, '/');
  if (!value) return allowEmpty ? '' : null;
  if (value.startsWith('/') || value.startsWith('//') || /^[a-zA-Z]:/.test(value) || value.includes('\0')) return null;
  const norm = path.posix.normalize(value);
  if (norm === '.' || norm.startsWith('../') || norm === '..' || norm.includes('/../')) return null;
  return norm;
}

function normalizeColor(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(v)) return v;
  if (/^(rgb|rgba|hsl|hsla)\(\s*[-0-9.%,\s/]+\)$/i.test(v) && v.length <= 80) return v;
  if (/^[a-zA-Z]{3,24}$/.test(v)) return v.toLowerCase();
  if (v === 'transparent') return v;
  return null;
}

function normalizeParam(raw, index) {
  if (!isPlainObject(raw)) throw new Error(`params[${index}] 必须是对象`);
  const key = String(raw.key || '').trim();
  if (!PARAM_KEY_RE.test(key)) throw new Error(`参数 key 不合法：${key || '(空)'}`);
  const type = String(raw.type || '').trim();
  if (!PARAM_TYPES.has(type)) throw new Error(`参数 ${key} 的类型不支持：${type}`);
  const base = {
    key,
    label: String(raw.label || key).trim().slice(0, 40) || key,
    group: String(raw.group || '其他').trim().slice(0, 24) || '其他',
    type,
  };
  if (raw.help) base.help = String(raw.help).slice(0, 160);

  if (type === 'color') {
    const d = normalizeColor(raw.default) || '#ffffff';
    base.default = d;
  } else if (type === 'range') {
    let min = Number(raw.min);
    let max = Number(raw.max);
    if (!Number.isFinite(min)) min = 0;
    if (!Number.isFinite(max)) max = 100;
    if (max <= min) max = min + 1;
    const step = Number.isFinite(Number(raw.step)) && Number(raw.step) > 0 ? Number(raw.step) : 1;
    let d = Number(raw.default);
    if (!Number.isFinite(d)) d = min;
    base.min = min;
    base.max = max;
    base.step = step;
    base.default = clamp(d, min, max);
    if (raw.unit) base.unit = String(raw.unit).slice(0, 12);
    if (raw.cssUnit) base.cssUnit = String(raw.cssUnit).slice(0, 12);
  } else if (type === 'select' || type === 'font') {
    const options = (Array.isArray(raw.options) ? raw.options : [])
      .filter((o) => isPlainObject(o) && o.value !== undefined)
      .slice(0, 40)
      .map((o) => ({ label: String(o.label ?? o.value).slice(0, 50), value: String(o.value).slice(0, 500) }));
    if (!options.length) throw new Error(`参数 ${key} 需要至少一个选项`);
    base.options = options;
    const wanted = raw.default === undefined ? options[0].value : String(raw.default);
    base.default = options.some((o) => o.value === wanted) ? wanted : options[0].value;
  } else if (type === 'toggle') {
    base.default = raw.default === undefined ? true : Boolean(raw.default);
  } else if (type === 'text' || type === 'textarea') {
    base.default = String(raw.default ?? '').slice(0, type === 'textarea' ? 600 : 160);
  }
  return base;
}

function normalizeManifest(raw, { dir = null } = {}) {
  if (!isPlainObject(raw)) throw new Error('skin.json 必须是 JSON 对象');
  if (raw.format !== 'lyricstage-skin') throw new Error('format 必须为 "lyricstage-skin"');
  if (Number(raw.formatVersion) !== 1) throw new Error('仅支持 formatVersion: 1 的皮肤格式');
  const id = String(raw.id || '').trim();
  if (!SKIN_ID_RE.test(id)) throw new Error('皮肤 id 只能包含小写字母、数字、- 和 _，长度 2–40');
  const name = String(raw.name || '').trim();
  if (!name) throw new Error('皮肤缺少 name');
  const stage = safeRelPath(raw.stage || 'stage.html');
  if (!stage) throw new Error('stage 路径不合法');
  let styles = raw.styles === undefined ? ['style.css'] : raw.styles;
  if (typeof styles === 'string') styles = [styles];
  if (!Array.isArray(styles)) throw new Error('styles 必须是字符串数组');
  styles = styles.map((s) => safeRelPath(s)).filter(Boolean);
  if (!styles.length) throw new Error('至少需要一个样式文件（styles）');
  let script = null;
  if (raw.script !== undefined && raw.script !== null && raw.script !== '') {
    script = safeRelPath(raw.script);
    if (!script) throw new Error('script 路径不合法');
  }
  let preview = null;
  if (raw.preview) {
    preview = safeRelPath(raw.preview);
    if (!preview) throw new Error('preview 路径不合法');
  }
  const params = [];
  const keys = new Set();
  for (const [i, p] of (Array.isArray(raw.params) ? raw.params : []).slice(0, ALLOWED_PLACEHOLDER.param).entries()) {
    const norm = normalizeParam(p, i);
    if (keys.has(norm.key)) throw new Error(`参数 key 重复：${norm.key}`);
    keys.add(norm.key);
    params.push(norm);
  }
  if (!params.length) throw new Error('皮肤至少需要声明一个可调参数（params）');
  const manifest = {
    format: 'lyricstage-skin',
    formatVersion: 1,
    id,
    name: name.slice(0, 60),
    subtitle: String(raw.subtitle || '').slice(0, 70),
    version: String(raw.version || '1.0.0').slice(0, 24),
    author: String(raw.author || '未署名').slice(0, 60),
    description: String(raw.description || '').slice(0, 500),
    stage,
    styles,
    script,
    preview,
    capabilities: Array.isArray(raw.capabilities) ? raw.capabilities.map(String).slice(0, 20) : [],
    params,
  };
  if (dir) {
    for (const rel of [stage, ...styles, ...(script ? [script] : [])]) {
      const target = resolveInside(dir, rel);
      if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
        throw new Error(`皮肤文件缺失：${rel}`);
      }
    }
  }
  return manifest;
}

function resolveInside(baseDir, rel) {
  const safe = safeRelPath(rel);
  if (safe === null) return null;
  if (!safe) return path.resolve(baseDir);
  const base = path.resolve(baseDir);
  const target = path.resolve(base, safe);
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
}

function defaultsOf(manifest) {
  const out = {};
  for (const p of manifest.params) out[p.key] = p.default;
  return out;
}

function coerceValue(param, value) {
  if (param.type === 'color') {
    const c = normalizeColor(value);
    return c === null ? param.default : c;
  }
  if (param.type === 'range') {
    const n = Number(value);
    if (!Number.isFinite(n)) return param.default;
    return clamp(n, param.min, param.max);
  }
  if (param.type === 'select' || param.type === 'font') {
    const v = String(value);
    return param.options.some((o) => o.value === v) ? v : param.default;
  }
  if (param.type === 'toggle') return Boolean(value);
  if (param.type === 'text' || param.type === 'textarea') {
    return String(value ?? '').slice(0, param.type === 'textarea' ? 600 : 160);
  }
  return param.default;
}

function coerceParams(manifest, input) {
  const out = defaultsOf(manifest);
  if (!isPlainObject(input)) return out;
  for (const p of manifest.params) {
    if (Object.prototype.hasOwnProperty.call(input, p.key)) out[p.key] = coerceValue(p, input[p.key]);
  }
  return out;
}

class SkinManager {
  constructor({ builtinDir, userDir, config, logger }) {
    this.builtinDir = builtinDir;
    this.userDir = userDir;
    this.config = config;
    this.logger = logger;
    this.skins = new Map();
    this.errors = [];
    this.reload();
    this._migratePureLayout();
  }

  reload() {
    this.skins = new Map();
    this.errors = [];
    for (const [dir, source] of [[this.builtinDir, 'builtin'], [this.userDir, 'user']]) {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const skinDir = path.join(dir, ent.name);
        try {
          const raw = JSON.parse(fs.readFileSync(path.join(skinDir, 'skin.json'), 'utf8'));
          const manifest = normalizeManifest(raw, { dir: skinDir });
          if (source === 'builtin' && manifest.id !== ent.name) {
            throw new Error(`内置皮肤目录名与 id 不一致（${ent.name} ≠ ${manifest.id}）`);
          }
          if (this.skins.has(manifest.id)) {
            throw new Error(`皮肤 id 重复：${manifest.id}`);
          }
          this.skins.set(manifest.id, {
            manifest,
            dir: skinDir,
            source,
            previewExists: Boolean(manifest.preview && fs.existsSync(resolveInside(skinDir, manifest.preview))),
          });
        } catch (err) {
          const msg = `皮肤 ${ent.name} 加载失败：${err.message}`;
          this.errors.push({ dir: skinDir, message: msg });
          this.logger?.warn('skins', msg);
        }
      }
    }
    // 保证 activeSkin 有效
    if (!this.skins.has(this.config.config.activeSkin)) {
      const fallback = this._fallbackId();
      if (fallback && this.config.config.activeSkin !== fallback) {
        this.config.config.activeSkin = fallback;
        try { this.config.save(); } catch {}
        this.logger?.warn('skins', `已保存的皮肤不存在，自动切换到 ${fallback}`);
      }
    }
  }

  _fallbackId() {
    for (const id of BUILTIN_ORDER) if (this.skins.has(id)) return id;
    return this.skins.keys().next().value || null;
  }

  /**
   * 纯歌词 v1.1 → v1.2 布局迁移（一次性）：
   * 旧版按 1920×1080 设计稿自动缩放；v1.2 改为「舞台像素 + 各组件 X/Y」。
   * 若旧配置里已有保存的 pure 参数，按实际 OBS 像素 2560×1440（旧设计稿 ×4/3）
   * 放大字号，并把旧的自适应堆叠换算成各组件像素坐标，尽量保持原有观感。
   * 对齐方式沿用旧设置：left/right 时 X 分别取左/右边缘，center 时取中心。
   */
  _migratePureLayout() {
    const cfg = this.config.config;
    const saved = cfg.skinSettings && cfg.skinSettings.pure;
    if (!saved || !isPlainObject(saved.params)) return false;
    const p = saved.params;
    if (p.stageWidth !== undefined || p.posCurrentX !== undefined) return false; /* 已是新布局 */
    const hasLegacy = ['bottomOffset', 'horizontalPadding', 'posTitleX'].some((k) => k in p);
    if (!hasLegacy) return false;

    const entry = this.skins.get('pure');
    if (!entry) return false;
    const num = (key, fallback) => {
      const n = Number(p[key]);
      return Number.isFinite(n) ? n : fallback;
    };
    /* 旧版 pure v1.1 的默认值（缺失字段时按旧默认换算）。 */
    const oldTitleSize = num('titleSize', 30);
    const oldArtistSize = num('artistSize', 19);
    const oldFontSize = num('fontSize', 76);
    const oldTranslationSize = num('translationSize', 30);
    const oldProgressWidth = num('progressWidth', 460);
    const bottomOffset = num('bottomOffset', 120);
    const horizontalPadding = num('horizontalPadding', 140);
    const showTranslation = p.showTranslation === true;
    const align = ['left', 'center', 'right'].includes(p.align) ? p.align : 'center';

    /* 旧设计稿 1920×1080 → 本机 OBS 实际 2560×1440（×4/3）。 */
    const S = 4 / 3;
    const round = (n) => Math.round(n);
    const stageWidth = 2560;
    const stageHeight = 1440;
    const left = round(horizontalPadding * S);
    const x = align === 'left' ? left : align === 'right' ? stageWidth - left : round(stageWidth / 2);

    /* 旧版是从底部向上堆叠：进度 → (翻译) → 歌词 → 标题/歌手；这里按单行歌词换算。 */
    const progressH = 19;
    const progressY = stageHeight - round(bottomOffset * S);
    const translationSize = round(oldTranslationSize * S);
    const translationLineH = round(translationSize * 1.5);
    const gapCurTrans = round(translationSize * 0.6);
    const translationY = progressY - progressH - round(22 * S);
    const currentSize = round(oldFontSize * S);
    const currentLineH = round(currentSize * 1.32);
    const currentY = showTranslation ? translationY - translationLineH - gapCurTrans : translationY;
    const artistSize = round(oldArtistSize * S);
    const artistLineH = round(artistSize * 1.4);
    const titleSize = round(oldTitleSize * S);
    const titleLineH = round(titleSize * 1.25);
    const headGap = round(20 * S);
    const artistY = currentY - currentLineH - headGap;
    const titleY = artistY - artistLineH - round(7 * S);

    p.titleSize = titleSize;
    p.artistSize = artistSize;
    p.fontSize = currentSize;
    p.translationSize = translationSize;
    p.progressWidth = round(oldProgressWidth * S);
    Object.assign(p, {
      stageWidth,
      stageHeight,
      posTitleX: x,
      posTitleY: titleY,
      posArtistX: x,
      posArtistY: artistY,
      posCurrentX: x,
      posCurrentY: currentY,
      posTranslationX: x,
      posTranslationY: translationY,
      posProgressX: x,
      posProgressY: progressY,
    });
    delete p.bottomOffset;
    delete p.horizontalPadding;
    cfg.skinSettings.pure = { ...saved, params: p };
    try { this.config.save(); } catch {}
    this.logger?.info?.('skins', `已将「纯歌词」旧布局迁移到舞台像素 ${stageWidth}×${stageHeight}（对齐 ${align}，X=${x}）`);
    return true;
  }

  _customFontOptions() {
    const fonts = Array.isArray(this.config.config.customFonts) ? this.config.config.customFonts : [];
    return fonts.map((f) => ({
      label: `${f.name}（自定义）`,
      value: `'${f.family}', 'Microsoft YaHei', sans-serif`,
    }));
  }

  _paramsFor(paramDefs) {
    const custom = this._customFontOptions();
    if (!custom.length) return paramDefs;
    return paramDefs.map((p) => {
      if (p.type !== 'font') return p;
      const existing = new Set((p.options || []).map((o) => o.value));
      const extra = custom.filter((o) => !existing.has(o.value));
      return extra.length ? { ...p, options: [...(p.options || []), ...extra] } : p;
    });
  }

  _effectiveManifest(manifest) {
    return { ...manifest, params: this._paramsFor(manifest.params) };
  }

  _sortedIds() {
    const ids = [...this.skins.keys()];
    ids.sort((a, b) => {
      const ia = BUILTIN_ORDER.indexOf(a);
      const ib = BUILTIN_ORDER.indexOf(b);
      if (ia !== -1 || ib !== -1) {
        if (ia === -1) return 1;
        if (ib === -1) return -1;
        return ia - ib;
      }
      return a.localeCompare(b);
    });
    return ids;
  }

  getActiveId() {
    return this.config.config.activeSkin;
  }

  get(id) {
    const entry = this.skins.get(id);
    if (!entry) return null;
    return { ...entry, manifest: entry.manifest };
  }

  getSettings(id) {
    const entry = this.skins.get(id);
    if (!entry) throw new SkinError('皮肤不存在', 404);
    const saved = this.config.config.skinSettings[id] || {};
    return {
      params: coerceParams(this._effectiveManifest(entry.manifest), saved.params || {}),
      customCss: typeof saved.customCss === 'string' ? saved.customCss.slice(0, 30000) : '',
    };
  }

  getDefaults(id) {
    const entry = this.skins.get(id);
    if (!entry) throw new SkinError('皮肤不存在', 404);
    return defaultsOf(entry.manifest);
  }

  info(id) {
    const entry = this.skins.get(id);
    if (!entry) throw new SkinError('皮肤不存在', 404);
    const m = entry.manifest;
    return {
      id: m.id,
      name: m.name,
      subtitle: m.subtitle,
      version: m.version,
      author: m.author,
      description: m.description,
      source: entry.source,
      previewUrl: entry.previewExists ? `/skin-assets/${encodeURIComponent(m.id)}/${m.preview}` : null,
      capabilities: m.capabilities,
      params: this._paramsFor(m.params),
      defaults: defaultsOf(m),
      settings: this.getSettings(id),
      active: this.config.config.activeSkin === id,
    };
  }

  list() {
    return this._sortedIds().map((id) => this.info(id));
  }

  setActive(id) {
    if (!this.skins.has(id)) throw new SkinError('皮肤不存在', 404);
    if (this.config.config.activeSkin !== id) {
      this.config.config.activeSkin = id;
      this.config.save();
    }
    return this.info(id);
  }

  patchSettings(id, { params, customCss } = {}) {
    const entry = this.get(id);
    if (!entry) throw new SkinError('皮肤不存在', 404);
    const effective = this._effectiveManifest(entry.manifest);
    const current = this.getSettings(id);
    let nextParams = current.params;
    if (isPlainObject(params)) {
      const incoming = {};
      for (const p of effective.params) {
        if (Object.prototype.hasOwnProperty.call(params, p.key)) incoming[p.key] = params[p.key];
      }
      nextParams = coerceParams(effective, { ...current.params, ...incoming });
    }
    let nextCss = current.customCss;
    if (typeof customCss === 'string') nextCss = customCss.slice(0, 30000);
    const cfg = this.config.config;
    cfg.skinSettings = cfg.skinSettings || {};
    cfg.skinSettings[id] = { params: nextParams, customCss: nextCss };
    this.config.save();
    return { params: nextParams, customCss: nextCss };
  }

  resetSettings(id) {
    const entry = this.get(id);
    if (!entry) throw new SkinError('皮肤不存在', 404);
    const cfg = this.config.config;
    cfg.skinSettings = cfg.skinSettings || {};
    cfg.skinSettings[id] = { params: defaultsOf(entry.manifest), customCss: '' };
    this.config.save();
    return this.getSettings(id);
  }

  resolveAsset(id, rel) {
    const entry = this.skins.get(id);
    if (!entry) return null;
    const target = resolveInside(entry.dir, rel);
    if (!target) return null;
    try {
      const st = fs.statSync(target);
      if (!st.isFile()) return null;
      return target;
    } catch {
      return null;
    }
  }

  async importZip(buffer, filename = 'skin.lskin') {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new SkinError('皮肤包为空或无法读取');
    if (buffer.length > MAX_IMPORT_BYTES) throw new SkinError('皮肤包过大（上限 40 MB）');
    let zip;
    try {
      zip = new AdmZip(buffer);
    } catch {
      throw new SkinError('不是有效的 .lskin 压缩包（应为 zip 格式）');
    }
    const entries = zip.getEntries().filter((e) => !e.isDirectory);
    if (!entries.length) throw new SkinError('皮肤包中没有文件');
    if (entries.length > MAX_IMPORT_FILES) throw new SkinError('皮肤包文件数量过多（上限 500）');

    const files = new Map();
    let total = 0;
    for (const entry of entries) {
      const rawName = String(entry.entryName || '').replace(/\\/g, '/');
      if (!rawName || rawName.startsWith('__MACOSX/') || rawName.endsWith('.DS_Store')) continue;
      if (rawName.includes('\0')) throw new SkinError('皮肤包内包含非法路径');
      const rel = safeRelPath(rawName);
      if (!rel) throw new SkinError(`皮肤包内包含不安全路径：${rawName}`);
      if (DANGEROUS_EXT.has(path.extname(rel).toLowerCase())) {
        throw new SkinError(`皮肤包内包含不允许的可执行文件：${rawName}`);
      }
      let data;
      try {
        data = entry.getData();
      } catch {
        throw new SkinError(`无法解压文件：${rawName}`);
      }
      total += data.length;
      if (total > MAX_EXTRACTED_BYTES) throw new SkinError('皮肤包解压后过大（上限 90 MB）');
      files.set(rel, data);
    }

    // 允许整个包多包了一层顶级目录
    let prefix = '';
    if (!files.has('skin.json')) {
      const topDirs = new Set([...files.keys()].map((k) => k.split('/')[0]));
      if (topDirs.size === 1) {
        const only = [...topDirs][0];
        if (files.has(`${only}/skin.json`)) prefix = `${only}/`;
      }
    }
    const readText = (rel) => {
      const buf = files.get(prefix + rel);
      return buf ? buf.toString('utf8') : null;
    };
    const manifestText = readText('skin.json');
    if (!manifestText) throw new SkinError('皮肤包根目录缺少 skin.json');
    let rawManifest;
    try {
      rawManifest = JSON.parse(manifestText.replace(/^\uFEFF/, ''));
    } catch {
      throw new SkinError('skin.json 不是有效的 JSON');
    }
    let manifest;
    try {
      manifest = normalizeManifest(rawManifest);
    } catch (err) {
      throw new SkinError(`皮肤清单校验失败：${err.message}`);
    }
    const id = manifest.id;
    if (this.skins.has(id) && this.skins.get(id).source === 'builtin') {
      throw new SkinError(`皮肤 id「${id}」与内置皮肤冲突，请修改 skin.json 中的 id`, 409);
    }
    for (const rel of [manifest.stage, ...manifest.styles, ...(manifest.script ? [manifest.script] : [])]) {
      if (!files.has(prefix + rel)) throw new SkinError(`皮肤包缺少清单引用的文件：${rel}`);
    }
    for (const rel of files.keys()) {
      const stripped = prefix && rel.startsWith(prefix) ? rel.slice(prefix.length) : rel;
      if (path.basename(stripped) === 'preset.json') continue;
      if (stripped === 'skin.json') continue;
    }

    // 预检 preset.json
    let preset = null;
    const presetText = readText('preset.json');
    if (presetText) {
      try {
        const parsed = JSON.parse(presetText.replace(/^\uFEFF/, ''));
        preset = {
          params: coerceParams(this._effectiveManifest(manifest), parsed.params),
          customCss: typeof parsed.customCss === 'string' ? parsed.customCss.slice(0, 30000) : '',
        };
      } catch {
        preset = null;
      }
    }

    fs.mkdirSync(this.userDir, { recursive: true });
    const tempId = `.import-${crypto.randomBytes(6).toString('hex')}`;
    const tempDir = path.join(this.userDir, tempId);
    const targetDir = path.join(this.userDir, id);
    fs.mkdirSync(tempDir, { recursive: true });
    try {
      for (const [rel, data] of files.entries()) {
        let stripped = rel;
        if (prefix) {
          if (!rel.startsWith(prefix)) continue;
          stripped = rel.slice(prefix.length);
        }
        if (!stripped || stripped === 'preset.json') continue;
        const target = resolveInside(tempDir, stripped);
        if (!target) throw new SkinError(`皮肤包内包含不安全路径：${rel}`);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, data);
      }
      // 写入后再次校验清单与文件
      const finalized = normalizeManifest(JSON.parse(fs.readFileSync(path.join(tempDir, 'skin.json'), 'utf8').replace(/^\uFEFF/, '')), { dir: tempDir });
      if (finalized.id !== id) throw new SkinError('皮肤清单在导入过程中发生变化');
      const replaced = this.skins.has(id) && this.skins.get(id).source === 'user';
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
      fs.renameSync(tempDir, targetDir);
      const cfg = this.config.config;
      cfg.skinSettings = cfg.skinSettings || {};
      cfg.skinSettings[id] = preset || { params: defaultsOf(finalized), customCss: '' };
      cfg.activeSkin = id;
      this.config.save();
      this.reload();
      this.logger?.info('skins', `已导入皮肤「${finalized.name}」(${id})，${replaced ? '覆盖旧版本' : '新安装'}${preset ? '，已应用预设参数' : ''}`);
      return { skin: this.info(id), activeSkin: id, replaced };
    } catch (err) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
      if (err instanceof SkinError) throw err;
      throw new SkinError(`导入失败：${err.message}`);
    }
  }

  exportZip(id) {
    const entry = this.get(id);
    if (!entry) throw new SkinError('皮肤不存在', 404);
    const zip = new AdmZip();
    const walk = (dir, base = '') => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === '.DS_Store' || ent.name === 'Thumbs.db') continue;
        const abs = path.join(dir, ent.name);
        const rel = base ? `${base}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(abs, rel);
        else if (ent.isFile()) {
          if (rel === 'preset.json') continue;
          zip.addLocalFile(abs, base);
        }
      }
    };
    walk(entry.dir);
    zip.addFile('preset.json', Buffer.from(JSON.stringify(this.getSettings(id), null, 2), 'utf8'));
    const buffer = zip.toBuffer();
    return {
      buffer,
      filename: `${id}.lskin`,
    };
  }

  deleteSkin(id) {
    const entry = this.get(id);
    if (!entry) throw new SkinError('皮肤不存在', 404);
    if (entry.source === 'builtin') throw new SkinError('内置皮肤不能删除', 400);
    const base = path.resolve(this.userDir);
    const target = path.resolve(entry.dir);
    if (!target.startsWith(base + path.sep)) throw new SkinError('拒绝删除非法路径', 400);
    fs.rmSync(target, { recursive: true, force: true });
    const cfg = this.config.config;
    if (cfg.skinSettings) delete cfg.skinSettings[id];
    if (cfg.activeSkin === id) {
      // reload 前先记录
      this.reload();
      cfg.activeSkin = this._fallbackId();
      this.config.save();
    } else {
      this.reload();
    }
    this.logger?.info('skins', `已删除用户皮肤 ${id}`);
    return { activeSkin: this.config.config.activeSkin };
  }
}

module.exports = {
  SkinManager,
  SkinError,
  normalizeManifest,
  normalizeParam,
  coerceParams,
  defaultsOf,
  safeRelPath,
  SKIN_ID_RE,
};

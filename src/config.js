'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CONFIG = Object.freeze({
  activeSkin: 'pure',
  sourceMode: 'auto',
  preferredProvider: 'auto',
  lyricOffsetMs: 0,
  skinSettings: {},
  lyricOverrides: {},
  customFonts: [],
  obs: {
    host: '127.0.0.1',
    port: 4455,
    password: '',
    scene: '',
    sourceName: 'LyricStage 歌词',
  },
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function sanitizeConfig(input) {
  const cfg = clone(DEFAULT_CONFIG);
  if (!input || typeof input !== 'object') return cfg;
  if (typeof input.activeSkin === 'string' && input.activeSkin) cfg.activeSkin = input.activeSkin;
  if (['auto', 'stage', 'external'].includes(input.sourceMode)) cfg.sourceMode = input.sourceMode;
  if (typeof input.preferredProvider === 'string' && input.preferredProvider) cfg.preferredProvider = input.preferredProvider;
  if (Number.isFinite(Number(input.lyricOffsetMs))) {
    cfg.lyricOffsetMs = Math.max(-30000, Math.min(30000, Math.round(Number(input.lyricOffsetMs))));
  }
  if (input.skinSettings && typeof input.skinSettings === 'object') {
    cfg.skinSettings = {};
    for (const [id, s] of Object.entries(input.skinSettings)) {
      if (!/^[a-z0-9][a-z0-9-_]{1,39}$/.test(id) || !s || typeof s !== 'object') continue;
      cfg.skinSettings[id] = {
        params: s.params && typeof s.params === 'object' ? clone(s.params) : {},
        customCss: typeof s.customCss === 'string' ? s.customCss.slice(0, 30000) : '',
      };
    }
  }
  if (input.lyricOverrides && typeof input.lyricOverrides === 'object') {
    cfg.lyricOverrides = {};
    let count = 0;
    for (const [key, value] of Object.entries(input.lyricOverrides)) {
      if (count >= 120) break;
      if (typeof key !== 'string' || !value || typeof value !== 'object') continue;
      if (typeof value.provider !== 'string' || typeof value.id !== 'string') continue;
      cfg.lyricOverrides[key] = { provider: value.provider, id: value.id };
      count += 1;
    }
  }
  if (Array.isArray(input.customFonts)) {
    cfg.customFonts = [];
    for (const f of input.customFonts.slice(0, 30)) {
      if (!f || typeof f !== 'object') continue;
      const id = String(f.id || '');
      const family = String(f.family || '');
      const fileName = String(f.fileName || '');
      if (!/^[a-f0-9]{6,16}$/.test(id)) continue;
      if (!/^LSUser-[a-f0-9]{6,16}$/.test(family)) continue;
      if (!/^[a-f0-9]{6,16}\.(ttf|otf|woff|woff2)$/i.test(fileName)) continue;
      cfg.customFonts.push({
        id,
        family,
        name: String(f.name || '自定义字体').trim().slice(0, 40) || '自定义字体',
        fileName,
        ext: String(f.ext || path.extname(fileName)).toLowerCase().slice(0, 8),
        size: Number.isFinite(Number(f.size)) ? Number(f.size) : 0,
        addedAt: Number.isFinite(Number(f.addedAt)) ? Number(f.addedAt) : Date.now(),
      });
    }
  }
  if (input.obs && typeof input.obs === 'object') {
    const obs = input.obs;
    if (typeof obs.host === 'string' && obs.host.trim()) cfg.obs.host = obs.host.trim().slice(0, 120);
    const port = Number(obs.port);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) cfg.obs.port = port;
    if (typeof obs.password === 'string') cfg.obs.password = obs.password.slice(0, 300);
    if (typeof obs.scene === 'string') cfg.obs.scene = obs.scene.trim().slice(0, 120);
    if (typeof obs.sourceName === 'string' && obs.sourceName.trim()) {
      cfg.obs.sourceName = obs.sourceName.trim().slice(0, 120);
    }
  }
  return cfg;
}

class ConfigStore {
  constructor(file, { logger = null } = {}) {
    this.file = file;
    this.logger = logger;
    this.config = clone(DEFAULT_CONFIG);
  }

  load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, 'utf8');
        this.config = sanitizeConfig(JSON.parse(raw));
      }
    } catch (err) {
      this.logger?.warn('config', `配置文件读取失败，使用默认配置：${err.message}`);
      this.config = clone(DEFAULT_CONFIG);
    }
    return this.config;
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.logger?.error('config', `配置保存失败：${err.message}`);
      throw err;
    }
  }

  update(patch) {
    if (!patch || typeof patch !== 'object') return this.config;
    if (patch.sourceMode !== undefined && ['auto', 'stage', 'external'].includes(patch.sourceMode)) {
      this.config.sourceMode = patch.sourceMode;
    }
    if (patch.lyricOffsetMs !== undefined) {
      const n = Number(patch.lyricOffsetMs);
      if (Number.isFinite(n)) this.config.lyricOffsetMs = Math.max(-30000, Math.min(30000, Math.round(n)));
    }
    if (patch.preferredProvider !== undefined && typeof patch.preferredProvider === 'string') {
      this.config.preferredProvider = patch.preferredProvider.slice(0, 60);
    }
    if (patch.activeSkin !== undefined && typeof patch.activeSkin === 'string') {
      this.config.activeSkin = patch.activeSkin;
    }
    this.save();
    return this.config;
  }

  setSourceMode(mode) {
    if (!['auto', 'stage', 'external'].includes(mode)) throw Object.assign(new Error('无效的播放源模式'), { status: 400 });
    this.config.sourceMode = mode;
    this.save();
  }

  setObs(patch) {
    const obs = this.config.obs;
    if (!patch || typeof patch !== 'object') return obs;
    if (patch.host !== undefined) {
      const host = String(patch.host).trim();
      if (!host || !/^[a-zA-Z0-9._-]{1,120}$/.test(host)) throw Object.assign(new Error('OBS 主机地址无效'), { status: 400 });
      obs.host = host;
    }
    if (patch.port !== undefined) {
      const port = Number(patch.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error('OBS 端口必须是 1–65535 的整数'), { status: 400 });
      obs.port = port;
    }
    if (patch.password !== undefined) obs.password = String(patch.password).slice(0, 300);
    if (patch.scene !== undefined) obs.scene = String(patch.scene).trim().slice(0, 120);
    if (patch.sourceName !== undefined) {
      const name = String(patch.sourceName).trim();
      if (!name) throw Object.assign(new Error('浏览器源名称不能为空'), { status: 400 });
      obs.sourceName = name.slice(0, 120);
    }
    this.save();
    return obs;
  }

  getObsPublic(overlayUrl) {
    const obs = this.config.obs;
    return {
      host: obs.host,
      port: obs.port,
      scene: obs.scene,
      sourceName: obs.sourceName,
      passwordSet: Boolean(obs.password),
      overlayUrl,
    };
  }

  setPreferredProvider(provider) {
    if (typeof provider !== 'string' || !provider) throw Object.assign(new Error('无效的歌词来源'), { status: 400 });
    this.config.preferredProvider = provider.slice(0, 60);
    this.save();
  }
}

module.exports = { ConfigStore, DEFAULT_CONFIG, sanitizeConfig };

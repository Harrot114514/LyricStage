'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-_]{1,39}$/;

/**
 * 极简、可审计的本地插件加载器。
 *
 * plugin.json:
 *   { id, name, version, description?, author?, main? }
 * index.js:
 *   module.exports = { setup(api) { api.registerSource({ id, name, priority, poll }) } }
 *
 * 插件是本地受信代码，可执行任意 Node.js 操作；只安装可信来源。
 */
class PluginManager extends EventEmitter {
  constructor({ dirs = [], dataDir, logger, appVersion = '1.0.0' }) {
    super();
    this.dirs = dirs;
    this.dataDir = dataDir;
    this.logger = logger;
    this.appVersion = appVersion;
    this.plugins = [];
    this.sources = [];
    this._runtime = new Map();
  }

  async load() {
    this._clearRequireCache();
    this.plugins = [];
    this.sources = [];
    const seenIds = new Set();
    const seenSourceKeys = new Set();
    for (const dir of this.dirs) {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith('.') || ent.name.startsWith('_')) continue;
        const pluginDir = path.join(dir, ent.name);
        const meta = this._loadOne(pluginDir, seenIds, seenSourceKeys);
        if (meta) this.plugins.push(meta);
      }
    }
    this.plugins.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    this.emit('changed', this.getPlugins());
    return this.getPlugins();
  }

  async reload() {
    this.logger?.info('plugins', '重新加载本地扩展…');
    const plugins = await this.load();
    this.logger?.info('plugins', `扩展加载完成：${plugins.length} 个`);
    return plugins;
  }

  _loadOne(pluginDir, seenIds, seenSourceKeys) {
    const manifestPath = path.join(pluginDir, 'plugin.json');
    const fallbackName = path.basename(pluginDir);
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      this.logger?.warn('plugins', `跳过 ${fallbackName}：无法读取 plugin.json（${err.message}）`);
      return null;
    }
    const id = String(manifest.id || fallbackName).trim();
    const name = String(manifest.name || id).trim().slice(0, 80);
    if (!PLUGIN_ID_RE.test(id)) {
      this.logger?.warn('plugins', `跳过 ${fallbackName}：插件 id 不合法（需为小写字母/数字/-/_）`);
      return null;
    }
    if (seenIds.has(id)) {
      this.logger?.warn('plugins', `跳过重复插件 id：${id}`);
      return null;
    }
    seenIds.add(id);
    const meta = {
      id,
      name,
      version: String(manifest.version || '0.0.0'),
      description: String(manifest.description || '').slice(0, 400),
      author: String(manifest.author || '').slice(0, 80),
      status: 'running',
      error: null,
      path: pluginDir,
      sources: [],
    };
    try {
      const mainRel = String(manifest.main || 'index.js');
      const mainPath = path.resolve(pluginDir, mainRel);
      if (mainPath !== pluginDir && !mainPath.startsWith(pluginDir + path.sep)) {
        throw new Error('main 字段不能指向插件目录之外');
      }
      if (!fs.existsSync(mainPath)) throw new Error(`找不到入口文件 ${mainRel}`);
      const mod = require(mainPath);
      const setup = typeof mod === 'function' ? mod : mod?.setup;
      if (typeof setup !== 'function') throw new Error('插件需要导出 setup(api) 函数');
      const registered = [];
      const api = {
        pluginId: id,
        appVersion: this.appVersion,
        dataDir: this.dataDir,
        rootDir: path.dirname(pluginDir),
        log: (level, message, data) => {
          const fn = ['debug', 'info', 'warn', 'error'].includes(level) ? level : 'info';
          this.logger?.[fn]?.('plugin:' + id, String(message), data);
        },
        registerSource: (spec) => {
          if (!spec || typeof spec !== 'object') throw new Error('registerSource 需要一个对象');
          if (typeof spec.poll !== 'function') throw new Error('source.poll 必须是函数');
          const sourceId = String(spec.id || 'source');
          if (!/^[a-zA-Z0-9][a-zA-Z0-9-_]{0,39}$/.test(sourceId)) {
            throw new Error('source.id 不合法');
          }
          const key = `${id}/${sourceId}`;
          if (seenSourceKeys.has(key)) throw new Error(`重复的 source id：${key}`);
          seenSourceKeys.add(key);
          const source = {
            key,
            pluginId: id,
            pluginName: name,
            id: sourceId,
            name: String(spec.name || sourceId).slice(0, 80),
            description: String(spec.description || '').slice(0, 300),
            priority: Number.isFinite(Number(spec.priority)) ? Number(spec.priority) : 50,
            poll: spec.poll,
          };
          registered.push(source);
          return source;
        },
      };
      const result = setup(api);
      if (result && typeof result.then === 'function') {
        // setup 可以是 async，但需要等待完成；这里采用同步加载为主，异步 setup 的场景较少。
        // 为了让 load() 仍能可靠收集 source，拒绝异步注册，给出明确错误提示。
        throw new Error('setup(api) 请使用同步函数并直接调用 registerSource');
      }
      meta.sources = registered.map((s) => ({ id: s.id, name: s.name, key: s.key }));
      for (const source of registered) this.sources.push(source);
      this._runtime.set(id, { status: 'running', error: null, title: null, lastPollAt: null });
      this.logger?.info('plugins', `已加载扩展「${name}」(${id}) · ${registered.length} 个源`);
    } catch (err) {
      meta.status = 'error';
      meta.error = String(err && err.message ? err.message : err);
      this._runtime.set(id, { status: 'error', error: meta.error, title: null, lastPollAt: null });
      this.logger?.warn('plugins', `扩展「${name}」加载失败：${meta.error}`);
    }
    return meta;
  }

  _clearRequireCache() {
    for (const key of Object.keys(require.cache)) {
      if (this.dirs.some((dir) => key.startsWith(path.resolve(dir) + path.sep))) {
        delete require.cache[key];
      }
    }
  }

  getPlugins() {
    return this.plugins.map((p) => ({
      id: p.id,
      name: p.name,
      version: p.version,
      description: p.description,
      author: p.author,
      status: p.status,
      error: p.error,
      path: p.path,
      sources: p.sources,
    }));
  }

  getSources() {
    return this.sources.slice();
  }

  reportPoll(sourceKey, { ok, error = null, title = null, snapshot = null } = {}) {
    const source = this.sources.find((s) => s.key === sourceKey);
    if (!source) return;
    const rt = this._runtime.get(source.pluginId) || { status: 'running', error: null, title: null, lastPollAt: null };
    rt.lastPollAt = Date.now();
    if (snapshot && snapshot.track && snapshot.track.title) {
      rt.title = String(snapshot.track.title);
      rt.error = null;
    }
    if (!ok && error) {
      rt.error = String(error);
    }
    this._runtime.set(source.pluginId, rt);
  }

  markError(pluginId, error) {
    const rt = this._runtime.get(pluginId) || { status: 'running', error: null, title: null, lastPollAt: null };
    rt.error = String(error || '未知错误');
    this._runtime.set(pluginId, rt);
  }

  getRuntimeStatus() {
    return this.plugins.map((p) => {
      const rt = this._runtime.get(p.id) || { status: p.status, error: p.error, title: null };
      const status = p.status === 'error' ? 'error' : rt.error ? 'error' : 'running';
      return {
        id: p.id,
        name: p.name,
        status,
        error: p.status === 'error' ? p.error : rt.error || null,
        title: rt.title || null,
      };
    });
  }
}

module.exports = { PluginManager, PLUGIN_ID_RE };

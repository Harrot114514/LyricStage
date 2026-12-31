'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LEVEL_WEIGHT = { debug: 10, info: 20, warn: 30, error: 40 };

class Logger {
  constructor({ maxEntries = 800, file = null, console = true, level = 'info' } = {}) {
    this.entries = [];
    this.maxEntries = maxEntries;
    this.file = file;
    this.console = console;
    this.level = level;
    this.listeners = new Set();
    if (file) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
      } catch {}
    }
  }

  _write(level, scope, message, data) {
    if ((LEVEL_WEIGHT[level] || 20) < (LEVEL_WEIGHT[this.level] || 20)) return;
    const entry = {
      ts: Date.now(),
      level,
      scope: scope || 'app',
      message: String(message ?? ''),
    };
    if (data !== undefined && data !== null) {
      try {
        entry.data = data instanceof Error ? { name: data.name, message: data.message } : data;
      } catch {
        entry.data = String(data);
      }
    }
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) this.entries.splice(0, this.entries.length - this.maxEntries);
    if (this.console) {
      const time = new Date(entry.ts).toLocaleTimeString('zh-CN', { hour12: false });
      const line = `[${time}] ${level.toUpperCase().padEnd(5)} ${entry.scope}: ${entry.message}`;
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    }
    if (this.file) {
      try {
        fs.appendFile(this.file, `${JSON.stringify(entry)}\n`, () => {});
      } catch {}
    }
    for (const fn of this.listeners) {
      try {
        fn(entry);
      } catch {}
    }
  }

  debug(scope, message, data) { this._write('debug', scope, message, data); }
  info(scope, message, data) { this._write('info', scope, message, data); }
  warn(scope, message, data) { this._write('warn', scope, message, data); }
  error(scope, message, data) { this._write('error', scope, message, data); }

  child(scope) {
    return {
      debug: (m, d) => this.debug(scope, m, d),
      info: (m, d) => this.info(scope, m, d),
      warn: (m, d) => this.warn(scope, m, d),
      error: (m, d) => this.error(scope, m, d),
    };
  }

  snapshot({ limit = 200, level = null } = {}) {
    let list = this.entries;
    if (level && LEVEL_WEIGHT[level]) {
      const min = LEVEL_WEIGHT[level];
      list = list.filter((e) => (LEVEL_WEIGHT[e.level] || 0) >= min);
    }
    return list.slice(-Math.max(1, Math.min(1000, limit)));
  }
}

module.exports = { Logger, LEVEL_WEIGHT };

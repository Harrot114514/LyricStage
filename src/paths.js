'use strict';

const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.LYRICSTAGE_DATA_DIR
  ? path.resolve(process.env.LYRICSTAGE_DATA_DIR)
  : path.join(ROOT, 'data');

const paths = {
  ROOT,
  DATA_DIR,
  PUBLIC_DIR: path.join(ROOT, 'public'),
  ADMIN_DIR: path.join(ROOT, 'public', 'admin'),
  BUILTIN_SKINS_DIR: path.join(ROOT, 'skins'),
  USER_SKINS_DIR: path.join(DATA_DIR, 'skins'),
  CACHE_DIR: path.join(DATA_DIR, 'cache'),
  LYRIC_CACHE_DIR: path.join(DATA_DIR, 'cache', 'lyrics'),
  FONTS_DIR: path.join(DATA_DIR, 'fonts'),
  LOG_DIR: path.join(DATA_DIR, 'logs'),
  CONFIG_FILE: path.join(DATA_DIR, 'config.json'),
  PLUGINS_DIR: path.join(ROOT, 'plugins'),
  EXAMPLES_DIR: path.join(ROOT, 'examples'),
  DOCS_DIR: path.join(ROOT, 'docs'),
  NATIVE_SMTC: path.join(ROOT, 'native', 'SmtcBridge', 'bin', 'SmtcBridge.exe'),
};

function ensureDirs() {
  for (const dir of [paths.DATA_DIR, paths.USER_SKINS_DIR, paths.LYRIC_CACHE_DIR, paths.FONTS_DIR, paths.LOG_DIR, paths.PLUGINS_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

module.exports = { paths, ensureDirs, ROOT, DATA_DIR };

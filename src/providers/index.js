'use strict';

/**
 * 歌词来源注册表
 * ---------------------------------------------------------------------------
 * 每个 provider 模块导出：
 *   { id, name, search(query, opts), searchTrack(track, opts), fetchById(id, opts) }
 * 其中 opts 由 LyricsService 注入：{ fetchImpl, timeoutMs, signal, limit, query?, withArtist? }。
 *
 * 注册策略（实测决定）：
 *   - netease：默认启用（网易云音乐）。
 *   - lrclib：默认启用（通用回退，开放 API）。
 *   - qq：搜索接口间歇性 HTTP 500，默认不注册；LYRICSTAGE_ENABLE_QQ=1 时启用并排在 netease/lrclib 之后。
 *   - kugou：mobilecdn 接口实测无法连通（fetch failed），未实现/不注册。
 *   - kuwo：免登录搜索返回垃圾数据，www 接口需签名/风控，未实现/不注册。
 *
 * 环境变量：
 *   LYRICSTAGE_DISABLE_PROVIDERS=netease,lrclib   临时禁用某些来源（也可写 LYRICSTAGE_DISABLED_PROVIDERS）。
 *   LYRICSTAGE_ENABLE_QQ=1                        启用实验性的 QQ 音乐来源。
 */

const netease = require('./netease');
const lrclib = require('./lrclib');
const qq = require('./qq');

// 契约约定的默认尝试顺序（未注册的来源自动跳过；仅有 hint 的来源会被提到最前）。
const DEFAULT_PROVIDER_ORDER = Object.freeze(['netease', 'lrclib', 'qq', 'kugou', 'kuwo']);

function parseList(value) {
  return String(value || '')
    .split(/[,\s;，；]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function createProviders(env = process.env) {
  const disabled = new Set([
    ...parseList(env && env.LYRICSTAGE_DISABLE_PROVIDERS),
    ...parseList(env && env.LYRICSTAGE_DISABLED_PROVIDERS),
  ]);
  const enableQq = String((env && env.LYRICSTAGE_ENABLE_QQ) || '').trim() === '1';
  const list = [];
  if (!disabled.has('netease')) list.push(netease);
  if (!disabled.has('lrclib')) list.push(lrclib);
  if (enableQq && !disabled.has('qq')) list.push(qq);
  return list;
}

module.exports = {
  createProviders,
  DEFAULT_PROVIDER_ORDER,
  modules: { netease, lrclib, qq },
};

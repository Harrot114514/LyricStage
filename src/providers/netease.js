'use strict';

/**
 * 网易云音乐歌词来源
 * ---------------------------------------------------------------------------
 * 搜索：GET https://music.163.com/api/cloudsearch/pc?s=<query>&type=1&limit=<n>&offset=0
 * 歌词：GET https://music.163.com/api/song/lyric?id=<id>&lv=1&tv=1&rv=1
 * 详情：GET https://music.163.com/api/song/detail?ids=[<id>]   （补标题/歌手/专辑/封面/时长）
 *
 * 实测备注（2026-12）：
 *  - 搜索「晴天 周杰伦」时，cloudsearch 前 30 条被翻唱 /「原唱 周杰伦」标注 / AI 生成歌曲占据，
 *    原唱 186016 排在第 70 位；所以 resolve 走 searchTrack 时会一次拉 100 条候选重排。
 *  - 搜索接口不需要登录，但要求带浏览器 UA + Referer；返回 code=-460/-462 表示触发风控。
 *  - 歌词接口无歌词时可能返回 { nolyric: true }、{ uncollected: true } 或空 lrc。
 */

const {
  DEFAULT_UA,
  ERROR_CODES,
  createLyricsError,
  requestJson,
  clampInt,
  toPositiveInt,
  cleanString,
  toHttpsUrl,
} = require('./http');

const PROVIDER = Object.freeze({ id: 'netease', name: '网易云音乐' });
const BASE = 'https://music.163.com';
const HEADERS = Object.freeze({
  'User-Agent': DEFAULT_UA,
  Referer: 'https://music.163.com/',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
});
// 解析阶段允许一次拿满 100 条候选（接口实测 limit 上限 100）。
const MAX_SEARCH_LIMIT = 100;
// 公开搜索（手动搜索框）也先拉 100 条候选池，再由 service 用匹配逻辑重排后返回前 limit 条。
const SEARCH_POOL_LIMIT = 100;

function neteaseCodeHint(code) {
  if (code === -460 || code === -462) return '（触发风控，请稍后再试或更换网络）';
  if (code === 400) return '（请求参数错误）';
  if (code === 405) return '（请求过于频繁）';
  if (code === 301 || code === 302) return '（需要登录）';
  return '';
}

function artistsOf(song) {
  const list = Array.isArray(song.ar) ? song.ar : Array.isArray(song.artists) ? song.artists : Array.isArray(song.singer) ? song.singer : [];
  return list
    .map((a) => (typeof a === 'string' ? a : a && a.name))
    .map((name) => cleanString(name, 120))
    .filter(Boolean)
    .join(' / ');
}

/** 把 cloudsearch / detail 里的歌曲对象转成统一的搜索候选。 */
function normalizeSong(song) {
  if (!song || song.id === undefined || song.id === null) return null;
  const album = song.al || song.album || {};
  const id = String(song.id);
  if (!id) return null;
  const durationMs = toPositiveInt(song.dt !== undefined ? song.dt : song.duration);
  const albumArt = toHttpsUrl(album.picUrl || song.picUrl || '');
  // 网易云搜索结果里的 pop 是站内热度（0–100）。仅用于手动搜索结果同分时的排序兜底，不参与 resolve 匹配。
  const popValue = Number(song.pop);
  const popularity = Number.isFinite(popValue) && popValue > 0 ? Math.round(popValue) : null;
  return {
    provider: PROVIDER.id,
    providerName: PROVIDER.name,
    id,
    title: cleanString(song.name !== undefined ? song.name : song.title, 200),
    artist: artistsOf(song),
    album: cleanString(album.name, 200),
    durationMs: durationMs || null,
    albumArt: albumArt || null,
    popularity,
  };
}

function dedupeById(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function assertCode(json, action) {
  if (!json || typeof json !== 'object') {
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `网易云音乐${action}返回格式异常`);
  }
  const code = Number(json.code);
  if (Number.isFinite(code) && code !== 200) {
    throw createLyricsError(
      ERROR_CODES.PROVIDER_ERROR,
      `网易云音乐${action}返回错误（code=${code}）${neteaseCodeHint(code)}`,
      { upstreamCode: code, transient: true },
    );
  }
}

async function rawSearch(query, options = {}) {
  const q = cleanString(query, 200);
  if (!q) return [];
  const limit = clampInt(options.limit, 1, MAX_SEARCH_LIMIT, 8);
  const url = `${BASE}/api/cloudsearch/pc?s=${encodeURIComponent(q)}&type=1&limit=${limit}&offset=0`;
  const json = await requestJson(url, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    providerName: `${PROVIDER.name}搜索接口`,
    headers: {
      ...HEADERS,
      ...(options.headers && typeof options.headers === 'object' ? options.headers : {}),
    },
  });
  assertCode(json, '搜索接口');
  const songs = Array.isArray(json.result && json.result.songs)
    ? json.result.songs
    : Array.isArray(json.result && json.result.data)
      ? json.result.data
      : [];
  return dedupeById(songs.map(normalizeSong).filter(Boolean)).slice(0, limit);
}

/** 公共搜索（控制台搜索框 / 手动选歌）：按接口原始相关度返回前 limit 条。 */
async function search(query, options = {}) {
  return rawSearch(query, { ...options, limit: clampInt(options.limit, 1, 20, 8) });
}

/**
 * 手动搜索用的候选池：拉取最多 100 条原始结果，交给 LyricsService.search 用匹配逻辑重排。
 * （直接调本函数会得到接口原始顺序；一般应通过 LyricsService.search 使用。）
 */
async function searchForQuery(query, options = {}) {
  return rawSearch(query, { ...options, limit: clampInt(options.limit, 1, SEARCH_POOL_LIMIT, SEARCH_POOL_LIMIT) });
}

/**
 * 解析用搜索：query 由 service 构造（先 "title artist"，再 "title"）。
 * 网易云候选非常多，默认拉 100 条交给匹配算法重排。
 */
async function searchTrack(track, options = {}) {
  if (!track || !cleanString(track.title)) return [];
  const q = cleanString(options.query, 240)
    || [cleanString(track.title, 160), cleanString(track.artist, 120)].filter(Boolean).join(' ');
  return rawSearch(q, { ...options, limit: clampInt(options.limit, 10, MAX_SEARCH_LIMIT, 100) });
}

/**
 * 手动搜索结果补全：仅对缺少封面或时长的候选批量请求一次歌曲详情（最多 8 首）。
 * 详情失败时原样返回，不影响搜索。
 */
async function enrich(candidates, options = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const need = list
    .filter((c) => c && (!c.albumArt || !c.durationMs) && /^\d{1,20}$/.test(String(c.id)))
    .slice(0, 8);
  if (!need.length) return list;
  try {
    const idsParam = `[${need.map((c) => String(c.id)).join(',')}]`;
    const url = `${BASE}/api/song/detail?ids=${encodeURIComponent(idsParam)}`;
    const json = await requestJson(url, {
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      providerName: `${PROVIDER.name}歌曲详情接口`,
      headers: HEADERS,
    });
    if (!json || Number(json.code) !== 200 || !Array.isArray(json.songs)) return list;
    const byId = new Map();
    for (const song of json.songs) {
      const normalized = normalizeSong(song);
      if (normalized) byId.set(normalized.id, normalized);
    }
    return list.map((c) => {
      const detail = c ? byId.get(String(c.id)) : null;
      if (!detail) return c;
      return {
        ...c,
        title: c.title || detail.title,
        artist: c.artist || detail.artist,
        album: c.album || detail.album,
        durationMs: c.durationMs || detail.durationMs || null,
        albumArt: c.albumArt || detail.albumArt || null,
        popularity: c.popularity !== null && c.popularity !== undefined ? c.popularity : detail.popularity,
      };
    });
  } catch {
    return list;
  }
}

async function fetchDetail(songId, options) {
  const url = `${BASE}/api/song/detail?ids=${encodeURIComponent(`[${songId}]`)}`;
  try {
    const json = await requestJson(url, {
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      providerName: `${PROVIDER.name}歌曲详情接口`,
      headers: HEADERS,
    });
    if (!json || Number(json.code) !== 200) return null;
    const song = Array.isArray(json.songs) ? json.songs[0] : null;
    if (!song) return null;
    return normalizeSong(song);
  } catch {
    // 详情只用于补全元数据，失败不影响歌词可用性。
    return null;
  }
}

/**
 * 按歌曲 ID 抓取原始歌词（未解析）：
 * -> { id, title, artist, album, durationMs, albumArt, rawLrc, translationText, romajiText, instrumental? }
 * 失败抛 Error(code='LYRIC_NOT_FOUND'|'PROVIDER_ERROR')。
 */
async function fetchById(id, options = {}) {
  const songId = String(id === undefined || id === null ? '' : id).trim();
  if (!/^\d{1,20}$/.test(songId)) {
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `无效的网易云歌曲 ID：${songId || '(空)'}`);
  }
  const lyricUrl = `${BASE}/api/song/lyric?id=${songId}&lv=1&tv=1&rv=1`;

  const lyricPromise = requestJson(lyricUrl, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    providerName: `${PROVIDER.name}歌词接口`,
    headers: HEADERS,
  });
  // 两个请求并行；详情失败不拖垮歌词。
  const detailPromise = fetchDetail(songId, options);
  // 避免 lyricPromise 先失败时 detailPromise 产生 unhandledRejection（fetchDetail 内部已 catch，这里再兜底）。
  detailPromise.catch(() => null);

  let json;
  try {
    json = await lyricPromise;
  } catch (err) {
    if (err && err.code === ERROR_CODES.PROVIDER_ERROR) throw err;
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `网易云音乐歌词请求失败：${err && err.message ? err.message : err}`, { transient: true });
  }
  const detail = await detailPromise;

  if (!json || typeof json !== 'object') {
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, '网易云音乐歌词接口返回格式异常', { transient: true });
  }
  const code = Number(json.code);
  if (Number.isFinite(code) && code !== 200) {
    throw createLyricsError(
      ERROR_CODES.PROVIDER_ERROR,
      `网易云音乐歌词接口返回错误（code=${code}）${neteaseCodeHint(code)}`,
      { upstreamCode: code, transient: true },
    );
  }

  const rawLrc = typeof (json.lrc && json.lrc.lyric) === 'string' ? json.lrc.lyric : '';
  const translationText = typeof (json.tlyric && json.tlyric.lyric) === 'string' ? json.tlyric.lyric : '';
  const romajiText = typeof (json.romalrc && json.romalrc.lyric) === 'string' ? json.romalrc.lyric : '';
  const noLyric = json.nolyric === true || json.pureMusic === true || json.pureMusic === 1;

  const base = {
    id: songId,
    title: detail ? detail.title : '',
    artist: detail ? detail.artist : '',
    album: detail ? detail.album : '',
    durationMs: detail ? detail.durationMs : null,
    albumArt: detail ? detail.albumArt : null,
  };

  if (!rawLrc.trim()) {
    if (noLyric) {
      // 纯音乐：不请求/不依赖歌词文本，直接返回纯音乐 bundle 所需的原始信息。
      return { ...base, rawLrc: '', translationText: '', romajiText: '', instrumental: true };
    }
    if (json.uncollected === true) {
      throw createLyricsError(ERROR_CODES.LYRIC_NOT_FOUND, '网易云音乐暂未收录该歌曲歌词');
    }
    throw createLyricsError(ERROR_CODES.LYRIC_NOT_FOUND, '网易云音乐没有该歌曲的歌词');
  }

  return {
    ...base,
    rawLrc,
    translationText,
    romajiText,
    instrumental: false,
  };
}

module.exports = {
  id: PROVIDER.id,
  name: PROVIDER.name,
  search,
  searchForQuery,
  searchPoolSize: SEARCH_POOL_LIMIT,
  enrich,
  searchTrack,
  fetchById,
  // 导出给测试使用
  _internal: { normalizeSong, neteaseCodeHint, MAX_SEARCH_LIMIT },
};

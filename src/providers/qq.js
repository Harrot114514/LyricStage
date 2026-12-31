'use strict';

/**
 * QQ 音乐歌词来源（可选，默认不注册）
 * ---------------------------------------------------------------------------
 * 搜索：GET https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=<q>&format=json&p=1&n=<n>&cr=1&new_json=1
 * 歌词：GET https://u.y.qq.com/cgi-bin/musicu.fcg?data=<GetPlayLyricInfo>（base64 的 lyric/trans/roma）
 *      兜底：GET https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=<mid>&format=json&nobase64=1
 * 详情：GET https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=<mid>&format=json&platform=yqq&needNewCode=1
 * 封面：https://y.qq.com/music/photo_new/T002R500x500M000<albumMid>.jpg?max_age=2592000
 *
 * 实测备注（2026-12）：
 *  - 搜索接口可用且原唱排名靠前（晴天 周杰伦 → 首条即原版；Shape of You → 首条即 Ed Sheeran），
 *    但会间歇性返回 HTTP 500 空响应（连续探测约 4/10 次，重试一次后仍偶发失败）。
 *    因此默认不注册，只有设置环境变量 LYRICSTAGE_ENABLE_QQ=1 才纳入；失败自动回退到其他来源。
 *  - 歌词接口（musicu + legacy 兜底）实测稳定，musicu 可同时返回翻译与罗马音。
 *  - id 使用歌曲 mid（字母数字），不使用数字 songid。
 */

const {
  DEFAULT_UA,
  ERROR_CODES,
  createLyricsError,
  requestJson,
  clampInt,
  cleanString,
  sleep,
} = require('./http');

const PROVIDER = Object.freeze({ id: 'qq', name: 'QQ音乐' });
const SEARCH_HEADERS = Object.freeze({
  'User-Agent': DEFAULT_UA,
  Referer: 'https://y.qq.com/',
  Accept: 'application/json, text/plain, */*',
});
const LYRIC_HEADERS = Object.freeze({
  'User-Agent': DEFAULT_UA,
  Referer: 'https://y.qq.com/portal/player.html',
  Accept: 'application/json, text/plain, */*',
});
const DETAIL_HEADERS = Object.freeze({
  'User-Agent': DEFAULT_UA,
  Referer: 'https://y.qq.com/',
  Accept: 'application/json, text/plain, */*',
});

function coverUrl(albumMid) {
  const mid = cleanString(albumMid, 60);
  if (!mid || !/^[A-Za-z0-9]+$/.test(mid)) return null;
  return `https://y.qq.com/music/photo_new/T002R500x500M000${mid}.jpg?max_age=2592000`;
}

function normalizeSong(song) {
  if (!song || typeof song !== 'object') return null;
  const mid = cleanString(song.mid, 40);
  if (!mid) return null;
  const singers = Array.isArray(song.singer) ? song.singer : [];
  const artist = singers
    .map((s) => cleanString(s && s.name, 120))
    .filter(Boolean)
    .join(' / ');
  const album = song.album && typeof song.album === 'object' ? song.album : {};
  const interval = Number(song.interval);
  return {
    provider: PROVIDER.id,
    providerName: PROVIDER.name,
    id: mid,
    title: cleanString(song.name, 200),
    artist,
    album: cleanString(album.name, 200),
    durationMs: Number.isFinite(interval) && interval > 0 ? Math.round(interval * 1000) : null,
    albumArt: coverUrl(album.mid),
  };
}

function dedupeByMid(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

async function searchOnce(query, limit, options) {
  const url = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=${encodeURIComponent(query)}&format=json&p=1&n=${limit}&cr=1&new_json=1`;
  const json = await requestJson(url, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    providerName: `${PROVIDER.name}搜索接口`,
    headers: { ...SEARCH_HEADERS, ...(options.headers || {}) },
  });
  const code = Number(json && json.code);
  if (!json || (Number.isFinite(code) && code !== 0)) {
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `QQ音乐搜索接口返回错误（code=${json && json.code}）`, { transient: true });
  }
  const list = json.data && json.data.song && Array.isArray(json.data.song.list) ? json.data.song.list : [];
  return dedupeByMid(list.map(normalizeSong).filter(Boolean)).slice(0, limit);
}

/** QQ 搜索偶发 HTTP 500 空响应：对 5xx/空响应重试一次（约 350ms 后）。 */
async function searchRaw(query, limit, options) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await searchOnce(query, limit, options);
    } catch (err) {
      lastError = err;
      const retryable = err && err.code === ERROR_CODES.PROVIDER_ERROR && (err.status >= 500 || err.empty === true);
      if (!retryable || attempt === 1) break;
      await sleep(350);
    }
  }
  throw lastError || createLyricsError(ERROR_CODES.PROVIDER_ERROR, 'QQ音乐搜索失败');
}

async function search(query, options = {}) {
  const q = cleanString(query, 200);
  if (!q) return [];
  return searchRaw(q, clampInt(options.limit, 1, 20, 8), options);
}

/** 手动搜索用的候选池（最多 30 条，交给 LyricsService.search 重排）。 */
async function searchForQuery(query, options = {}) {
  const q = cleanString(query, 200);
  if (!q) return [];
  return searchRaw(q, clampInt(options.limit, 1, 30, 30), options);
}

async function searchTrack(track, options = {}) {
  if (!track || !cleanString(track.title)) return [];
  const q = cleanString(options.query, 240)
    || [cleanString(track.title, 160), cleanString(track.artist, 120)].filter(Boolean).join(' ');
  // QQ 搜索原唱通常在前列，拉 30 条足够；也避免一次请求过大。
  return searchRaw(q, clampInt(options.limit, 10, 30, 20), options);
}

function decodeBase64(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    return Buffer.from(value, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

function maybeDecode(value) {
  if (typeof value !== 'string' || !value) return '';
  if (/\[\d{1,3}:\d{2}/.test(value) || /[\r\n]/.test(value)) return value;
  if (/^[A-Za-z0-9+/]{40,}={0,2}$/.test(value)) {
    try {
      const decoded = Buffer.from(value, 'base64').toString('utf8');
      if (decoded && !decoded.includes('\uFFFD')) return decoded;
    } catch {}
  }
  return value;
}

async function fetchMusicuLyric(mid, options) {
  const payload = {
    comm: { ct: '19', cv: '1859', uin: '0' },
    req: {
      method: 'GetPlayLyricInfo',
      module: 'music.musichallSong.PlayLyricInfo',
      param: { songMID: mid, songID: 0, trans: 1, roma: 1 },
    },
  };
  const url = `https://u.y.qq.com/cgi-bin/musicu.fcg?data=${encodeURIComponent(JSON.stringify(payload))}`;
  const json = await requestJson(url, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    providerName: `${PROVIDER.name}歌词接口`,
    headers: LYRIC_HEADERS,
  });
  const req = json && json.req;
  if (!req || (req.code !== undefined && Number(req.code) !== 0)) {
    throw createLyricsError(
      ERROR_CODES.PROVIDER_ERROR,
      `QQ音乐歌词接口返回错误（code=${req ? req.code : json && json.code}）`,
      { transient: true },
    );
  }
  const data = req.data || {};
  return {
    lyric: decodeBase64(data.lyric),
    trans: decodeBase64(data.trans),
    roma: decodeBase64(data.roma),
  };
}

async function fetchLegacyLyric(mid, options) {
  const url = `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(mid)}&format=json&nobase64=1&g_tk=5381`;
  const json = await requestJson(url, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    providerName: `${PROVIDER.name}歌词接口`,
    headers: LYRIC_HEADERS,
  });
  const retcode = json && json.retcode !== undefined ? Number(json.retcode) : 0;
  const code = json && json.code !== undefined ? Number(json.code) : 0;
  if (!json || (Number.isFinite(retcode) && retcode !== 0) || (Number.isFinite(code) && code !== 0)) {
    throw createLyricsError(
      ERROR_CODES.PROVIDER_ERROR,
      `QQ音乐歌词接口返回错误（retcode=${json && json.retcode}, code=${json && json.code}）`,
      { transient: true },
    );
  }
  return {
    lyric: maybeDecode(json.lyric),
    trans: maybeDecode(json.trans),
    roma: maybeDecode(json.roma),
  };
}

async function fetchDetail(mid, options) {
  const url = `https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=${encodeURIComponent(mid)}&format=json&platform=yqq&needNewCode=1`;
  try {
    const json = await requestJson(url, {
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      providerName: `${PROVIDER.name}歌曲详情接口`,
      headers: DETAIL_HEADERS,
    });
    if (!json || Number(json.code) !== 0) return null;
    const song = Array.isArray(json.data) ? json.data[0] : null;
    if (!song) return null;
    const singer = Array.isArray(song.singer)
      ? song.singer.map((s) => cleanString(s && s.name, 120)).filter(Boolean).join(' / ')
      : '';
    const album = song.album && typeof song.album === 'object' ? song.album : {};
    const interval = Number(song.interval);
    return {
      title: cleanString(song.name, 200),
      artist: singer,
      album: cleanString(album.name, 200),
      durationMs: Number.isFinite(interval) && interval > 0 ? Math.round(interval * 1000) : null,
      albumArt: coverUrl(album.mid),
    };
  } catch {
    return null;
  }
}

/** 按 mid 抓取 QQ 音乐歌词（未解析）。musicu 失败/为空时自动尝试 legacy 接口。 */
async function fetchById(id, options = {}) {
  const mid = cleanString(id, 40);
  if (!/^[A-Za-z0-9]{6,32}$/.test(mid)) {
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `无效的 QQ 音乐歌曲 ID（mid）：${mid || '(空)'}`);
  }
  const lyricTask = (async () => {
    let result = null;
    let firstError = null;
    try {
      result = await fetchMusicuLyric(mid, options);
    } catch (err) {
      firstError = err;
    }
    if (!result || !result.lyric.trim()) {
      try {
        const legacy = await fetchLegacyLyric(mid, options);
        if (legacy && (legacy.lyric.trim() || legacy.trans.trim() || legacy.roma.trim())) result = legacy;
      } catch (legacyError) {
        if (!result && firstError) throw firstError;
        if (!result) throw legacyError;
      }
    }
    if (!result || !result.lyric.trim()) {
      if (firstError) throw firstError;
      throw createLyricsError(ERROR_CODES.LYRIC_NOT_FOUND, 'QQ音乐没有该歌曲的歌词');
    }
    return result;
  })();
  lyricTask.catch(() => null);
  const detailTask = fetchDetail(mid, options);
  let lyric;
  try {
    lyric = await lyricTask;
  } catch (err) {
    throw err;
  }
  const detail = await detailTask;
  return {
    id: mid,
    title: detail ? detail.title : '',
    artist: detail ? detail.artist : '',
    album: detail ? detail.album : '',
    durationMs: detail ? detail.durationMs : null,
    albumArt: detail ? detail.albumArt : null,
    rawLrc: lyric.lyric,
    translationText: lyric.trans,
    romajiText: lyric.roma,
    instrumental: false,
  };
}

module.exports = {
  id: PROVIDER.id,
  name: PROVIDER.name,
  search,
  searchForQuery,
  searchPoolSize: 30,
  searchTrack,
  fetchById,
  _internal: { normalizeSong, decodeBase64, maybeDecode, coverUrl },
};

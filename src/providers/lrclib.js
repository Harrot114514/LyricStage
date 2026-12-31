'use strict';

/**
 * LRCLIB 歌词来源（通用回退，开放 API，无需登录）
 * ---------------------------------------------------------------------------
 * 搜索：GET https://lrclib.net/api/search?track_name=<title>&artist_name=<artist>
 * 详情：GET https://lrclib.net/api/get/<id>
 * 公共搜索：GET https://lrclib.net/api/search?q=<query>
 *
 * 实测备注（2026-12）：
 *  - /api/search 返回数组（最多 20 条），记录内含 syncedLyrics / plainLyrics / instrumental；
 *    artist_name 精确查询对热门歌命中很好（晴天 / 周杰伦 → 20 条，首条即 270s 原版）。
 *  - 响应可能较慢（1~3s），务必带可识别的 User-Agent；429 表示限流。
 *  - 无封面字段（albumArt 为 null）。
 */

const { LRCLIB_UA, ERROR_CODES, createLyricsError, requestJson, cleanString, toPositiveInt } = require('./http');
const { TIMESTAMP_PROBE_RE } = require('../lrc');

const PROVIDER = Object.freeze({ id: 'lrclib', name: 'LRCLIB' });
const BASE = 'https://lrclib.net/api';
const HEADERS = Object.freeze({
  'User-Agent': LRCLIB_UA,
  Accept: 'application/json',
  'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
});

function normalizeRecord(record, { requireId = true } = {}) {
  if (!record || typeof record !== 'object') return null;
  if (requireId && (record.id === undefined || record.id === null || record.id === '')) return null;
  const durationSeconds = Number(record.duration);
  const durationMs = Number.isFinite(durationSeconds) && durationSeconds > 0 ? toPositiveInt(durationSeconds * 1000) : 0;
  return {
    provider: PROVIDER.id,
    providerName: PROVIDER.name,
    id: record.id === undefined || record.id === null ? '' : String(record.id),
    title: cleanString(record.trackName !== undefined ? record.trackName : record.name, 200),
    artist: cleanString(record.artistName, 200),
    album: cleanString(record.albumName, 200),
    durationMs: durationMs || null,
    albumArt: null,
  };
}

async function lrclibRequest(url, options = {}) {
  return requestJson(url, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    providerName: `${PROVIDER.name}接口`,
    headers: {
      ...HEADERS,
      ...(options.headers && typeof options.headers === 'object' ? options.headers : {}),
    },
  });
}

/** 公共搜索：把自由文本交给 LRCLIB 的 q 参数；返回前 limit 条候选。 */
async function search(query, options = {}) {
  const q = cleanString(query, 240);
  if (!q) return [];
  const json = await lrclibRequest(`${BASE}/search?q=${encodeURIComponent(q)}`, options);
  if (!Array.isArray(json)) {
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, 'LRCLIB 搜索接口返回格式异常（应为数组）', { transient: true });
  }
  const out = [];
  const seen = new Set();
  for (const record of json) {
    const candidate = normalizeRecord(record);
    if (!candidate || seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    out.push(candidate);
  }
  const limit = Math.min(20, Math.max(1, Number(options.limit) || 8));
  return out.slice(0, limit);
}

/**
 * 解析用搜索：结构化 track_name / artist_name（由 service 决定是否带歌手）。
 * 20 条结果全部交给匹配算法重排。
 */
async function searchTrack(track, options = {}) {
  const title = cleanString(track && track.title, 200);
  if (!title) return [];
  const artist = options.withArtist === false ? '' : cleanString(track && track.artist, 200);
  const params = new URLSearchParams();
  params.set('track_name', title);
  if (artist) params.set('artist_name', artist);
  const json = await lrclibRequest(`${BASE}/search?${params.toString()}`, options);
  if (!Array.isArray(json)) {
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, 'LRCLIB 搜索接口返回格式异常（应为数组）', { transient: true });
  }
  const out = [];
  const seen = new Set();
  for (const record of json) {
    const candidate = normalizeRecord(record);
    if (!candidate || seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    out.push(candidate);
  }
  return out;
}

function pickRawLyrics(record) {
  const synced = typeof record.syncedLyrics === 'string' ? record.syncedLyrics : '';
  const plain = typeof record.plainLyrics === 'string' ? record.plainLyrics : '';
  // 优先带时间轴的歌词；syncedLyrics 若实际不含时间戳则退回 plainLyrics。
  if (synced.trim() && TIMESTAMP_PROBE_RE.test(synced)) return { rawLrc: synced, source: 'synced' };
  if (plain.trim()) return { rawLrc: plain, source: 'plain' };
  if (synced.trim()) return { rawLrc: synced, source: 'synced' };
  return { rawLrc: '', source: 'none' };
}

/**
 * 按 LRCLIB 记录 ID 抓取原始歌词（未解析）。
 * 失败抛 Error(code='LYRIC_NOT_FOUND'|'PROVIDER_ERROR')。
 */
async function fetchById(id, options = {}) {
  const cleanId = String(id === undefined || id === null ? '' : id).trim();
  if (!/^\d{1,15}$/.test(cleanId)) {
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `无效的 LRCLIB 歌词 ID：${cleanId || '(空)'}`);
  }
  let record;
  try {
    record = await lrclibRequest(`${BASE}/get/${cleanId}`, options);
  } catch (err) {
    if (err && err.status === 404) {
      throw createLyricsError(ERROR_CODES.LYRIC_NOT_FOUND, `LRCLIB 未收录该歌词（ID ${cleanId}）`);
    }
    throw err;
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, 'LRCLIB 歌词接口返回格式异常', { transient: true });
  }
  const meta = normalizeRecord(record, { requireId: false });
  const instrumental = record.instrumental === true;
  const { rawLrc } = pickRawLyrics(record);
  if (!rawLrc.trim() && !instrumental) {
    throw createLyricsError(ERROR_CODES.LYRIC_NOT_FOUND, `LRCLIB 记录 ${cleanId} 没有可用的歌词文本`);
  }
  return {
    id: cleanId,
    title: meta.title,
    artist: meta.artist,
    album: meta.album,
    durationMs: meta.durationMs,
    albumArt: null,
    rawLrc,
    translationText: '',
    romajiText: '',
    instrumental,
  };
}

module.exports = {
  id: PROVIDER.id,
  name: PROVIDER.name,
  search,
  searchForQuery: search, // q 全文搜索，返回最多 20 条，由 service 重排
  searchPoolSize: 20,
  searchTrack,
  fetchById,
  _internal: { normalizeRecord, pickRawLyrics },
};

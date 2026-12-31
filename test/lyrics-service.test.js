'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lyricsModule = require('../src/lyrics-service');
const LyricsService = lyricsModule;
const { LyricsService: NamedLyricsService, _internal } = lyricsModule;
const { scoreCandidate, artistMatch, titleSimilarity, extractVersionTokens } = _internal;

const DAY_MS = 24 * 60 * 60 * 1000;
const LIVE = process.env.LYRICSTAGE_LIVE_TEST === '1';
const tempDirs = [];

test.after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

// ───────────────────────────── 测试用上游模拟 ─────────────────────────────

function jsonResponse(body, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 模拟网易云 / LRCLIB / QQ 的 fetch。handlers 键：
 * neteaseSearch, neteaseLyric, neteaseDetail, lrclibSearch, lrclibGet,
 * qqSearch, qqMusicu, qqLegacy, qqDetail。
 * handler 可返回：普通对象（200 JSON）、{__http, body}、{__hang:true}（等超时 abort）、或抛错（网络失败）。
 */
function createMock(handlers = {}) {
  const calls = {};
  const record = (name, detail) => {
    if (!calls[name]) calls[name] = [];
    calls[name].push(detail);
  };
  async function fetchImpl(url, init = {}) {
    const u = new URL(String(url));
    let name = '';
    let detail = {};
    if (u.hostname === 'music.163.com' && u.pathname === '/api/cloudsearch/pc') {
      name = 'neteaseSearch';
      detail = { q: u.searchParams.get('s') || '', limit: Number(u.searchParams.get('limit')) || 0, offset: Number(u.searchParams.get('offset')) || 0 };
    } else if (u.hostname === 'music.163.com' && u.pathname === '/api/song/lyric') {
      name = 'neteaseLyric';
      detail = { id: u.searchParams.get('id'), lv: u.searchParams.get('lv'), tv: u.searchParams.get('tv'), rv: u.searchParams.get('rv') };
    } else if (u.hostname === 'music.163.com' && u.pathname === '/api/song/detail') {
      name = 'neteaseDetail';
      detail = { ids: u.searchParams.get('ids') };
    } else if (u.hostname === 'lrclib.net' && u.pathname === '/api/search') {
      name = 'lrclibSearch';
      detail = {
        q: u.searchParams.get('q'),
        trackName: u.searchParams.get('track_name'),
        artistName: u.searchParams.get('artist_name'),
        albumName: u.searchParams.get('album_name'),
      };
    } else if (u.hostname === 'lrclib.net' && u.pathname.startsWith('/api/get/')) {
      name = 'lrclibGet';
      detail = { id: u.pathname.slice('/api/get/'.length) };
    } else if (u.hostname === 'c.y.qq.com' && u.pathname === '/soso/fcgi-bin/client_search_cp') {
      name = 'qqSearch';
      detail = { q: u.searchParams.get('w') || '', n: Number(u.searchParams.get('n')) || 0 };
    } else if (u.hostname === 'u.y.qq.com' && u.pathname === '/cgi-bin/musicu.fcg') {
      name = 'qqMusicu';
      detail = { data: u.searchParams.get('data') || '' };
    } else if (u.hostname === 'c.y.qq.com' && u.pathname === '/lyric/fcgi-bin/fcg_query_lyric_new.fcg') {
      name = 'qqLegacy';
      detail = { mid: u.searchParams.get('songmid') || '' };
    } else if (u.hostname === 'c.y.qq.com' && u.pathname === '/v8/fcg-bin/fcg_play_single_song.fcg') {
      name = 'qqDetail';
      detail = { mid: u.searchParams.get('songmid') || '' };
    } else {
      throw new Error(`测试 mock 遇到未预期的 URL：${url}`);
    }
    record(name, detail);

    const delay = handlers.delayMs;
    if (typeof delay === 'function') await sleep(Math.max(0, Number(delay(name, detail)) || 0));
    else if (Number(delay) > 0) await sleep(Number(delay));

    const handler = handlers[name];
    if (handler === undefined) return jsonResponse({ code: 404, message: 'mock handler missing' }, 404);
    const out = typeof handler === 'function' ? await handler(detail, { url: String(url), init }) : handler;
    if (out && out.__hang) {
      return await new Promise((resolve, reject) => {
        const signal = init && init.signal;
        const onAbort = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }
    if (out && out.__http !== undefined) return jsonResponse(out.body === undefined ? '' : out.body, out.__http);
    if (out && out.__raw !== undefined) return out.__raw;
    return jsonResponse(out);
  }
  return { fetchImpl, calls, callsOf: (name) => calls[name] || [] };
}

function neSong(id, name, artist, opts = {}) {
  const artists = (Array.isArray(artist) ? artist : [artist]).filter(Boolean).map((a) => ({ name: a }));
  const song = {
    id: Number(id),
    name,
    ar: artists,
    al: { name: opts.album || '', picUrl: opts.albumArt === undefined ? 'http://p1.music.126.net/cover.jpg' : opts.albumArt },
    dt: opts.durationMs === undefined ? 0 : opts.durationMs,
  };
  if (opts.popularity !== undefined) song.pop = opts.popularity;
  return song;
}

function neLyric(lrc, opts = {}) {
  const out = { code: opts.code === undefined ? 200 : opts.code, lrc: { lyric: lrc } };
  const translation = opts.translation !== undefined ? opts.translation : opts.tlyric;
  const romaji = opts.romaji !== undefined ? opts.romaji : opts.romalrc;
  if (translation !== undefined) out.tlyric = { lyric: translation };
  if (romaji !== undefined) out.romalrc = { lyric: romaji };
  if (opts.nolyric !== undefined) out.nolyric = opts.nolyric;
  if (opts.uncollected !== undefined) out.uncollected = opts.uncollected;
  return out;
}

function lrRecord(id, trackName, artistName, opts = {}) {
  return {
    id: Number(id),
    trackName,
    artistName,
    albumName: opts.albumName || '',
    duration: opts.duration === undefined ? 0 : opts.duration,
    instrumental: Boolean(opts.instrumental),
    plainLyrics: opts.plainLyrics === undefined ? null : opts.plainLyrics,
    syncedLyrics: opts.syncedLyrics === undefined ? null : opts.syncedLyrics,
  };
}

/** 组织一个带默认行为的 mock 世界（歌曲列表 + 歌词表 + LRCLIB 记录表）。 */
function makeWorld(config = {}) {
  const songs = config.songs || [];
  const lyrics = config.lyrics || {};
  const details = config.details || {};
  const lrGet = config.lrGet || {};
  const world = {
    neteaseSearch: config.neteaseSearch || (({ limit }) => ({
      code: 200,
      result: { songs: songs.slice(0, limit || songs.length), songCount: songs.length },
    })),
    neteaseLyric: config.neteaseLyric || (({ id }) => (lyrics[id] !== undefined ? lyrics[id] : { code: 200, lrc: { lyric: '' } })),
    neteaseDetail: config.neteaseDetail || (({ ids }) => {
      const id = String(ids || '').replace(/[^\d]/g, '');
      if (details[id]) return details[id];
      const song = songs.find((s) => String(s.id) === id);
      return song ? { code: 200, songs: [song] } : { code: 200, songs: [] };
    }),
    lrclibSearch: config.lrclibSearch || (() => {
      const list = config.lrSearch;
      return typeof list === 'function' ? list() : list || [];
    }),
    lrclibGet: config.lrclibGet || (({ id }) => {
      const rec = lrGet[id];
      return rec !== undefined ? rec : { __http: 404, body: { statusCode: 404, message: 'Not Found' } };
    }),
  };
  for (const key of ['qqSearch', 'qqMusicu', 'qqLegacy', 'qqDetail']) {
    if (config[key] !== undefined) world[key] = config[key];
  }
  if (config.delayMs !== undefined) world.delayMs = config.delayMs;
  return world;
}

function createLogger(logs) {
  const push = (level) => (message, data) => logs.push({ level, message, data });
  return { child: (scope) => ({ scope, debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') }) };
}

function makeEnv(handlers, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-lyrics-'));
  tempDirs.push(dir);
  const mock = createMock(handlers);
  const logs = [];
  const svc = new LyricsService({
    cacheDir: dir,
    logger: options.logger === undefined ? createLogger(logs) : options.logger,
    fetchImpl: mock.fetchImpl,
    env: options.env || {},
    ...(options.service || {}),
  });
  return { svc, mock, dir, logs };
}

function extraService(dir, mock, serviceOptions = {}, env = {}) {
  const logs = [];
  const svc = new LyricsService({
    cacheDir: dir,
    logger: createLogger(logs),
    fetchImpl: mock.fetchImpl,
    env,
    ...serviceOptions,
  });
  return { svc, logs };
}

// ───────────────────────────── 通用数据 ─────────────────────────────

const SUNNY_LRC = [
  '[ti:晴天]',
  '[ar:周杰伦]',
  '[al:叶惠美]',
  '[00:00.000] 作词 : 周杰伦',
  '[00:01.000] 作曲 : 周杰伦',
  '[00:28.900]故事的小黄花',
  '[00:32.380]从出生那年就飘着',
].join('\n');
const SUNNY_TLYRIC = '[00:28.950]The little yellow flower\n[00:32.380]Drifting since the day I was born';

function sunnySongs() {
  return [
    neSong(2668397359, '晴天 (原唱 周杰伦)', 'RyaVocal', { durationMs: 270738, popularity: 100 }),
    neSong(3440441479, '晴天', 'Jay', { durationMs: 112373, popularity: 85 }),
    neSong(3443412579, '晴天', '舟子', { durationMs: 252760, popularity: 95 }),
    neSong(2653714443, '晴天 (女声版))', 'GYBeat', { durationMs: 268750, popularity: 100 }),
    neSong(1945894789, '晴天 (钢琴版) [原唱: 周杰伦]', '纪钧瀚', { durationMs: 238098, popularity: 100 }),
    neSong(1400394251, '晴天 (Live)', '周杰伦', { durationMs: 249760, popularity: 100 }),
    neSong(186016, '晴天', '周杰伦', { durationMs: 269000, album: '叶惠美', popularity: 100 }),
    neSong(185956, '晴天(Live)', '周杰伦', { durationMs: 299360, popularity: 80 }),
    neSong(2154185723, '晴天 (纯音乐)', '周杰伦', { durationMs: 278204, popularity: 90 }),
  ];
}

function sunnyWorld(overrides = {}) {
  return makeWorld({
    songs: sunnySongs(),
    lyrics: {
      186016: neLyric(SUNNY_LRC, { translation: SUNNY_TLYRIC, romaji: '[00:28.900]gu shi de xiao huang hua' }),
      1400394251: neLyric('[00:00.00]Live 版歌词'),
      185956: neLyric('[00:00.00]Live 版歌词二'),
      2154185723: neLyric('[00:00.00]纯音乐，请欣赏'),
    },
    ...overrides,
  });
}

const SUNNY_TRACK = { title: '晴天', artist: '周杰伦', album: '叶惠美', durationMs: 269000, providerHint: 'netease' };

function lrSunny(overrides = {}) {
  return lrRecord(7920568, '晴天', '周杰伦', {
    albumName: '葉惠美',
    duration: 270,
    syncedLyrics: '[00:28.90]故事的小黄花\n[00:32.38]从出生那年就飘着',
    plainLyrics: '故事的小黄花\n从出生那年就飘着',
    ...overrides,
  });
}

function lrWorldForSunny(overrides = {}) {
  return makeWorld({
    lrclibSearch: ({ trackName }) => (trackName === '晴天' ? [lrSunny()] : []),
    lrGet: { 7920568: lrSunny() },
    ...overrides,
  });
}

// ═════════════════════════════ 一、匹配评分（纯函数） ═════════════════════════════

test('scoreCandidate：完全一致（歌名 + 歌手 + ±3s）→ 100 分且 clean', () => {
  const s = scoreCandidate(SUNNY_TRACK, { title: '晴天', artist: '周杰伦', album: '叶惠美', durationMs: 269000 });
  assert.equal(s.score, 100);
  assert.equal(s.titleSim, 1);
  assert.equal(s.artistState, 'match');
  assert.equal(s.artistScore, 25);
  assert.equal(s.durationScore, 15);
  assert.equal(s.durationDiffMs, 0);
  assert.equal(s.versionPenalty, 0);
  assert.equal(s.versionConflict, false);
  assert.equal(s.titleOk, true);
  assert.equal(s.clean, true);
  assert.equal(s.downgrade, true);
});

test('scoreCandidate：时长分档（±3s +15；≤6s +5；≤10s 0；>10s −20 且不进入 clean）', () => {
  const base = { title: '晴天', artist: '周杰伦' };
  const at = (diff) => scoreCandidate({ ...SUNNY_TRACK }, { ...base, durationMs: 269000 + diff });
  assert.equal(at(3000).durationScore, 15);
  assert.equal(at(3000).clean, true);
  assert.equal(at(3001).durationScore, 5);
  assert.equal(at(5000).durationScore, 5);
  assert.equal(at(5001).durationScore, 5);
  assert.equal(at(6000).durationScore, 5);
  assert.equal(at(6001).durationScore, 0);
  assert.equal(at(10000).durationScore, 0);
  assert.equal(at(10000).clean, true);
  assert.equal(at(10001).durationScore, -20);
  assert.equal(at(10001).durationConflict, true);
  assert.equal(at(10001).score, 65);
  assert.equal(at(10001).clean, false);
  assert.equal(at(15000).downgrade, true);
  assert.equal(at(15000).score, 65);

  // 缺时长（任一侧）→ 不加不扣、不算冲突
  const noCandDur = scoreCandidate(SUNNY_TRACK, { ...base, durationMs: null });
  assert.equal(noCandDur.durationScore, 0);
  assert.equal(noCandDur.durationConflict, false);
  assert.equal(noCandDur.score, 85);
  assert.equal(noCandDur.clean, true);
  const noTrackDur = scoreCandidate({ title: '晴天', artist: '周杰伦', durationMs: 0 }, { ...base, durationMs: 269000 });
  assert.equal(noTrackDur.durationScore, 0);
  assert.equal(noTrackDur.clean, true);
});

test('scoreCandidate：歌手匹配 — 精确/子集/包含/字形差异（partial）/明显不符（mismatch）', () => {
  const cand = (artist, durationMs = 269000) => scoreCandidate(SUNNY_TRACK, { title: '晴天', artist, durationMs });
  assert.equal(cand('周杰伦').artistState, 'match');
  assert.equal(cand('周杰伦').artistScore, 25);
  assert.equal(cand('周杰伦 / 费玉清').artistState, 'match');
  assert.equal(cand('周杰伦 / 费玉清').artistScore, 22);
  assert.equal(cand('周杰伦 / 费玉清').clean, true);
  assert.equal(cand('周杰倫').artistState, 'partial');
  assert.equal(cand('周杰倫').clean, false);
  assert.equal(cand('周杰倫').downgrade, true);
  const rya = cand('RyaVocal');
  assert.equal(rya.artistState, 'mismatch');
  assert.equal(rya.artistScore, -12);
  assert.equal(rya.score, 63); // 60 - 12 + 15
  assert.equal(rya.clean, false);
  assert.equal(rya.downgrade, true);
  // 歌手明显不符 + 时长偏差 >10s → 27.9 分，连降级候选都不是
  const ryaLong = cand('RyaVocal', 282000);
  assert.equal(ryaLong.score, 28);
  assert.equal(ryaLong.downgrade, false);

  // 双方缺歌手 → unknown，neutral，clean
  const noArtist = scoreCandidate({ title: '晴天', durationMs: 269000 }, { title: '晴天', artist: '周杰伦', durationMs: 269000 });
  assert.equal(noArtist.artistState, 'unknown');
  assert.equal(noArtist.clean, true);
  // 曲目歌手为占位值 → resolve 前会被归一成空
  assert.equal(_internal.normalizeArtistName('未知歌手'), '');
  assert.equal(_internal.normalizeArtistName('Unknown Artist'), '');
  assert.equal(_internal.normalizeArtistName(' 周杰伦 '), '周杰伦');

  // 直接检查 artistMatch
  assert.equal(artistMatch('', '周杰伦').state, 'unknown');
  assert.equal(artistMatch('周杰伦', '').state, 'unknown');
  assert.equal(artistMatch('Simon & Garfunkel', 'Simon and Garfunkel').score, 25);
  assert.equal(artistMatch('Ed Sheeran', 'Ed Sheeran / Galantis').score, 22);
  assert.equal(artistMatch('周杰伦 (Jay Chou)', 'Jay Chou').state, 'match');
});

test('scoreCandidate：版本词 — Live / 纯音乐 / 钢琴版 / 原唱翻唱 / Remaster / 时长', () => {
  const base = { title: '晴天', artist: '周杰伦', album: '叶惠美', durationMs: 269000 };
  const live = scoreCandidate(SUNNY_TRACK, { ...base, title: '晴天 (Live)' });
  assert.equal(live.versionConflict, true);
  assert.equal(live.score, 88); // 60 + 25 + 15 - 12
  assert.equal(live.clean, false);
  assert.equal(live.downgrade, true);

  const piano = scoreCandidate(SUNNY_TRACK, { ...base, title: '晴天 (钢琴版)' });
  assert.equal(piano.versionPenalty, 45);
  assert.equal(piano.score, 55); // 60 + 25 + 15 - 45
  assert.equal(piano.clean, false);
  assert.equal(piano.downgrade, true);

  const cover = scoreCandidate(SUNNY_TRACK, { ...base, title: '晴天 (原唱 周杰伦)', artist: 'RyaVocal', durationMs: 270738 });
  assert.equal(cover.versionConflict, true);
  assert.equal(cover.artistState, 'mismatch');
  assert.equal(cover.clean, false);
  assert.equal(cover.downgrade, false);
  assert.ok(cover.score < 30);

  const cover2 = scoreCandidate(SUNNY_TRACK, { ...base, title: '晴天 (女声版)', artist: 'GYBeat' });
  assert.equal(cover2.clean, false);
  assert.equal(cover2.downgrade, false);

  const remaster = scoreCandidate(SUNNY_TRACK, { ...base, title: '晴天 (Remastered 2020)' });
  assert.equal(remaster.versionConflict, false);
  assert.equal(remaster.versionPenalty, 3);
  assert.equal(remaster.score, 97);
  assert.equal(remaster.clean, true);

  const pure = scoreCandidate(SUNNY_TRACK, { ...base, title: '晴天 (纯音乐)', durationMs: 278204 });
  assert.equal(pure.versionConflict, true);
  assert.equal(pure.score, 40); // 60 + 25 + 0(差 9.2s) - 45
  assert.equal(pure.clean, false);
  assert.equal(pure.downgrade, false);

  const karaokeAlbum = scoreCandidate(SUNNY_TRACK, { ...base, album: 'Karaoke Hits' });
  assert.equal(karaokeAlbum.versionPenalty, 45);
  assert.equal(karaokeAlbum.clean, false);

  // 曲目本身是 Live：候选也是 Live → clean；候选是录音室版 → 缺失 Live 词 → 降级
  const liveTrack = { title: '晴天 (Live)', artist: '周杰伦', durationMs: 249760 };
  const liveSame = scoreCandidate(liveTrack, { title: '晴天 (Live)', artist: '周杰伦', durationMs: 249760 });
  assert.equal(liveSame.clean, true);
  const studioForLiveTrack = scoreCandidate(liveTrack, { title: '晴天', artist: '周杰伦', durationMs: 249760 });
  assert.equal(studioForLiveTrack.versionConflict, true);
  assert.equal(studioForLiveTrack.clean, false);
  assert.equal(studioForLiveTrack.downgrade, true);
  assert.equal(studioForLiveTrack.score, 90); // 60 + 25 + 15 - 10
});

test('scoreCandidate：英文歌版本词 — Remix / Acoustic / Live 专辑 / 语言版 / Duet', () => {
  const shape = { title: 'Shape of You', artist: 'Ed Sheeran', durationMs: 233712 };
  const remix = scoreCandidate(shape, { title: 'Shape Of You (Galantis Extended Remix)', artist: 'Ed Sheeran / Galantis', durationMs: 235415 });
  assert.equal(remix.titleSim, 1);
  assert.equal(remix.artistState, 'match');
  assert.equal(remix.artistScore, 22);
  assert.equal(remix.versionConflict, true);
  assert.equal(remix.score, 72); // 60 + 22 + 15 - 25(remix)
  assert.equal(remix.clean, false);
  assert.equal(remix.downgrade, true);

  const acoustic = scoreCandidate(shape, { title: 'Shape of You (Acoustic)', artist: 'Ed Sheeran', durationMs: 223573 });
  assert.equal(acoustic.versionConflict, true);
  assert.equal(acoustic.versionPenalty, 8);
  assert.equal(acoustic.durationScore, -20);
  assert.equal(acoustic.score, 57);
  assert.equal(acoustic.clean, false);
  assert.equal(acoustic.downgrade, true);

  const liveAlbum = scoreCandidate(shape, { title: 'Shape of You', artist: 'Ed Sheeran', album: '+-=÷× (Tour Collection: Live)', durationMs: 233712 });
  assert.equal(liveAlbum.versionConflict, true);
  assert.equal(liveAlbum.score, 88);
  assert.equal(liveAlbum.clean, false);

  const jp = { title: 'Lemon', artist: '米津玄師', durationMs: 255000 };
  const english = scoreCandidate(jp, { title: 'Lemon (English Version)', artist: '米津玄師', durationMs: 255000 });
  assert.equal(english.titleSim, 1);
  assert.equal(english.versionConflict, true);
  assert.equal(english.score, 65); // 60 + 25 + 15 - 35
  assert.equal(english.clean, false);
  assert.equal(english.downgrade, true);

  const duet = scoreCandidate({ title: "Where's My Love", artist: 'SYML', durationMs: 206000 }, { title: "Where's My Love (Duet)", artist: 'SYML / Lily Kershaw', durationMs: 201520 });
  assert.equal(duet.versionConflict, true);
  assert.equal(duet.clean, false);
  assert.equal(duet.downgrade, true);

  assert.deepEqual([...extractVersionTokens('晴天 (Live) (Remastered 2020)')].sort(), ['live', 'remaster'].sort());
  assert.deepEqual([...extractVersionTokens('Shape Of You (Galantis Extended Remix)')], ['remix']);
});

test('标题相似度：归一化、括号、feat.、Remaster、破折号后缀', () => {
  const sim = (a, b, artist = '') => titleSimilarity(a, b, artist);
  assert.equal(sim('Shape of You', 'Shape Of You'), 1);
  assert.equal(sim('Shape of You', 'Ｓｈａｐｅ ｏｆ Ｙｏｕ'), 1);
  assert.equal(sim('Shape of You', 'Shape of You (feat. Someone)'), 1);
  assert.equal(sim('Shape of You', 'Shape of You (Remastered 2020)'), 1);
  assert.equal(sim('Shape of You', 'Shape of You - Acoustic'), 1);
  assert.equal(sim('Shape of You', 'Shape of You - Galantis Remix'), 1);
  assert.equal(sim('晴天', '晴天（原唱：周杰伦）'), 1);
  assert.equal(sim('晴天', '晴天 - Live'), 1);
  assert.equal(sim('晴天', '晴天 (Live at Wembley)'), 1);
  assert.equal(sim('晴天', '晴天 (2022周杰伦线上歌友会现场)'), 1);
  assert.equal(sim('晴天', '《晴天》'), 1);
  assert.equal(sim('周杰伦-晴天', '晴天'), 1);
  assert.equal(sim('晴天', '周杰伦-晴天'), 1);
  // 多出的部分正是曲目歌手名 → 视为同一标题（resolve 时会把 track.artist 传进来）
  assert.equal(sim('晴天', '晴天周杰伦', '周杰伦'), 0.98);
  assert.equal(sim('Shape of You', 'Shape of You Ed Sheeran', 'Ed Sheeran'), 0.98);
  // 不提供歌手信息时，多出的实义汉字不被当成无害 → 按 bigram 相似度（0.4）并封顶
  assert.equal(titleSimilarity('晴天', '晴天周杰伦', ''), 0.4);
  assert.equal(sim('Despacito', 'Despacito (feat. Daddy Yankee)'), 1);
  assert.equal(sim('Can\'t Stop', "Can't Stop"), 1);
  // 包含关系但多出实义字符 → 相似度封顶 min(bigram Dice, 0.7)，不当作同一首
  assert.equal(sim('晴天', '晴天娃娃'), 0.5);
  assert.ok(sim('Battle Cries', 'Battle') < 0.8); // 原始 bigram 相似度约 0.667，且封顶 0.7
  assert.equal(sim('Idea 10', 'Idea 1'), 0.7);
  assert.equal(sim('A Thousand Years', 'A Thousand Years, Pt. 2'), 0.7);
  assert.equal(sim('Lemon', 'Lemonade'), 0.7);
  // 低相似度
  assert.ok(sim('晴天', '晴天娃娃') < 0.8);
  assert.equal(sim('', '晴天'), 0);
});

test('scoreCandidate：短标题/包含关系不会被误判为同一首（Battle / Idea 10 / 晴天娃娃）', () => {
  const battle = scoreCandidate({ title: 'Battle Cries', artist: 'The Amazing Devil', durationMs: 263000 }, { title: 'Battle', artist: 'Dance With The Dead', durationMs: 255848 });
  assert.equal(battle.titleOk, false);
  assert.equal(battle.clean, false);
  assert.equal(battle.downgrade, false);

  const idea = scoreCandidate({ title: 'Idea 10', artist: 'Gibran Alcocer', durationMs: 155000 }, { title: 'Idea 1', artist: 'Gibran Alcocer', durationMs: 154536 });
  assert.equal(idea.titleOk, false);
  assert.equal(idea.clean, false);
  assert.equal(idea.downgrade, false);

  const doll = scoreCandidate(SUNNY_TRACK, { title: '晴天娃娃', artist: '江语晨', durationMs: 149026 });
  assert.equal(doll.titleOk, false);
  assert.equal(doll.clean, false);
  assert.equal(doll.downgrade, false);

  // 正确的「晴天」候选当然通过
  const ok = scoreCandidate(SUNNY_TRACK, { title: '晴天', artist: '周杰伦', durationMs: 269000 });
  assert.equal(ok.clean, true);
});

test('scoreCandidate：歌手仅部分相似（Coffee feat. 10keys / Never Forget 翻唱）只进入降级候选', () => {
  const coffee = scoreCandidate({ title: 'Coffee', artist: 'Jack Stauber', durationMs: 187000 }, { title: 'Coffee(Feat.10keys)', artist: '10keys beats / Yedi', durationMs: 186958 });
  assert.equal(coffee.titleSim, 1);
  assert.equal(coffee.artistState, 'partial');
  assert.equal(coffee.clean, false);
  assert.equal(coffee.downgrade, true);

  const never = scoreCandidate({ title: 'Never Forget', artist: "Martin O'Donnell", durationMs: 240000 }, { title: 'Never Forget (Nicky Romero Extended Edit)', artist: 'Trilane / Tom Noah / Nicky Romero', durationMs: 249155 });
  assert.equal(never.clean, false);
  assert.equal(never.downgrade, true);
});

// ═════════════════════════════ 二、fetchById：网易云 ═════════════════════════════

test('fetchById：网易云 186016 → 标准化 bundle、翻译/罗马音对齐、封面 https、写入磁盘缓存', async () => {
  const { svc, mock, dir } = makeEnv(makeWorld({
    songs: [neSong(186016, '晴天', '周杰伦', { album: '叶惠美', durationMs: 269000, albumArt: 'http://p1.music.126.net/cover.jpg' })],
    lyrics: { 186016: neLyric(SUNNY_LRC, { translation: SUNNY_TLYRIC, romaji: '[00:28.900]gu shi de xiao huang hua' }) },
  }));
  const bundle = await svc.fetchById('netease', 186016);
  assert.equal(bundle.provider, 'netease');
  assert.equal(bundle.providerName, '网易云音乐');
  assert.equal(bundle.id, '186016');
  assert.equal(bundle.title, '晴天');
  assert.equal(bundle.artist, '周杰伦');
  assert.equal(bundle.album, '叶惠美');
  assert.equal(bundle.durationMs, 269000);
  assert.equal(bundle.albumArt, 'https://p1.music.126.net/cover.jpg');
  assert.equal(bundle.synced, true);
  assert.equal(bundle.instrumental, false);
  assert.equal(bundle.rawLrc, SUNNY_LRC);
  assert.equal(typeof bundle.fetchedAt, 'number');
  assert.equal(bundle.offsetMs, 0);
  assert.deepEqual(bundle.meta, { title: '晴天', artist: '周杰伦', album: '叶惠美', by: '', offsetMs: 0 });
  assert.deepEqual(bundle.lines, [
    { timeMs: 0, text: '作词 : 周杰伦', translation: '', romaji: '' },
    { timeMs: 1000, text: '作曲 : 周杰伦', translation: '', romaji: '' },
    { timeMs: 28900, text: '故事的小黄花', translation: 'The little yellow flower', romaji: 'gu shi de xiao huang hua' },
    { timeMs: 32380, text: '从出生那年就飘着', translation: 'Drifting since the day I was born', romaji: '' },
  ]);
  // 请求参数正确
  assert.equal(mock.callsOf('neteaseLyric')[0].id, '186016');
  assert.equal(mock.callsOf('neteaseLyric')[0].lv, '1');
  assert.equal(mock.callsOf('neteaseLyric')[0].tv, '1');
  assert.equal(mock.callsOf('neteaseLyric')[0].rv, '1');
  assert.equal(mock.callsOf('neteaseDetail')[0].ids, '[186016]');

  // 磁盘缓存：cacheDir/netease-186016.json，TTL 7 天
  const file = path.join(dir, 'netease-186016.json');
  assert.equal(fs.existsSync(file), true);
  const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(cache.negative, undefined);
  assert.equal(cache.bundle.id, '186016');
  assert.equal(cache.expiresAt - cache.cachedAt, 7 * DAY_MS);
  assert.deepEqual(cache.bundle.lines, bundle.lines);
});

test('fetchById：内存缓存命中、返回独立副本；新实例读磁盘缓存；不重复请求', async () => {
  const { svc, mock, dir } = makeEnv(sunnyWorld());
  const first = await svc.fetchById('netease', '186016');
  assert.equal(mock.callsOf('neteaseLyric').length, 1);
  const second = await svc.fetchById('netease', '186016');
  assert.equal(mock.callsOf('neteaseLyric').length, 1);
  assert.equal(mock.callsOf('neteaseDetail').length, 1);
  assert.deepEqual(second.lines, first.lines);
  assert.notEqual(first, second);
  assert.notEqual(first.lines, second.lines);
  first.lines[0].text = '被调用方修改';
  first.title = '被调用方修改';
  const third = await svc.fetchById('netease', '186016');
  assert.equal(third.lines[0].text, '作词 : 周杰伦');
  assert.equal(third.title, '晴天');

  // 新实例（模拟重启）读磁盘，不再请求网络
  const { svc: svc2 } = extraService(dir, mock);
  const fromDisk = await svc2.fetchById('netease', '186016');
  assert.equal(mock.callsOf('neteaseLyric').length, 1);
  assert.equal(mock.callsOf('neteaseDetail').length, 1);
  assert.deepEqual(fromDisk.lines, third.lines);
  assert.equal(fromDisk.fetchedAt, third.fetchedAt);
});

test('fetchById：网易云纯音乐（nolyric:true 与「纯音乐，请欣赏」LRC）', async () => {
  const { svc } = makeEnv(makeWorld({
    songs: [neSong(9001, '纯音乐曲', '某人', { durationMs: 180000 }), neSong(9002, '纯音乐曲2', '某人', { durationMs: 180000 })],
    lyrics: {
      9001: { code: 200, nolyric: true },
      9002: neLyric('[00:00.00]纯音乐，请欣赏'),
    },
  }));
  const a = await svc.fetchById('netease', '9001');
  assert.equal(a.instrumental, true);
  assert.equal(a.synced, false);
  assert.deepEqual(a.lines, []);
  assert.equal(a.rawLrc, '');
  assert.equal(a.title, '纯音乐曲');

  const b = await svc.fetchById('netease', '9002');
  assert.equal(b.instrumental, true);
  assert.equal(b.synced, true);
  assert.deepEqual(b.lines, []);
  assert.equal(b.rawLrc, '[00:00.00]纯音乐，请欣赏');
});

test('fetchById：无歌词 / uncollected / 占位行 → LYRIC_NOT_FOUND，并做短期负缓存', async () => {
  let clock = 1_800_000_000_000;
  const { svc, mock, dir } = makeEnv(makeWorld({
    songs: [neSong(9101, '无词1', '甲'), neSong(9102, '无词2', '甲'), neSong(9103, '占位', '甲'), neSong(9104, '无词4', '甲')],
    lyrics: {
      9101: neLyric(''),
      9102: { code: 200, uncollected: true },
      9103: neLyric('[00:00.00]暂无歌词'),
      9104: neLyric('   '),
    },
  }), { service: { now: () => clock } });

  await assert.rejects(svc.fetchById('netease', '9101'), (err) => err.code === 'LYRIC_NOT_FOUND' && /没有该歌曲的歌词/.test(err.message));
  await assert.rejects(svc.fetchById('netease', '9102'), (err) => err.code === 'LYRIC_NOT_FOUND' && /未收录/.test(err.message));
  await assert.rejects(svc.fetchById('netease', '9103'), (err) => err.code === 'LYRIC_NOT_FOUND' && /占位/.test(err.message));
  await assert.rejects(svc.fetchById('netease', '9104'), (err) => err.code === 'LYRIC_NOT_FOUND');
  assert.equal(mock.callsOf('neteaseLyric').length, 4);

  const file = path.join(dir, 'netease-9101.json');
  const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(cached.negative, true);
  assert.equal(cached.code, 'LYRIC_NOT_FOUND');
  assert.equal(cached.expiresAt - cached.cachedAt, 10 * 60 * 1000);

  // 负缓存命中：不再请求网络，错误带 cached 标记
  await assert.rejects(svc.fetchById('netease', '9101'), (err) => err.code === 'LYRIC_NOT_FOUND' && err.cached === true);
  assert.equal(mock.callsOf('neteaseLyric').length, 4);

  // 负缓存 TTL 过期后重新请求
  clock += 10 * 60 * 1000 + 1;
  await assert.rejects(svc.fetchById('netease', '9101'), (err) => err.code === 'LYRIC_NOT_FOUND' && !err.cached);
  assert.equal(mock.callsOf('neteaseLyric').length, 5);
});

test('fetchById：网易云风控 code=-460 / HTTP 502 / 空响应 / 非 JSON → PROVIDER_ERROR（不写负缓存，带中文原因）', async () => {
  const { svc, mock, dir } = makeEnv(makeWorld({
    songs: [neSong(9201, 'A', '甲'), neSong(9202, 'B', '甲'), neSong(9203, 'C', '甲'), neSong(9204, 'D', '甲'), neSong(9205, 'E', '甲')],
    neteaseLyric: ({ id }) => {
      if (id === '9201') return { code: -460, message: 'Cheating' };
      if (id === '9202') return { __http: 502, body: '<html>bad gateway</html>' };
      if (id === '9203') return { __http: 200, body: '' };
      if (id === '9204') return { __http: 200, body: '<html>not json</html>' };
      return { code: 200, lrc: { lyric: '[00:01.00]OK' } };
    },
  }));

  await assert.rejects(svc.fetchById('netease', '9201'), (err) => err.code === 'PROVIDER_ERROR' && /-460/.test(err.message) && /风控/.test(err.message));
  await assert.rejects(svc.fetchById('netease', '9202'), (err) => err.code === 'PROVIDER_ERROR' && /HTTP 502/.test(err.message));
  await assert.rejects(svc.fetchById('netease', '9203'), (err) => err.code === 'PROVIDER_ERROR' && /空响应/.test(err.message));
  await assert.rejects(svc.fetchById('netease', '9204'), (err) => err.code === 'PROVIDER_ERROR' && /非 JSON/.test(err.message));
  // 错误不写负缓存；再次调用仍会请求网络
  assert.equal(mock.callsOf('neteaseLyric').length, 4);
  assert.equal(fs.existsSync(path.join(dir, 'netease-9201.json')), false);
  await assert.rejects(svc.fetchById('netease', '9201'), (err) => err.code === 'PROVIDER_ERROR');
  assert.equal(mock.callsOf('neteaseLyric').length, 5);
});

test('fetchById：网易云详情接口失败不影响歌词（元数据回退到 LRC 标签）', async () => {
  const { svc, mock } = makeEnv(makeWorld({
    songs: [neSong(9301, '详情会失败', '甲', { durationMs: 100000 })],
    lyrics: { 9301: neLyric('[ti:LRC 标题]\n[ar:LRC 歌手]\n[al:LRC 专辑]\n[00:01.00]歌词') },
    neteaseDetail: () => ({ __http: 500, body: 'boom' }),
  }));
  const bundle = await svc.fetchById('netease', '9301');
  assert.equal(bundle.title, 'LRC 标题');
  assert.equal(bundle.artist, 'LRC 歌手');
  assert.equal(bundle.album, 'LRC 专辑');
  assert.equal(bundle.durationMs, null);
  assert.equal(bundle.albumArt, null);
  assert.equal(bundle.lines[0].text, '歌词');
  assert.equal(mock.callsOf('neteaseDetail').length, 1);
});

test('fetchById：无效 ID / 未注册来源 → PROVIDER_ERROR；不发起网络请求', async () => {
  const { svc, mock } = makeEnv(sunnyWorld());
  await assert.rejects(svc.fetchById('netease', 'abc'), (err) => err.code === 'PROVIDER_ERROR' && /无效/.test(err.message));
  await assert.rejects(svc.fetchById('netease', ''), (err) => err.code === 'PROVIDER_ERROR' && /缺少歌词 ID/.test(err.message));
  await assert.rejects(svc.fetchById('spotify', '1'), (err) => err.code === 'PROVIDER_ERROR' && /未注册|未启用/.test(err.message));
  await assert.rejects(svc.fetchById('qq', 'abc'), (err) => err.code === 'PROVIDER_ERROR' && /未注册|未启用/.test(err.message));
  assert.equal(mock.callsOf('neteaseLyric').length, 0);
  assert.equal(mock.callsOf('neteaseSearch').length, 0);
});

test('fetchById：网易云请求超时（AbortController）→ PROVIDER_ERROR 超时', async () => {
  const { svc } = makeEnv(makeWorld({
    songs: [neSong(9401, '超时', '甲')],
    neteaseLyric: () => ({ __hang: true }),
    neteaseDetail: () => ({ __hang: true }),
  }), { service: { requestTimeoutMs: 50 } });
  const started = Date.now();
  await assert.rejects(svc.fetchById('netease', '9401'), (err) => err.code === 'PROVIDER_ERROR' && /超时（50ms）/.test(err.message));
  assert.ok(Date.now() - started < 2000);
});

// ═════════════════════════════ 三、fetchById：LRCLIB ═════════════════════════════

test('fetchById：LRCLIB → 优先 syncedLyrics；无封面；时长秒转毫秒；写缓存', async () => {
  const { svc, mock, dir } = makeEnv(makeWorld({
    lrGet: {
      7920568: lrRecord(7920568, '晴天', '周杰伦', {
        albumName: '葉惠美', duration: 270,
        syncedLyrics: '[00:28.90]故事的小黄花\n[00:32.38]从出生那年就飘着',
        plainLyrics: '故事的小黄花\n从出生那年就飘着',
      }),
    },
  }));
  const bundle = await svc.fetchById('lrclib', '7920568');
  assert.equal(bundle.provider, 'lrclib');
  assert.equal(bundle.providerName, 'LRCLIB');
  assert.equal(bundle.id, '7920568');
  assert.equal(bundle.title, '晴天');
  assert.equal(bundle.artist, '周杰伦');
  assert.equal(bundle.album, '葉惠美');
  assert.equal(bundle.durationMs, 270000);
  assert.equal(bundle.albumArt, null);
  assert.equal(bundle.synced, true);
  assert.equal(bundle.instrumental, false);
  assert.equal(bundle.lines.length, 2);
  assert.equal(bundle.lines[0].timeMs, 28900);
  assert.equal(bundle.rawLrc.includes('[00:28.90]'), true);
  assert.equal(fs.existsSync(path.join(dir, 'lrclib-7920568.json')), true);
  assert.equal(mock.callsOf('lrclibGet').length, 1);
});

test('fetchById：LRCLIB 纯文本 / instrumental / syncedLyrics 无时间戳时退回 plainLyrics', async () => {
  const { svc } = makeEnv(makeWorld({
    lrGet: {
      1: lrRecord(1, '纯文本歌', '甲', { duration: 200, plainLyrics: '第一句\n第二句' }),
      2: lrRecord(2, '纯音乐', '甲', { duration: 180, instrumental: true }),
      3: lrRecord(3, '伪同步', '甲', { duration: 200, syncedLyrics: '没有时间戳的同步字段', plainLyrics: '真正的纯文本' }),
      4: lrRecord(4, '伪同步无纯文本', '甲', { duration: 200, syncedLyrics: '只有一行文字' }),
      5: lrRecord(5, '双语', '甲', { duration: 200, syncedLyrics: '[00:01.00]Hello', plainLyrics: 'Hello' }),
    },
  }));
  const plain = await svc.fetchById('lrclib', '1');
  assert.equal(plain.synced, false);
  assert.deepEqual(plain.lines, [
    { timeMs: 0, text: '第一句', translation: '', romaji: '' },
    { timeMs: 0, text: '第二句', translation: '', romaji: '' },
  ]);

  const inst = await svc.fetchById('lrclib', '2');
  assert.equal(inst.instrumental, true);
  assert.equal(inst.synced, false);
  assert.deepEqual(inst.lines, []);
  assert.equal(inst.rawLrc, '');

  const fakeSynced = await svc.fetchById('lrclib', '3');
  assert.equal(fakeSynced.rawLrc, '真正的纯文本');
  assert.equal(fakeSynced.synced, false);
  assert.equal(fakeSynced.lines[0].text, '真正的纯文本');

  const onlyPlainText = await svc.fetchById('lrclib', '4');
  assert.equal(onlyPlainText.synced, false);
  assert.equal(onlyPlainText.lines[0].text, '只有一行文字');

  const synced = await svc.fetchById('lrclib', '5');
  assert.equal(synced.synced, true);
  assert.equal(synced.lines[0].timeMs, 1000);
  assert.equal(synced.rawLrc, '[00:01.00]Hello');
});

test('fetchById：LRCLIB 404 → LYRIC_NOT_FOUND + 负缓存；429 → PROVIDER_ERROR 限流；无效 ID 不请求', async () => {
  const { svc, mock, dir } = makeEnv(makeWorld({
    lrclibGet: ({ id }) => {
      if (id === '404') return { __http: 404, body: { statusCode: 404, message: 'Not Found' } };
      if (id === '429') return { __http: 429, body: { statusCode: 429, message: 'Too Many Requests' } };
      return lrRecord(Number(id), 'X', 'Y', { duration: 100, plainLyrics: 'x' });
    },
  }));
  await assert.rejects(svc.fetchById('lrclib', '404'), (err) => err.code === 'LYRIC_NOT_FOUND' && /未收录/.test(err.message));
  assert.equal(fs.existsSync(path.join(dir, 'lrclib-404.json')), true);
  await assert.rejects(svc.fetchById('lrclib', '404'), (err) => err.code === 'LYRIC_NOT_FOUND' && err.cached === true);
  assert.equal(mock.callsOf('lrclibGet').length, 1);

  await assert.rejects(svc.fetchById('lrclib', '429'), (err) => err.code === 'PROVIDER_ERROR' && /HTTP 429/.test(err.message) && /限流/.test(err.message));
  await assert.rejects(svc.fetchById('lrclib', 'abc'), (err) => err.code === 'PROVIDER_ERROR' && /无效/.test(err.message));
  assert.equal(mock.callsOf('lrclibGet').length, 2);
});

test('fetchById：LRCLIB 记录无歌词且非纯音乐 → LYRIC_NOT_FOUND', async () => {
  const { svc } = makeEnv(makeWorld({
    lrGet: { 77: lrRecord(77, '空记录', '甲', { duration: 100, syncedLyrics: null, plainLyrics: null, instrumental: false }) },
  }));
  await assert.rejects(svc.fetchById('lrclib', '77'), (err) => err.code === 'LYRIC_NOT_FOUND' && /没有可用/.test(err.message));
});

// ═════════════════════════════ 四、search（公共搜索） ═════════════════════════════

test('search：网易云「晴天 周杰伦」按匹配重排 → 186016 第一；封面/字段/缓存/limit 正确', async () => {
  const { svc, mock } = makeEnv(sunnyWorld());
  const list = await svc.search('netease', '晴天 周杰伦', { limit: 3 });
  assert.equal(list.length, 3);
  assert.deepEqual(Object.keys(list[0]).sort(), ['album', 'albumArt', 'artist', 'durationMs', 'id', 'provider', 'providerName', 'title']);
  assert.equal(list[0].provider, 'netease');
  assert.equal(list[0].providerName, '网易云音乐');
  // 原唱 186016 排第一（虽然上游原始顺序把它排在第 7 位、前面全是翻唱/原唱标注/版本曲）
  assert.equal(list[0].id, '186016');
  assert.equal(list[0].title, '晴天');
  assert.equal(list[0].artist, '周杰伦');
  assert.equal(list[0].album, '叶惠美');
  assert.equal(list[0].durationMs, 269000);
  assert.equal(list[0].albumArt.startsWith('https://'), true);
  // 紧接着是降级的 Live 版本（同歌手），再之后才是歌手不符的翻唱等
  assert.deepEqual(list.slice(1).map((c) => c.id), ['1400394251', '185956']);
  assert.equal(list.slice(1).every((c) => c.artist === '周杰伦'), true);
  assert.equal(mock.callsOf('neteaseSearch')[0].q, '晴天 周杰伦');
  // 内部拉 100 条候选池（而不是只拉 limit 条）
  assert.equal(mock.callsOf('neteaseSearch')[0].limit, 100);
  // 候选字段齐全 → 不需要调用详情补全
  assert.equal(mock.callsOf('neteaseDetail').length, 0);

  // 缓存命中（不重复请求）；修改返回值不影响缓存
  list[0].title = '被修改';
  list.pop();
  const again = await svc.search('netease', '晴天 周杰伦', { limit: 3 });
  assert.equal(again.length, 3);
  assert.equal(again[0].title, '晴天');
  assert.equal(again[0].id, '186016');
  assert.equal(mock.callsOf('neteaseSearch').length, 1);

  // limit 只影响返回条数（夹在 1..20）：默认 8，过大→8（全量候选只有 9 条）
  const defaultLimit = await svc.search('netease', '晴天');
  assert.equal(defaultLimit.length, 8);
  const bigLimit = await svc.search('netease', '晴天', { limit: 999 });
  assert.equal(bigLimit.length, 9); // 候选池共 9 条
  const one = await svc.search('netease', '晴天', { limit: 1 });
  assert.equal(one.length, 1);
  assert.equal(one[0].id, '186016');
  // 每次仍只拉 100 条候选池
  assert.deepEqual(mock.callsOf('neteaseSearch').slice(1).map((c) => c.limit), [100, 100, 100]);
  assert.equal(mock.callsOf('neteaseSearch').length, 4);
  assert.deepEqual(await svc.search('netease', '   '), []);
  assert.equal(mock.callsOf('neteaseSearch').length, 4);
});

test('search：排序对锁定友好 — 原唱 → Live 降级 → 翻唱/钢琴版/原唱标注靠后；全部候选都返回', async () => {
  const { svc } = makeEnv(sunnyWorld());
  const all = await svc.search('netease', '晴天 周杰伦', { limit: 20 });
  assert.equal(all.length, 9);
  const ids = all.map((c) => c.id);
  // 原唱第一；两位「周杰伦」的 Live 版紧随其后；纯音乐版（冲突最重）排在后面
  assert.equal(ids[0], '186016');
  assert.deepEqual(ids.slice(0, 3), ['186016', '1400394251', '185956']);
  assert.ok(ids.indexOf('2154185723') > ids.indexOf('185956'));
  // 带「原唱」「女声版」「钢琴版」标注的翻唱全部排在原唱之后
  for (const bad of ['2668397359', '2653714443', '1945894789']) {
    assert.ok(ids.indexOf(bad) > 0, bad);
  }
  const byId = new Map(all.map((c) => [c.id, c]));
  assert.equal(byId.get('2668397359').title, '晴天 (原唱 周杰伦)');
  // 返回项只含契约字段，不泄露内部 popularity
  for (const c of all) {
    assert.deepEqual(Object.keys(c).sort(), ['album', 'albumArt', 'artist', 'durationMs', 'id', 'provider', 'providerName', 'title']);
  }
});

test('search：查询解析 — 歌手在前、带版本词、仅歌名、多词英文歌名', async () => {
  const { parseSearchQuery } = _internal;

  // 解析结果包含正向与反向的「歌名/歌手」解释，版本词被摘出并追加到歌名
  const q1 = parseSearchQuery('晴天 周杰伦');
  assert.deepEqual(q1.tokens, ['晴天', '周杰伦']);
  assert.ok(q1.interpretations.some((i) => i.title === '晴天' && i.artist === '周杰伦'));
  assert.ok(q1.interpretations.some((i) => i.title === '周杰伦' && i.artist === '晴天'));
  assert.deepEqual(q1.structuredFallbacks, [{ title: '晴天', artist: '周杰伦' }, { title: '周杰伦', artist: '晴天' }]);

  const q2 = parseSearchQuery('晴天 周杰伦 Live');
  assert.deepEqual(q2.versionPhrases, ['live']);
  assert.ok(q2.interpretations.some((i) => i.title === '晴天 (live)' && i.artist === '周杰伦'));

  const q3 = parseSearchQuery('Shape of You Ed Sheeran');
  // 解释里的 token 经过 normalizeForMatch（小写）；打分时双方都已归一，不影响匹配
  assert.ok(q3.interpretations.some((i) => i.title === 'shape of you' && i.artist === 'ed sheeran'));

  // 歌手在前的查询同样命中 186016
  const env = makeEnv(sunnyWorld());
  const reversed = await env.svc.search('netease', '周杰伦 晴天', { limit: 1 });
  assert.equal(reversed[0].id, '186016');
  assert.equal(env.mock.callsOf('neteaseSearch')[0].q, '周杰伦 晴天');

  // 带版本词的查询：Live 版优先，原唱录音室版不再排第一
  const liveFirst = await env.svc.search('netease', '晴天 周杰伦 Live', { limit: 3 });
  assert.deepEqual(liveFirst.slice(0, 2).map((c) => c.id), ['1400394251', '185956']);
  assert.equal(liveFirst[2].id, '186016');

  // 仅歌名：标题完全一致的干净候选（按热度/原始顺序）排在翻唱/钢琴版之前
  const titleOnly = await env.svc.search('netease', '晴天', { limit: 3 });
  assert.deepEqual(titleOnly.map((c) => c.id), ['186016', '3443412579', '3440441479']);
  assert.equal(env.mock.callsOf('neteaseSearch').at(-1).q, '晴天');

  // 没有可解析实义 token 的查询（纯版本词/标点）不崩溃，退回原始顺序
  const punctuation = await env.svc.search('netease', '？！', { limit: 2 });
  assert.ok(Array.isArray(punctuation));
});

test('search：候选缺封面/时长时调用详情补全（网易云 enrich），补全后仍只返回契约字段', async () => {
  const { svc, mock } = makeEnv(makeWorld({
    songs: [
      neSong(8888, '晴天', '周杰伦', { durationMs: 0, albumArt: '', popularity: 100 }),
      neSong(8889, '晴天', '周杰伦', { durationMs: 269000, albumArt: 'http://p1.music.126.net/ok.jpg', popularity: 90 }),
    ],
    neteaseDetail: ({ ids }) => {
      // ids 形如 [8888,8889]；只补缺失的 8888
      const idSet = new Set(String(ids).replace(/[^\d,]/g, '').split(',').filter(Boolean));
      const songs = [];
      if (idSet.has('8888')) songs.push(neSong(8888, '晴天', '周杰伦', { durationMs: 269000, albumArt: 'http://p2.music.126.net/filled.jpg' }));
      return { code: 200, songs };
    },
  }));
  const list = await svc.search('netease', '晴天 周杰伦', { limit: 2 });
  assert.equal(list[0].id, '8888');
  assert.equal(list[0].durationMs, 269000);
  assert.equal(list[0].albumArt, 'https://p2.music.126.net/filled.jpg');
  assert.equal(list[1].id, '8889');
  assert.equal(mock.callsOf('neteaseDetail').length, 1);
  assert.equal(mock.callsOf('neteaseDetail')[0].ids, '[8888]'); // 只为缺失字段的候选请求详情
  assert.deepEqual(Object.keys(list[0]).sort(), ['album', 'albumArt', 'artist', 'durationMs', 'id', 'provider', 'providerName', 'title']);
});

test('search：LRCLIB 候选按查询重排（翻唱靠后）；q 为空时用结构化查询兜底', async () => {
  // 上游 q 顺序：翻唱在前、原唱在后 → 重排后原唱（周杰伦）第一
  const env = makeEnv(makeWorld({
    lrclibSearch: ({ q, trackName, artistName }) => {
      if (q === '晴天 周杰伦') {
        return [
          lrRecord(222, '晴天', '某翻唱', { duration: 200, syncedLyrics: '[00:01.00]cover' }),
          lrRecord(333, '晴天 (Live)', '周杰伦', { duration: 299, syncedLyrics: '[00:01.00]live' }),
          lrSunny(),
        ];
      }
      if (trackName === '晴天' && artistName === '周杰伦') return [lrSunny()];
      return [];
    },
  }));
  const list = await env.svc.search('lrclib', '晴天 周杰伦', { limit: 3 });
  assert.equal(list.length, 3);
  assert.equal(list[0].id, '7920568');
  assert.equal(list[0].artist, '周杰伦');
  assert.equal(list[0].albumArt, null);
  assert.deepEqual(list.map((c) => c.id), ['7920568', '333', '222']); // 原唱 → Live（降级）→ 翻唱
  assert.equal(env.mock.callsOf('lrclibSearch')[0].q, '晴天 周杰伦');

  // q 返回空 → 依次尝试结构化兜底：先 (title=晴天, artist=周杰伦) 命中
  const env2 = makeEnv(makeWorld({
    lrclibSearch: ({ q, trackName, artistName }) => {
      if (q) return [];
      if (trackName === '晴天' && artistName === '周杰伦') return [lrSunny()];
      return [];
    },
  }));
  const fallback = await env2.svc.search('lrclib', '晴天 周杰伦', { limit: 2 });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].id, '7920568');
  assert.deepEqual(env2.mock.callsOf('lrclibSearch').map((c) => [c.q, c.trackName, c.artistName]), [
    ['晴天 周杰伦', null, null],
    [null, '晴天', '周杰伦'],
  ]);
});

test('search：LRCLIB 自由文本（q 参数）、默认来源 netease、未知/禁用来源抛错', async () => {
  const { svc, mock } = makeEnv(makeWorld({
    lrclibSearch: ({ q, trackName }) => {
      if (q === '晴天 周杰伦') return [lrSunny(), lrRecord(2, '晴天', '某翻唱', { duration: 200, syncedLyrics: '[00:01.00]x' })];
      if (trackName) return [];
      return [];
    },
  }));
  const list = await svc.search('lrclib', '晴天 周杰伦', { limit: 2 });
  assert.equal(list.length, 2);
  assert.equal(list[0].provider, 'lrclib');
  assert.equal(list[0].providerName, 'LRCLIB');
  assert.equal(list[0].albumArt, null);
  assert.equal(list[1].durationMs, 200000);
  assert.equal(mock.callsOf('lrclibSearch')[0].q, '晴天 周杰伦');

  // providerId 为空时默认网易云
  const { svc: svc2, mock: mock2 } = makeEnv(sunnyWorld());
  const def = await svc2.search('', '晴天', { limit: 2 });
  assert.equal(def[0].provider, 'netease');
  assert.equal(mock2.callsOf('neteaseSearch').length, 1);

  await assert.rejects(svc.search('spotify', '晴天'), (err) => err.code === 'PROVIDER_ERROR' && /未注册|未启用/.test(err.message));
  await assert.rejects(svc.search('qq', '晴天'), (err) => err.code === 'PROVIDER_ERROR');
});

test('search：上游失败 → PROVIDER_ERROR；失败不缓存；熔断后直接拒绝', async () => {
  let fail = true;
  const handlers = makeWorld({
    neteaseSearch: () => {
      if (fail) return { __http: 503, body: 'unavailable' };
      return { code: 200, result: { songs: [neSong(1, '晴天', '周杰伦')], songCount: 1 } };
    },
    lrclibSearch: () => [],
  });
  const { svc, mock } = makeEnv(handlers, { service: { failureThreshold: 2, circuitCooldownMs: 500, now: () => 1_900_000_000_000 } });
  await assert.rejects(svc.search('netease', '晴天'), (err) => err.code === 'PROVIDER_ERROR' && /HTTP 503/.test(err.message));
  await assert.rejects(svc.search('netease', '晴天'), (err) => err.code === 'PROVIDER_ERROR');
  assert.equal(mock.callsOf('neteaseSearch').length, 2);
  assert.equal(svc.listProviders().find((p) => p.id === 'netease').available, false);
  await assert.rejects(svc.search('netease', '晴天'), (err) => err.code === 'PROVIDER_ERROR' && /熔断|不可用/.test(err.message));
  assert.equal(mock.callsOf('neteaseSearch').length, 2);
  // 冷却结束后恢复
  const clock = { value: 1_900_000_000_000 };
  const env2 = makeEnv(handlers, { service: { failureThreshold: 2, circuitCooldownMs: 500, now: () => clock.value } });
  await assert.rejects(env2.svc.search('netease', '晴天'), (err) => err.code === 'PROVIDER_ERROR');
  await assert.rejects(env2.svc.search('netease', '晴天'), (err) => err.code === 'PROVIDER_ERROR');
  assert.equal(env2.svc.listProviders().find((p) => p.id === 'netease').available, false);
  clock.value += 501;
  fail = false;
  assert.equal(env2.svc.listProviders().find((p) => p.id === 'netease').available, true);
  const ok = await env2.svc.search('netease', '晴天');
  assert.equal(ok[0].id, '1');
});

// ═════════════════════════════ 五、resolve：主链路与回退 ═════════════════════════════

test('resolve：晴天/周杰伦 → 网易云 186016（候选池 100 条重排，只 fetch 原唱，命中即停）', async () => {
  const { svc, mock } = makeEnv(sunnyWorld());
  const result = await svc.resolve(SUNNY_TRACK, { providerHint: 'netease', preferredProvider: 'auto' });
  assert.ok(result);
  assert.equal(result.provider, 'netease');
  assert.equal(result.providerName, '网易云音乐');
  assert.equal(result.id, '186016');
  assert.equal(result.matched, true);
  assert.equal(result.score, 100);
  assert.equal(result.title, '晴天');
  assert.equal(result.artist, '周杰伦');
  assert.equal(result.album, '叶惠美');
  assert.equal(result.durationMs, 269000);
  assert.equal(result.synced, true);
  assert.equal(result.instrumental, false);
  assert.equal(result.lines.length, 4);
  assert.equal(result.lines[2].text, '故事的小黄花');
  assert.equal(result.lines[2].translation, 'The little yellow flower');
  assert.deepEqual(result.attempts, [{ provider: 'netease', providerName: '网易云音乐', ok: true, reason: null }]);
  // 候选池一次拉 100 条（= candidateLimit 默认值），query 为 title artist，且不需要第二条 query
  assert.equal(mock.callsOf('neteaseSearch').length, 1);
  assert.equal(mock.callsOf('neteaseSearch')[0].q, '晴天 周杰伦');
  assert.equal(mock.callsOf('neteaseSearch')[0].limit, 100);
  // 只有原唱被 fetch；翻唱/Live/钢琴版/纯音乐均不请求歌词
  assert.deepEqual(mock.callsOf('neteaseLyric').map((c) => c.id), ['186016']);
  assert.equal(mock.callsOf('neteaseDetail').length, 1);
  // 命中后不再请求 LRCLIB
  assert.equal(mock.callsOf('lrclibSearch').length, 0);
  assert.equal(mock.callsOf('lrclibGet').length, 0);
});

test('resolve：搜索结果先 title artist，无结果再 title（记录搜索顺序）', async () => {
  const { svc, mock } = makeEnv(makeWorld({
    neteaseSearch: ({ q }) => {
      if (q === '晴天 周杰伦') return { code: 200, result: { songs: [], songCount: 0 } };
      if (q === '晴天') return { code: 200, result: { songs: [neSong(186016, '晴天', '周杰伦', { album: '叶惠美', durationMs: 269000 })], songCount: 1 } };
      return { code: 200, result: { songs: [], songCount: 0 } };
    },
    lyrics: { 186016: neLyric(SUNNY_LRC) },
  }));
  const result = await svc.resolve(SUNNY_TRACK);
  assert.ok(result);
  assert.equal(result.id, '186016');
  assert.equal(result.provider, 'netease');
  assert.deepEqual(mock.callsOf('neteaseSearch').map((c) => c.q), ['晴天 周杰伦', '晴天']);
  assert.deepEqual(result.attempts, [{ provider: 'netease', providerName: '网易云音乐', ok: true, reason: null }]);
});

test('resolve：干净候选逐个 fetch，直到拿到有效歌词（第一个候选无歌词/占位 → 继续下一个）', async () => {
  const { svc, mock } = makeEnv(makeWorld({
    songs: [
      neSong(1001, '晴天', '周杰伦', { durationMs: 269000 }),
      neSong(1002, '晴天', '周杰伦', { durationMs: 269000 }),
      neSong(1003, '晴天', '周杰伦', { durationMs: 269000 }),
    ],
    lyrics: {
      1001: neLyric(''),
      1002: neLyric('[00:00.00]暂无歌词'),
      1003: neLyric('[00:01.00]有效歌词'),
    },
  }));
  const result = await svc.resolve(SUNNY_TRACK);
  assert.ok(result);
  assert.equal(result.id, '1003');
  assert.equal(result.provider, 'netease');
  assert.equal(result.lines[0].text, '有效歌词');
  assert.deepEqual(mock.callsOf('neteaseLyric').map((c) => c.id), ['1001', '1002', '1003']);
  assert.deepEqual(result.attempts, [{ provider: 'netease', providerName: '网易云音乐', ok: true, reason: null }]);
});

test('resolve：网易云仅有降级候选（Live），LRCLIB 有干净同步歌词 → 选 LRCLIB（干净候选优先于降级候选）', async () => {
  const { svc, mock } = makeEnv(makeWorld({
    songs: [neSong(1400394251, '晴天 (Live)', '周杰伦', { durationMs: 249760 })],
    lyrics: { 1400394251: neLyric('[00:00.00]Live 歌词') },
    lrclibSearch: ({ trackName }) => (trackName === '晴天' ? [lrSunny()] : []),
    lrGet: { 7920568: lrSunny() },
  }));
  const result = await svc.resolve(SUNNY_TRACK);
  assert.ok(result);
  assert.equal(result.provider, 'lrclib');
  assert.equal(result.id, '7920568');
  assert.equal(result.synced, true);
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].provider, 'netease');
  assert.equal(result.attempts[0].ok, false);
  assert.match(result.attempts[0].reason, /仅有降级候选/);
  assert.match(result.attempts[0].reason, /晴天 \(Live\)/);
  assert.match(result.attempts[0].reason, /53/); // 60 + 25 - 20(时长差 19s) - 12(Live)
  assert.deepEqual(result.attempts[1], { provider: 'lrclib', providerName: 'LRCLIB', ok: true, reason: null });
  // 降级候选在 pass 1 不会被 fetch；LRCLIB 命中后直接返回，第二轮的降级候选也不再尝试
  assert.equal(mock.callsOf('neteaseLyric').length, 0);
});

test('resolve：干净候选全部失败后才进入降级轮（Live 版本歌词在第二轮命中）', async () => {
  const { svc, mock } = makeEnv(makeWorld({
    songs: [neSong(1400394251, '晴天 (Live)', '周杰伦', { durationMs: 249760 })],
    lyrics: { 1400394251: neLyric('[00:00.00]Live 歌词') },
    lrclibSearch: () => [],
  }));
  const result = await svc.resolve(SUNNY_TRACK);
  assert.ok(result);
  assert.equal(result.provider, 'netease');
  assert.equal(result.id, '1400394251');
  assert.equal(result.score, 53); // 60 + 25 - 20(时长差 19s) - 12(Live)
  assert.deepEqual(mock.callsOf('neteaseLyric').map((c) => c.id), ['1400394251']);
  // 纯文本兜底是在所有来源都找不到同步歌词后才返回的，因此 LRCLIB 的失败也会出现在 attempts
  assert.deepEqual(result.attempts, [
    { provider: 'netease', providerName: '网易云音乐', ok: true, reason: null },
    { provider: 'lrclib', providerName: 'LRCLIB', ok: false, reason: '未找到候选歌曲' },
  ]);
});

test('resolve：只有「原唱/翻唱/钢琴版」等带封面标记的候选 → 不采用，返回 null（不 fetch 歌词）', async () => {
  const { svc, mock } = makeEnv(makeWorld({
    songs: [
      neSong(2668397359, '晴天 (原唱 周杰伦)', 'RyaVocal', { durationMs: 270738 }),
      neSong(1945894789, '晴天 (钢琴版) [原唱: 周杰伦]', '纪钧瀚', { durationMs: 238098 }),
      neSong(2654241443, '晴天 (女声版)', 'GYBeat', { durationMs: 268750 }),
    ],
    lyrics: { 2668397359: neLyric('[00:00.00]翻唱歌词') },
    lrclibSearch: () => [],
  }));
  const result = await svc.resolve(SUNNY_TRACK);
  assert.equal(result, null);
  assert.equal(mock.callsOf('neteaseLyric').length, 0);
  assert.equal(mock.callsOf('lrclibGet').length, 0);
});

test('resolve：全部失败返回 null，并记录中文 attempts（候选不匹配 / 未找到候选）', async () => {
  const { svc, mock } = makeEnv(makeWorld({
    songs: [neSong(5001, '晴天娃娃', '江语晨', { durationMs: 149026 }), neSong(5002, '雨天', '孙燕姿', { durationMs: 269000 })],
    lrclibSearch: () => [],
  }));
  const result = await svc.resolve(SUNNY_TRACK);
  assert.equal(result, null);
  assert.equal(mock.callsOf('neteaseLyric').length, 0);
  // 失败结果不缓存：再次调用会重新搜索
  const logs = [];
  const { svc: svc2 } = makeEnv(makeWorld({ songs: [], lrclibSearch: () => [] }), { logger: createLogger(logs) });
  await svc2.resolve(SUNNY_TRACK);
  assert.ok(logs.some((l) => l.level === 'warn' && /未找到歌词/.test(l.message)));
});

test('resolve：attempts 中文诊断（不匹配 vs 未找到候选）', async () => {
  const { svc } = makeEnv(makeWorld({
    songs: [neSong(5001, '晴天娃娃', '江语晨', { durationMs: 149026 })],
    lrclibSearch: () => [],
  }));
  // 直接调用内部 _resolveTrack 不会有 resolve 缓存；通过 resolve 拿不到 attempts（返回 null），用 _resolveTrack 验证诊断
  const attemptsResult = await svc._resolveTrack({ title: '晴天', artist: '周杰伦', album: '叶惠美', durationMs: 269000, providerHint: null }, { providerHint: null, preferredProvider: 'auto', force: false });
  assert.equal(attemptsResult, null);

  // 通过一次成功结果的 attempts 观察另一个来源的失败原因
  const env = makeEnv(makeWorld({
    songs: [],
    lrclibSearch: ({ trackName }) => (trackName === '晴天' ? [lrSunny()] : []),
    lrGet: { 7920568: lrSunny() },
  }));
  const result = await env.svc.resolve(SUNNY_TRACK);
  assert.ok(result);
  assert.equal(result.provider, 'lrclib');
  assert.equal(result.attempts[0].provider, 'netease');
  assert.equal(result.attempts[0].ok, false);
  assert.equal(result.attempts[0].reason, '未找到候选歌曲');
});

test('resolve：网易云干净候选只有纯文本歌词 → 记兜底并继续找；LRCLIB 同步歌词胜出', async () => {
  const { svc, mock } = makeEnv(makeWorld({
    songs: [neSong(6001, '晴天', '周杰伦', { durationMs: 269000 })],
    lyrics: { 6001: neLyric('故事的小黄花\n从出生那年就飘着') },
    lrclibSearch: ({ trackName }) => (trackName === '晴天' ? [lrSunny()] : []),
    lrGet: { 7920568: lrSunny() },
  }));
  const result = await svc.resolve(SUNNY_TRACK);
  assert.ok(result);
  assert.equal(result.provider, 'lrclib');
  assert.equal(result.synced, true);
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].ok, false);
  assert.match(result.attempts[0].reason, /仅找到未同步歌词/);
  assert.deepEqual(result.attempts[1], { provider: 'lrclib', providerName: 'LRCLIB', ok: true, reason: null });
  assert.equal(mock.callsOf('neteaseLyric').length, 1);
  assert.equal(mock.callsOf('lrclibGet').length, 1);
});

test('resolve：所有来源都只有纯文本时，返回首个干净纯文本兜底（不进入降级轮）', async () => {
  const { svc, mock } = makeEnv(makeWorld({
    songs: [neSong(6001, '晴天', '周杰伦', { durationMs: 269000 }), neSong(6002, '晴天 (Live)', '周杰伦', { durationMs: 269000 })],
    lyrics: { 6001: neLyric('故事的小黄花\n从出生那年就飘着'), 6002: neLyric('[00:00.00]Live 歌词') },
    lrclibSearch: () => [],
  }));
  const result = await svc.resolve(SUNNY_TRACK);
  assert.ok(result);
  assert.equal(result.provider, 'netease');
  assert.equal(result.id, '6001');
  assert.equal(result.synced, false);
  assert.equal(result.score, 100);
  assert.equal(result.lines.length, 2);
  assert.equal(result.lines[0].timeMs, 0);
  assert.equal(result.lines[0].text, '故事的小黄花');
  assert.equal(mock.callsOf('neteaseLyric').length, 1);
  // 兜底在所有来源都尝试完之后才返回，因此 LRCLIB 的失败尝试也会列出
  assert.deepEqual(result.attempts, [
    { provider: 'netease', providerName: '网易云音乐', ok: true, reason: null },
    { provider: 'lrclib', providerName: 'LRCLIB', ok: false, reason: '未找到候选歌曲' },
  ]);
});

test('resolve：网易云返回纯音乐（nolyric / 纯音乐行）→ 若其他来源无同步歌词则返回 instrumental', async () => {
  const { svc } = makeEnv(makeWorld({
    songs: [neSong(7001, 'The Last of Us', 'Gustavo Santaolalla', { durationMs: 183600 })],
    lyrics: { 7001: { code: 200, nolyric: true } },
    lrclibSearch: () => [],
  }));
  const result = await svc.resolve({ title: 'The Last of Us', artist: 'Gustavo Santaolalla', durationMs: 183600 });
  assert.ok(result);
  assert.equal(result.provider, 'netease');
  assert.equal(result.instrumental, true);
  assert.equal(result.synced, false);
  assert.deepEqual(result.lines, []);
  assert.equal(result.matched, true);
  assert.equal(result.score, 100);

  // 另一来源有同步歌词时，纯音乐兜底让位给同步歌词
  const env = makeEnv(makeWorld({
    songs: [neSong(7001, 'The Last of Us', 'Gustavo Santaolalla', { durationMs: 183600 })],
    lyrics: { 7001: { code: 200, nolyric: true } },
    lrclibSearch: () => [lrRecord(88, 'The Last of Us', 'Gustavo Santaolalla', { duration: 184, syncedLyrics: '[00:01.00]real lyric' })],
    lrGet: { 88: lrRecord(88, 'The Last of Us', 'Gustavo Santaolalla', { duration: 184, syncedLyrics: '[00:01.00]real lyric' }) },
  }));
  const withLrc = await env.svc.resolve({ title: 'The Last of Us', artist: 'Gustavo Santaolalla', durationMs: 183600 });
  assert.ok(withLrc);
  assert.equal(withLrc.provider, 'lrclib');
  assert.equal(withLrc.attempts[0].ok, false);
  assert.match(withLrc.attempts[0].reason, /仅找到未同步歌词/);
});

test('resolve：歌手明显不符但歌名+时长吻合的候选仅作降级兜底；带「原唱/女声版」标记的即使时长吻合也排除', async () => {
  // 翻唱者无版本词：60 - 12 + 15 = 63 → 降级候选，pass 2 采用
  const mismatchOnly = makeEnv(makeWorld({
    songs: [neSong(8001, '晴天', '翻唱者甲', { durationMs: 269000 })],
    lyrics: { 8001: neLyric('[00:01.00]翻唱版歌词') },
    lrclibSearch: () => [],
  }));
  const r1 = await mismatchOnly.svc.resolve(SUNNY_TRACK);
  assert.ok(r1);
  assert.equal(r1.id, '8001');
  assert.equal(r1.score, 63);
  assert.equal(r1.artist, '翻唱者甲');
  assert.equal(mismatchOnly.mock.callsOf('neteaseLyric').length, 1);

  // 带「原唱」标注 + 歌手不符 + 时长接近：分数不够，不采用
  const marked = makeEnv(makeWorld({
    songs: [neSong(8002, '晴天 (原唱 周杰伦)', '翻唱者乙', { durationMs: 270738 })],
    lyrics: { 8002: neLyric('[00:01.00]翻唱版歌词') },
    lrclibSearch: () => [],
  }));
  const r2 = await marked.svc.resolve(SUNNY_TRACK);
  assert.equal(r2, null);
  assert.equal(marked.mock.callsOf('neteaseLyric').length, 0);
});

test('resolve：歌手缺失（未知歌手）按未知处理，按歌名 + 时长仍能命中干净候选', async () => {
  const { svc } = makeEnv(makeWorld({
    songs: [neSong(186016, '晴天', '周杰伦', { durationMs: 269000 })],
    lyrics: { 186016: neLyric(SUNNY_LRC) },
  }));
  const result = await svc.resolve({ title: '晴天', artist: '未知歌手', durationMs: 269000 });
  assert.ok(result);
  assert.equal(result.provider, 'netease');
  assert.equal(result.id, '186016');
  assert.equal(result.score, 75); // 未知歌手不参与匹配：title 60 + duration 15
});

test('resolve：providerHint / preferredProvider 的优先链', async () => {
  // 两个来源都有干净歌词，观测谁先被搜索/命中
  const bothWorld = () => makeWorld({
    songs: [neSong(186016, '晴天', '周杰伦', { durationMs: 269000 })],
    lyrics: { 186016: neLyric(SUNNY_LRC) },
    lrclibSearch: ({ trackName }) => (trackName === '晴天' ? [lrSunny()] : []),
    lrGet: { 7920568: lrSunny() },
  });
  const trackPlain = { title: '晴天', artist: '周杰伦', album: '叶惠美', durationMs: 269000 };

  // 默认 / auto → netease 先
  let env = makeEnv(bothWorld());
  let r = await env.svc.resolve(trackPlain, { providerHint: 'netease', preferredProvider: 'auto' });
  assert.equal(r.provider, 'netease');
  assert.equal(env.mock.callsOf('lrclibSearch').length, 0);

  // providerHint=lrclib → lrclib 先，netease 完全不请求
  env = makeEnv(bothWorld());
  r = await env.svc.resolve(trackPlain, { providerHint: 'lrclib', preferredProvider: 'auto' });
  assert.equal(r.provider, 'lrclib');
  assert.equal(env.mock.callsOf('neteaseSearch').length, 0);

  // preferredProvider=lrclib → lrclib 先
  env = makeEnv(bothWorld());
  r = await env.svc.resolve(trackPlain, { providerHint: 'netease', preferredProvider: 'lrclib' });
  assert.equal(r.provider, 'lrclib');
  assert.equal(env.mock.callsOf('neteaseSearch').length, 0);

  // preferredProvider=netease 优先于 providerHint=lrclib
  env = makeEnv(bothWorld());
  r = await env.svc.resolve(trackPlain, { providerHint: 'lrclib', preferredProvider: 'netease' });
  assert.equal(r.provider, 'netease');
  assert.equal(env.mock.callsOf('lrclibSearch').length, 0);

  // 未知 preferred / 未知 hint（如 spotify）被忽略 → 仍走 netease
  env = makeEnv(bothWorld());
  r = await env.svc.resolve(trackPlain, { providerHint: 'spotify', preferredProvider: 'spotify' });
  assert.equal(r.provider, 'netease');

  // preferredProvider=lrclib 但 LRCLIB 失败 → 仍回退到 netease（preferred 只是优先，不是独占）
  env = makeEnv(makeWorld({
    songs: [neSong(186016, '晴天', '周杰伦', { durationMs: 269000 })],
    lyrics: { 186016: neLyric(SUNNY_LRC) },
    lrclibSearch: () => { throw new Error('lrclib down'); },
  }));
  r = await env.svc.resolve(trackPlain, { providerHint: null, preferredProvider: 'lrclib' });
  assert.equal(r.provider, 'netease');
  assert.equal(r.attempts[0].provider, 'lrclib');
  assert.equal(r.attempts[0].ok, false);
  assert.match(r.attempts[0].reason, /搜索失败/);
  assert.equal(r.attempts[1].provider, 'netease');
  assert.equal(r.attempts[1].ok, true);
});

test('resolve：单来源网络失败自动回退，不抛出；两个来源都失败返回 null 并记录原因', async () => {
  // 网易云搜索网络错误 → LRCLIB 命中
  const env = makeEnv(makeWorld({
    neteaseSearch: () => { throw new Error('mock netease network down'); },
    lrclibSearch: ({ trackName }) => (trackName === '晴天' ? [lrSunny()] : []),
    lrGet: { 7920568: lrSunny() },
  }));
  const result = await env.svc.resolve(SUNNY_TRACK);
  assert.ok(result);
  assert.equal(result.provider, 'lrclib');
  assert.equal(result.synced, true);
  assert.equal(result.attempts[0].provider, 'netease');
  assert.equal(result.attempts[0].ok, false);
  assert.match(result.attempts[0].reason, /搜索失败/);
  assert.match(result.attempts[0].reason, /网络请求失败/);
  assert.deepEqual(result.attempts[1], { provider: 'lrclib', providerName: 'LRCLIB', ok: true, reason: null });

  // 两个来源都失败 → null，不抛错
  const env2 = makeEnv(makeWorld({
    neteaseSearch: () => { throw new Error('mock ne down'); },
    lrclibSearch: () => { throw new Error('mock lr down'); },
  }));
  const none = await env2.svc.resolve(SUNNY_TRACK);
  assert.equal(none, null);
  // 页面不可见的诊断：用内部方法拿到 attempts
  const diag = await env2.svc._resolveTrack({ title: '晴天', artist: '周杰伦', durationMs: 269000, providerHint: null }, { providerHint: null, preferredProvider: 'auto', force: false });
  assert.equal(diag, null);
  // 两次请求都被记录
  assert.equal(env2.mock.callsOf('neteaseSearch').length, 2);
  assert.equal(env2.mock.callsOf('lrclibSearch').length, 2);
  // 单次失败不熔断
  assert.equal(env2.svc.listProviders().find((p) => p.id === 'netease').available, true);
});

test('resolve：歌词接口失败（非搜索）也回退；搜索成功但候选全部无歌词 → 换来源', async () => {
  const env = makeEnv(makeWorld({
    songs: [neSong(186016, '晴天', '周杰伦', { durationMs: 269000 })],
    neteaseLyric: () => { throw new Error('mock lyric endpoint down'); },
    lrclibSearch: ({ trackName }) => (trackName === '晴天' ? [lrSunny()] : []),
    lrGet: { 7920568: lrSunny() },
  }));
  const result = await env.svc.resolve(SUNNY_TRACK);
  assert.ok(result);
  assert.equal(result.provider, 'lrclib');
  assert.equal(result.attempts[0].provider, 'netease');
  assert.equal(result.attempts[0].ok, false);
  assert.match(result.attempts[0].reason, /候选歌词不可用/);
  assert.match(result.attempts[0].reason, /网络请求失败|mock lyric endpoint down/);
});

test('resolve：空标题/空 track → null，不发请求；resolve 永不抛出', async () => {
  const { svc, mock } = makeEnv(makeWorld({ songs: [], lrclibSearch: () => [] }));
  assert.equal(await svc.resolve(null), null);
  assert.equal(await svc.resolve({}), null);
  assert.equal(await svc.resolve({ title: '   ' }), null);
  assert.equal(await svc.resolve('not-an-object'), null);
  assert.equal(mock.callsOf('neteaseSearch').length, 0);

  // 上游返回畸形数据也不抛错
  const env2 = makeEnv(makeWorld({ neteaseSearch: () => ({ code: 200, result: { songs: 'oops' } }), lrclibSearch: () => ({ weird: true }) }));
  assert.equal(await env2.svc.resolve(SUNNY_TRACK), null);
});

test('resolve：超时（单来源）→ 记录超时原因并继续回退；全部超时 → null（在超时预算内）', async () => {
  const env = makeEnv(makeWorld({
    neteaseSearch: () => ({ __hang: true }),
    lrclibSearch: ({ trackName }) => (trackName === '晴天' ? [lrSunny()] : []),
    lrGet: { 7920568: lrSunny() },
  }), { service: { requestTimeoutMs: 60 } });
  const started = Date.now();
  const result = await env.svc.resolve(SUNNY_TRACK);
  assert.ok(result);
  assert.equal(result.provider, 'lrclib');
  assert.match(result.attempts[0].reason, /搜索失败/);
  assert.match(result.attempts[0].reason, /超时（60ms）/);
  assert.ok(Date.now() - started < 2000);

  const env2 = makeEnv(makeWorld({
    neteaseSearch: () => ({ __hang: true }),
    lrclibSearch: () => ({ __hang: true }),
  }), { service: { requestTimeoutMs: 40 } });
  const t0 = Date.now();
  assert.equal(await env2.svc.resolve(SUNNY_TRACK), null);
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(env2.mock.callsOf('neteaseSearch').length, 1);
  assert.equal(env2.mock.callsOf('lrclibSearch').length, 1);
});

test('resolve：默认链顺序、环境变量禁用来源与启用 QQ', async () => {
  // 默认只注册 netease、lrclib
  let env = makeEnv(makeWorld({}));
  assert.deepEqual(env.svc.listProviders(), [
    { id: 'netease', name: '网易云音乐', available: true },
    { id: 'lrclib', name: 'LRCLIB', available: true },
  ]);

  // 禁用 netease → 只注册 lrclib，resolve 直接走 LRCLIB
  env = makeEnv(makeWorld({
    lrclibSearch: ({ trackName }) => (trackName === '晴天' ? [lrSunny()] : []),
    lrGet: { 7920568: lrSunny() },
  }), { env: { LYRICSTAGE_DISABLE_PROVIDERS: 'netease' } });
  assert.deepEqual(env.svc.listProviders().map((p) => p.id), ['lrclib']);
  const r = await env.svc.resolve(SUNNY_TRACK);
  assert.equal(r.provider, 'lrclib');
  assert.deepEqual(r.attempts.map((a) => a.provider), ['lrclib']);

  // 全部禁用 → 没有可用来源 → null
  env = makeEnv(makeWorld({}), { env: { LYRICSTAGE_DISABLE_PROVIDERS: 'netease,lrclib' } });
  assert.deepEqual(env.svc.listProviders(), []);
  assert.equal(await env.svc.resolve(SUNNY_TRACK), null);

  // 启用 QQ（默认不注册，避免不稳定来源拖慢回退）
  env = makeEnv(makeWorld({}), { env: { LYRICSTAGE_ENABLE_QQ: '1' } });
  assert.deepEqual(env.svc.listProviders().map((p) => p.id), ['netease', 'lrclib', 'qq']);
  // 即使启用，被显式禁用时不注册
  env = makeEnv(makeWorld({}), { env: { LYRICSTAGE_ENABLE_QQ: '1', LYRICSTAGE_DISABLE_PROVIDERS: 'qq' } });
  assert.deepEqual(env.svc.listProviders().map((p) => p.id), ['netease', 'lrclib']);
});

test('resolve：仅在干净候选全失败时才第二次搜 title 查询；干净候选命中时不搜 title', async () => {
  const queries = [];
  const { svc } = makeEnv(makeWorld({
    neteaseSearch: ({ q }) => {
      queries.push(q);
      return { code: 200, result: { songs: [neSong(186016, '晴天', '周杰伦', { durationMs: 269000 })], songCount: 1 } };
    },
    lyrics: { 186016: neLyric(SUNNY_LRC) },
  }));
  const r = await svc.resolve(SUNNY_TRACK);
  assert.equal(r.id, '186016');
  assert.deepEqual(queries, ['晴天 周杰伦']);

  const queries2 = [];
  const env2 = makeEnv(makeWorld({
    songs: [neSong(1400394251, '晴天 (Live)', '周杰伦', { durationMs: 249760 })],
    lyrics: { 1400394251: neLyric('[00:00.00]Live 歌词') },
    neteaseSearch: ({ q }) => {
      queries2.push(q);
      return { code: 200, result: { songs: [neSong(1400394251, '晴天 (Live)', '周杰伦', { durationMs: 249760 })], songCount: 1 } };
    },
    lrclibSearch: () => [],
  }));
  const r2 = await env2.svc.resolve(SUNNY_TRACK);
  assert.equal(r2.id, '1400394251');
  // pass 1 为寻找干净候选会搜完两条 query；pass 2 不再重复搜索
  assert.deepEqual(queries2, ['晴天 周杰伦', '晴天']);
});

// ═════════════════════════════ 六、缓存 / 并发 / 清缓存 ═════════════════════════════

test('缓存 TTL（7 天）：6 天仍命中，8 天过期重拉；新实例可用磁盘缓存', async () => {
  let clock = 1_800_000_000_000;
  const { svc, mock, dir } = makeEnv(sunnyWorld(), { service: { now: () => clock } });
  await svc.fetchById('netease', '186016');
  assert.equal(mock.callsOf('neteaseLyric').length, 1);

  // 6 天后：同一实例内存命中
  clock += 6 * DAY_MS;
  await svc.fetchById('netease', '186016');
  assert.equal(mock.callsOf('neteaseLyric').length, 1);

  // 6 天后的新实例：读磁盘缓存（未过期）
  const { svc: fresh } = extraService(dir, mock, { now: () => clock });
  await fresh.fetchById('netease', '186016');
  assert.equal(mock.callsOf('neteaseLyric').length, 1);

  // 8 天后：磁盘 + 内存均过期 → 重新请求
  clock += 2 * DAY_MS + 1;
  await svc.fetchById('netease', '186016');
  assert.equal(mock.callsOf('neteaseLyric').length, 2);

  // 自定义 TTL（1 秒）生效
  let clock2 = 1_800_000_000_000;
  const env = makeEnv(sunnyWorld(), { service: { now: () => clock2, cacheTtlMs: 1000, negativeTtlMs: 500 } });
  await env.svc.fetchById('netease', '186016');
  clock2 += 999;
  await env.svc.fetchById('netease', '186016');
  assert.equal(env.mock.callsOf('neteaseLyric').length, 1);
  clock2 += 2;
  await env.svc.fetchById('netease', '186016');
  assert.equal(env.mock.callsOf('neteaseLyric').length, 2);
});

test('并发去重：同 key fetchById 只发一次请求，各调用方拿到独立副本', async () => {
  const world = sunnyWorld();
  world.delayMs = 40; // 让并发窗口足够大
  const env = makeEnv(world);
  const results = await Promise.all(Array.from({ length: 6 }, () => env.svc.fetchById('netease', '186016')));
  assert.equal(env.mock.callsOf('neteaseLyric').length, 1);
  assert.equal(env.mock.callsOf('neteaseDetail').length, 1);
  for (const r of results) {
    assert.equal(r.id, '186016');
    assert.equal(r.lines.length, 4);
  }
  const unique = new Set(results);
  assert.equal(unique.size, results.length);
  assert.notEqual(results[0].lines, results[1].lines);
  assert.equal(env.mock.callsOf('neteaseLyric').length, 1);
});

test('并发去重：同一曲目并发 resolve 只搜索一次；随后命中内存解析缓存', async () => {
  const world = sunnyWorld();
  world.delayMs = 35;
  const { svc, mock } = makeEnv(world);
  const results = await Promise.all(Array.from({ length: 4 }, () => svc.resolve(SUNNY_TRACK)));
  assert.equal(mock.callsOf('neteaseSearch').length, 1);
  assert.equal(mock.callsOf('neteaseLyric').length, 1);
  for (const r of results) {
    assert.equal(r.id, '186016');
    assert.equal(r.matched, true);
  }
  assert.equal(new Set(results).size, 4);
  const again = await svc.resolve(SUNNY_TRACK);
  assert.equal(mock.callsOf('neteaseSearch').length, 1);
  assert.equal(mock.callsOf('neteaseLyric').length, 1);
  assert.equal(again.id, '186016');
  assert.notEqual(again, results[0]);
});

test('clearCache：单条 / 来源级 / 全部；同步失效内存；未 await 也不会读到旧磁盘', async () => {
  const { svc, mock, dir } = makeEnv(makeWorld({
    songs: [
      neSong(186016, '晴天', '周杰伦', { durationMs: 269000 }),
      neSong(186017, '晴天2', '周杰伦', { durationMs: 269000 }),
    ],
    lyrics: {
      186016: neLyric(SUNNY_LRC),
      186017: neLyric('[00:01.00]第二首'),
    },
  }));
  await svc.fetchById('netease', '186016');
  await svc.fetchById('netease', '186017');
  assert.equal(mock.callsOf('neteaseLyric').length, 2);
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, 2);

  // 单条清除（await）→ 返回删除文件数
  assert.equal(await svc.clearCache('netease', '186016'), 1);
  assert.equal(fs.existsSync(path.join(dir, 'netease-186016.json')), false);
  await svc.fetchById('netease', '186016');
  assert.equal(mock.callsOf('neteaseLyric').length, 3);
  // 另一条仍在缓存
  await svc.fetchById('netease', '186017');
  assert.equal(mock.callsOf('neteaseLyric').length, 3);

  // 未 await 的 clearCache（controller 的调用方式）后立即 fetchById → 必须重新请求
  const pending = svc.clearCache('netease', '186016');
  const fresh = await svc.fetchById('netease', '186016');
  await pending;
  assert.equal(fresh.id, '186016');
  assert.equal(mock.callsOf('neteaseLyric').length, 4);

  // 来源级清除
  const removed = await svc.clearCache('netease');
  assert.ok(removed >= 1);
  assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('netease-') && f.endsWith('.json')).length, 0);
  await svc.fetchById('netease', '186017');
  assert.equal(mock.callsOf('neteaseLyric').length, 5);

  // 全部清除
  await svc.clearCache();
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, 0);
  await svc.fetchById('netease', '186016');
  assert.equal(mock.callsOf('neteaseLyric').length, 6);

  // force 选项绕过缓存
  await svc.fetchById('netease', '186016', { force: true });
  assert.equal(mock.callsOf('neteaseLyric').length, 7);
});

test('clearCache 也会清掉解析缓存与搜索缓存', async () => {
  const world = sunnyWorld();
  world.lrclibSearch = ({ trackName }) => (trackName === '晴天' ? [lrSunny()] : []);
  world.lrGet = { 7920568: lrSunny() };
  const { svc, mock } = makeEnv(world);
  await svc.search('netease', '晴天', { limit: 2 });
  assert.equal(mock.callsOf('neteaseSearch').length, 1);
  await svc.resolve(SUNNY_TRACK);
  assert.equal(mock.callsOf('neteaseSearch').length, 2);

  // 未调用 clearCache 时：搜索/解析都命中缓存
  await svc.search('netease', '晴天', { limit: 2 });
  await svc.resolve(SUNNY_TRACK);
  assert.equal(mock.callsOf('neteaseSearch').length, 2);

  await svc.clearCache();
  await svc.search('netease', '晴天', { limit: 2 });
  assert.equal(mock.callsOf('neteaseSearch').length, 3);
  await svc.resolve(SUNNY_TRACK);
  assert.equal(mock.callsOf('neteaseSearch').length, 4);
  // 磁盘缓存也被清掉 → 歌词重新拉取
  assert.equal(mock.callsOf('neteaseLyric').length, 2);
});

test('损坏的缓存文件被忽略并重新拉取；临时文件不会影响读取', async () => {
  const { svc, mock, dir } = makeEnv(sunnyWorld());
  fs.writeFileSync(path.join(dir, 'netease-186016.json'), '{ broken json', 'utf8');
  fs.writeFileSync(path.join(dir, 'netease-186016.json.123.abc.tmp'), 'tmp', 'utf8');
  const bundle = await svc.fetchById('netease', '186016');
  assert.equal(bundle.id, '186016');
  assert.equal(mock.callsOf('neteaseLyric').length, 1);
  const repaired = JSON.parse(fs.readFileSync(path.join(dir, 'netease-186016.json'), 'utf8'));
  assert.equal(repaired.bundle.id, '186016');
});

test('搜索与 fetch 均不缓存错误（HTTP 失败后恢复即可成功）', async () => {
  let mode = 'fail';
  const { svc, mock } = makeEnv(makeWorld({
    neteaseSearch: () => {
      if (mode === 'fail') return { __http: 500, body: 'oops' };
      return { code: 200, result: { songs: [neSong(186016, '晴天', '周杰伦', { durationMs: 269000 })], songCount: 1 } };
    },
    lyrics: { 186016: neLyric(SUNNY_LRC) },
  }));
  await assert.rejects(svc.search('netease', '晴天'), (err) => err.code === 'PROVIDER_ERROR');
  await assert.rejects(svc.search('netease', '晴天'), (err) => err.code === 'PROVIDER_ERROR');
  assert.equal(mock.callsOf('neteaseSearch').length, 2);
  mode = 'ok';
  const list = await svc.search('netease', '晴天');
  assert.equal(list[0].id, '186016');
});

// ═════════════════════════════ 七、熔断 ═════════════════════════════

test('熔断：连续瞬时失败达到阈值 → available:false 且跳过请求；冷却后恢复', async () => {
  let clock = 1_900_000_000_000;
  let fail = true;
  const handlers = makeWorld({
    neteaseSearch: () => {
      if (fail) throw new Error('mock netease down');
      return { code: 200, result: { songs: [], songCount: 0 } };
    },
    lrclibSearch: () => [],
  });
  const { svc, mock } = makeEnv(handlers, { service: { now: () => clock, failureThreshold: 2, circuitCooldownMs: 1000 } });

  assert.equal(await svc.resolve(SUNNY_TRACK), null);
  assert.equal(mock.callsOf('neteaseSearch').length, 1);
  assert.equal(svc.listProviders().find((p) => p.id === 'netease').available, true);

  assert.equal(await svc.resolve(SUNNY_TRACK), null);
  assert.equal(mock.callsOf('neteaseSearch').length, 2);
  assert.equal(svc.listProviders().find((p) => p.id === 'netease').available, false);

  // 熔断期间不请求网易云，但尝试记录里说明原因
  const third = await svc._resolveTrack({ ...SUNNY_TRACK, providerHint: null }, { providerHint: null, preferredProvider: 'auto', force: false });
  assert.equal(third, null);
  assert.equal(mock.callsOf('neteaseSearch').length, 2);
  assert.equal(await svc.resolve(SUNNY_TRACK), null);
  assert.equal(mock.callsOf('neteaseSearch').length, 2);

  // 冷却结束 → 恢复 available；上游恢复后可成功
  clock += 1001;
  assert.equal(svc.listProviders().find((p) => p.id === 'netease').available, true);
  fail = false;
  handlers.neteaseSearch = () => ({ code: 200, result: { songs: [neSong(186016, '晴天', '周杰伦', { durationMs: 269000 })], songCount: 1 } });
  handlers.neteaseLyric = () => neLyric(SUNNY_LRC);
  handlers.neteaseDetail = () => ({ code: 200, songs: [] });
  const ok = await svc.resolve({ title: '晴天', artist: '周杰伦', durationMs: 269000 });
  assert.ok(ok);
  assert.equal(ok.provider, 'netease');
  assert.equal(ok.id, '186016');
  assert.equal(mock.callsOf('neteaseSearch').length, 3);
});

test('熔断：LYRIC_NOT_FOUND 不计入瞬时失败；成功搜索会重置连续失败计数', async () => {
  let clock = 1_900_000_000_000;
  const { svc, mock } = makeEnv(makeWorld({
    songs: [neSong(186016, '晴天', '周杰伦', { durationMs: 269000 })],
    lyrics: { 186016: neLyric('') }, // 找不到歌词（不算网络失败）
    lrclibSearch: () => [],
  }), { service: { now: () => clock, failureThreshold: 2, circuitCooldownMs: 1000 } });
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(svc.fetchById('netease', '186016', { force: true }), (err) => err.code === 'LYRIC_NOT_FOUND');
  }
  assert.equal(svc.listProviders().find((p) => p.id === 'netease').available, true);
  assert.equal(mock.callsOf('neteaseLyric').length, 3);
});

// ═════════════════════════════ 八、QQ 音乐（可选源） ═════════════════════════════

function qqWorld(overrides = {}) {
  const mid = '0039MnYb0qxYhV';
  const b64 = (value) => Buffer.from(value, 'utf8').toString('base64');
  const lyric = '[ti:晴天]\n[ar:周杰伦]\n[00:28.90]故事的小黄花\n[00:32.38]从出生那年就飘着';
  const trans = '[00:28.90]The little yellow flower\n[00:32.38]Drifting since the day I was born';
  const roma = '[00:28.90]gu shi de xiao huang hua';
  return makeWorld({
    qqSearch: () => ({
      code: 0,
      data: {
        song: {
          list: [
            { mid, id: 97773, name: '晴天', singer: [{ name: '周杰伦' }], album: { name: '叶惠美', mid: '000MkMni19ClKG' }, interval: 269 },
            { mid: '004Fs2FP1EvZYc', id: 244115385, name: '晴天', singer: [{ name: '周杰伦' }], album: { name: '演唱会', mid: '004fXSyj3bWTMN' }, interval: 249 },
          ],
        },
      },
    }),
    qqMusicu: () => ({ code: 0, req: { code: 0, data: { lyric: b64(lyric), trans: b64(trans), roma: b64(roma) } } }),
    qqDetail: () => ({
      code: 0,
      data: [{ name: '晴天', singer: [{ name: '周杰伦' }], album: { name: '叶惠美', mid: '000MkMni19ClKG' }, interval: 269 }],
    }),
    ...overrides,
  });
}

test('QQ（可选源）：默认不注册；LYRICSTAGE_ENABLE_QQ=1 后搜索/详情/歌词（base64 解码 + 翻译/罗马音）', async () => {
  // 默认不注册
  let env = makeEnv(qqWorld());
  await assert.rejects(env.svc.fetchById('qq', '0039MnYb0qxYhV'), (err) => err.code === 'PROVIDER_ERROR' && /未注册|未启用/.test(err.message));
  assert.equal(env.mock.callsOf('qqSearch').length, 0);

  env = makeEnv(qqWorld(), { env: { LYRICSTAGE_ENABLE_QQ: '1' } });
  assert.deepEqual(env.svc.listProviders().map((p) => p.id), ['netease', 'lrclib', 'qq']);

  // 公共搜索
  const list = await env.svc.search('qq', '晴天 周杰伦', { limit: 5 });
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], {
    provider: 'qq',
    providerName: 'QQ音乐',
    id: '0039MnYb0qxYhV',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    durationMs: 269000,
    albumArt: 'https://y.qq.com/music/photo_new/T002R500x500M000000MkMni19ClKG.jpg?max_age=2592000',
  });
  assert.equal(env.mock.callsOf('qqSearch')[0].q, '晴天 周杰伦');

  // fetchById
  const bundle = await env.svc.fetchById('qq', '0039MnYb0qxYhV');
  assert.equal(bundle.provider, 'qq');
  assert.equal(bundle.providerName, 'QQ音乐');
  assert.equal(bundle.id, '0039MnYb0qxYhV');
  assert.equal(bundle.title, '晴天');
  assert.equal(bundle.artist, '周杰伦');
  assert.equal(bundle.album, '叶惠美');
  assert.equal(bundle.durationMs, 269000);
  assert.equal(bundle.albumArt, 'https://y.qq.com/music/photo_new/T002R500x500M000000MkMni19ClKG.jpg?max_age=2592000');
  assert.equal(bundle.synced, true);
  assert.equal(bundle.lines.length, 2);
  assert.equal(bundle.lines[0].text, '故事的小黄花');
  assert.equal(bundle.lines[0].translation, 'The little yellow flower');
  assert.equal(bundle.lines[0].romaji, 'gu shi de xiao huang hua');
  assert.equal(bundle.lines[1].text, '从出生那年就飘着');
  assert.equal(bundle.lines[1].translation, 'Drifting since the day I was born');
  assert.equal(env.mock.callsOf('qqMusicu').length, 1);
  assert.equal(env.mock.callsOf('qqDetail').length, 1);
  assert.equal(fs.existsSync(path.join(env.dir, 'qq-0039MnYb0qxYhV.json')), true);
});

test('QQ（可选源）：musicu 失败/为空 → legacy 接口兜底；搜索 500 重试一次', async () => {
  const mid = '0039MnYb0qxYhV';
  let searchCalls = 0;
  const env = makeEnv(qqWorld({
    qqSearch: ({ q }) => {
      searchCalls += 1;
      if (searchCalls === 1) return { __http: 500, body: '' };
      return { code: 0, data: { song: { list: [{ mid, id: 97773, name: '晴天', singer: [{ name: '周杰伦' }], album: { name: '叶惠美', mid: '000MkMni19ClKG' }, interval: 269 }] } } };
    },
    qqMusicu: () => ({ code: 0, req: { code: 0, data: { lyric: '', trans: '', roma: '' } } }),
    qqLegacy: () => ({ retcode: 0, code: 0, lyric: '[ti:晴天]\n[00:28.90]故事的小黄花', trans: '[00:28.90]The little yellow flower', roma: '' }),
  }), { env: { LYRICSTAGE_ENABLE_QQ: '1' } });

  const list = await env.svc.search('qq', '晴天 周杰伦', { limit: 5 });
  assert.equal(list.length, 1);
  assert.equal(searchCalls, 2);
  assert.equal(env.mock.callsOf('qqSearch').length, 2);

  const bundle = await env.svc.fetchById('qq', mid);
  assert.equal(bundle.title, '晴天');
  assert.equal(bundle.lines.length, 1);
  assert.equal(bundle.lines[0].text, '故事的小黄花');
  assert.equal(bundle.lines[0].translation, 'The little yellow flower');
  assert.equal(env.mock.callsOf('qqMusicu').length, 1);
  assert.equal(env.mock.callsOf('qqLegacy').length, 1);
});

test('QQ（可选源）：在 netease / lrclib 都失败时作为最后一环命中', async () => {
  const env = makeEnv(qqWorld({
    neteaseSearch: () => ({ code: 200, result: { songs: [], songCount: 0 } }),
    lrclibSearch: () => [],
  }), { env: { LYRICSTAGE_ENABLE_QQ: '1' } });
  const result = await env.svc.resolve(SUNNY_TRACK);
  assert.ok(result);
  assert.equal(result.provider, 'qq');
  assert.equal(result.id, '0039MnYb0qxYhV');
  assert.equal(result.synced, true);
  assert.equal(result.attempts.length, 3);
  assert.equal(result.attempts[0].reason, '未找到候选歌曲');
  assert.equal(result.attempts[1].reason, '未找到候选歌曲');
  assert.deepEqual(result.attempts[2], { provider: 'qq', providerName: 'QQ音乐', ok: true, reason: null });
  // 搜索 query：title artist；QQ 候选池上限 30
  assert.equal(env.mock.callsOf('qqSearch')[0].q, '晴天 周杰伦');
  assert.equal(env.mock.callsOf('qqSearch')[0].n, 30);
});

// ═════════════════════════════ 九、真实联网（可选，默认跳过） ═════════════════════════════

// 真实公共接口偶发限流/抖动：首选源未命中时等待后强制重试一次，避免把上游波动误判为用例失败。
async function resolveLiveWithRetry(svc, track, options, expectedProvider) {
  let result = await svc.resolve(track, options);
  if ((!result || result.provider !== expectedProvider) && options) {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const retried = await svc.resolve(track, { ...options, force: true });
    if (retried) result = retried;
  }
  return result;
}

test('真实联网：晴天 - 周杰伦 → 网易云 186016', { skip: LIVE ? false : '设置 LYRICSTAGE_LIVE_TEST=1 开启真实联网测试', timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-live-'));
  tempDirs.push(dir);
  const svc = new LyricsService({ cacheDir: dir, env: {} });
  const result = await resolveLiveWithRetry(
    svc,
    { title: '晴天', artist: '周杰伦', album: '叶惠美', durationMs: 269000, providerHint: 'netease' },
    { providerHint: 'netease', preferredProvider: 'auto' },
    'netease',
  );
  assert.ok(result, '应能匹配到歌词');
  assert.equal(result.provider, 'netease');
  assert.equal(result.id, '186016');
  assert.equal(result.synced, true);
  assert.equal(result.instrumental, false);
  assert.ok(result.lines.length > 40);
  assert.ok(result.lines.some((l) => l.text === '故事的小黄花'));
  assert.ok(result.attempts.some((a) => a.provider === 'netease' && a.ok === true));
});

test('真实联网：Shape of You - Ed Sheeran（preferredProvider=lrclib）→ 优先 LRCLIB；上游抖动时自动回退', { skip: LIVE ? false : '设置 LYRICSTAGE_LIVE_TEST=1 开启真实联网测试', timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-live-'));
  tempDirs.push(dir);
  const svc = new LyricsService({ cacheDir: dir, env: {} });
  const result = await resolveLiveWithRetry(svc, { title: 'Shape of You', artist: 'Ed Sheeran', durationMs: 233712 }, { preferredProvider: 'lrclib' }, 'lrclib');
  assert.ok(result, '应能匹配到歌词');
  assert.equal(result.synced, true);
  assert.ok(result.lines.length > 20);
  // 正常路径：首选 LRCLIB 命中
  if (result.provider === 'lrclib') {
    assert.ok(result.lines.some((l) => /shape of you/i.test(l.text)));
    assert.equal(result.attempts[0].provider, 'lrclib');
    assert.equal(result.attempts[0].ok, true);
  } else {
    // 上游抖动（如 429/超时）时的回退路径：LRCLIB 记录失败 → 网易云成功
    assert.equal(result.provider, 'netease');
    assert.equal(result.attempts[0].provider, 'lrclib');
    assert.equal(result.attempts[0].ok, false);
    assert.equal(result.attempts[1].provider, 'netease');
    assert.equal(result.attempts[1].ok, true);
  }
});

test('真实联网：英文歌自然回退到 LRCLIB（Cherry Wine - Hozier；网易云只有 Live 降级候选）', { skip: LIVE ? false : '设置 LYRICSTAGE_LIVE_TEST=1 开启真实联网测试', timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-live-'));
  tempDirs.push(dir);
  const svc = new LyricsService({ cacheDir: dir, env: {} });
  const result = await resolveLiveWithRetry(svc, { title: 'Cherry Wine', artist: 'Hozier', durationMs: 240000 }, {}, 'lrclib');
  assert.ok(result, '应能匹配到歌词');
  assert.equal(result.synced, true);
  assert.ok(result.lines.length > 10);
  if (result.provider === 'lrclib') {
    // 正常路径：网易云只有 Live 降级候选 → LRCLIB 干净候选胜出
    assert.equal(result.attempts[0].provider, 'netease');
    assert.equal(result.attempts[0].ok, false);
    assert.match(result.attempts[0].reason, /仅有降级候选/);
    assert.equal(result.attempts[1].provider, 'lrclib');
    assert.equal(result.attempts[1].ok, true);
  } else {
    // 上游目录/网络变化时的兜底：网易云自身成功（仍在 attempts 中记录 ok:true）
    assert.equal(result.provider, 'netease');
    assert.equal(result.attempts[0].provider, 'netease');
    assert.equal(result.attempts[0].ok, true);
  }
});

test('真实联网：Young - Vacations（网易云候选无歌词 → 自动换源 LRCLIB）', { skip: LIVE ? false : '设置 LYRICSTAGE_LIVE_TEST=1 开启真实联网测试', timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-live-'));
  tempDirs.push(dir);
  const svc = new LyricsService({ cacheDir: dir, env: {} });
  const result = await resolveLiveWithRetry(svc, { title: 'Young', artist: 'Vacations', durationMs: 192000 }, {}, 'lrclib');
  assert.ok(result, '应能匹配到歌词');
  assert.equal(result.synced, true);
  assert.ok(result.lines.length > 10);
  if (result.provider === 'lrclib') {
    assert.equal(result.attempts[0].provider, 'netease');
    assert.equal(result.attempts[0].ok, false);
    assert.match(result.attempts[0].reason, /候选歌词不可用|仅有降级候选/);
    assert.equal(result.attempts[1].provider, 'lrclib');
    assert.equal(result.attempts[1].ok, true);
  } else {
    // 上游变化时的兜底：网易云候选恢复歌词或 LRCLIB 不可用时，网易云成功且次数已记录
    assert.equal(result.provider, 'netease');
    assert.equal(result.attempts[0].provider, 'netease');
    assert.equal(result.attempts[0].ok, true);
  }
});

test('真实联网：search 网易云 / LRCLIB 返回标准化候选', { skip: LIVE ? false : '设置 LYRICSTAGE_LIVE_TEST=1 开启真实联网测试', timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-live-'));
  tempDirs.push(dir);
  const svc = new LyricsService({ cacheDir: dir, env: {} });
  const ne = await svc.search('netease', '晴天 周杰伦', { limit: 5 });
  assert.equal(ne.length, 5);
  assert.equal(ne[0].provider, 'netease');
  // 手动搜索也按匹配逻辑重排：原唱 186016 必须排第一（上游原始顺序里它在第 70 位）
  assert.equal(ne[0].id, '186016');
  assert.equal(ne[0].title, '晴天');
  assert.equal(ne[0].artist, '周杰伦');
  assert.equal(ne[0].album, '叶惠美');
  assert.equal(ne[0].durationMs, 269000);
  assert.ok(ne[0].albumArt && ne[0].albumArt.startsWith('https://'));
  assert.ok(ne.every((c) => c.title && c.id && c.providerName === '网易云音乐'));
  // 歌手在前的查询同样命中 186016
  const neReversed = await svc.search('netease', '周杰伦 晴天', { limit: 3 });
  assert.equal(neReversed[0].id, '186016');
  const lr = await svc.search('lrclib', '晴天 周杰伦', { limit: 5 });
  assert.ok(lr.length >= 1);
  assert.equal(lr[0].provider, 'lrclib');
  assert.equal(lr[0].title, '晴天');
  assert.equal(lr[0].artist, '周杰伦');
  assert.ok(lr.every((c) => c.title && c.providerName === 'LRCLIB'));
});

// 兼容两种 require 写法
test('导出形式：直接 require 与解构 require 都是同一个类', () => {
  assert.equal(typeof lyricsModule, 'function');
  assert.equal(NamedLyricsService, lyricsModule);
  assert.equal(lyricsModule.default, lyricsModule);
  assert.equal(typeof lyricsModule.createLyricsService, 'function');
  assert.equal(typeof lyricsModule._internal.scoreCandidate, 'function');
});

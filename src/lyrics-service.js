'use strict';

/**
 * LyricStage · 歌词服务（lyrics-engine）
 * ===========================================================================
 * 导出：`const { LyricsService } = require('./lyrics-service')`
 *
 *   new LyricsService({ cacheDir, logger, fetchImpl? })
 *   listProviders()                              -> [{ id, name, available }]
 *   search(providerId, query, { limit = 8 })     -> [{ provider, providerName, id, title, artist, album, durationMs, albumArt }]
 *   fetchById(providerId, id)                    -> normalized bundle（失败抛 Error，code=LYRIC_NOT_FOUND|PROVIDER_ERROR）
 *   resolve(track, { providerHint, preferredProvider = 'auto' })
 *                                                -> bundle + { matched:true, score, attempts } | null（不抛错）
 *
 * normalized bundle：
 *   { provider, providerName, id, title, artist, album, durationMs, albumArt,
 *     lines, synced, instrumental, rawLrc, fetchedAt,
 *     // 附加字段（controller 可忽略）：offsetMs（来自 LRC [offset:]）、meta（LRC 元数据）
 *   }
 *
 * 匹配算法摘要（详见 docs/LYRICS_PROVIDERS.md）：
 *   - 标题：NFKC/大小写/全半角/括号/feat./Remaster 归一；字符 bigram Dice；标题必须相似度 ≥ 0.8；
 *   - 歌手：规范化后精确/子集/包含/模糊匹配；明显不符（mismatch）只作降级候选；
 *   - 时长：±3s +15，≤6s +5，6–10s 0，>10s −20 且不进入“干净候选”；
 *   - 版本词：纯音乐/伴奏、原唱/翻唱、Live、Acoustic、Remix、加速/降调、片段、Demo 等
 *     与曲目不一致时扣分并标记冲突（Remaster 只轻微扣分）；冲突候选只作“降级候选”；
 *   - 两阶段：先只试“干净候选”（跨来源、按来源链顺序），拿到同步歌词立即返回；
 *     干净候选只给纯文本/纯音乐时记为兜底并继续找同步歌词；
 *     全部干净候选都失败后，才在第二阶段尝试降级候选（翻唱/伴奏/Live/歌手不符等）。
 *
 * 缓存：cacheDir/<provider>-<id>.json（默认 TTL 7 天；未找到的负缓存 10 分钟）+ 内存缓存；
 *       同 key 并发请求去重；同 key 失败/成功均支持 clearCache(providerId, id)。
 * 网络：每个上游请求默认 8s 超时（AbortController）；连续 3 次瞬时错误熔断该来源 60s。
 */

const fsp = require('node:fs/promises');
const path = require('node:path');

const { parseLrc } = require('./lrc');
const { createProviders, DEFAULT_PROVIDER_ORDER } = require('./providers');
const { createLyricsError, ERROR_CODES, clampInt, toPositiveInt, cleanString, toHttpsUrl } = require('./providers/http');

const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULTS = Object.freeze({
  cacheTtlMs: 7 * DAY_MS,
  negativeTtlMs: 10 * 60 * 1000,
  searchCacheTtlMs: 3 * 60 * 1000,
  resolveCacheTtlMs: 5 * 60 * 1000,
  requestTimeoutMs: 8000,
  candidateLimit: 100, // 解析时每个来源的候选池大小（网易云一次拉 100 条）
  candidatesToFetch: 4, // 每个来源每轮最多 fetch 的候选数
  failureThreshold: 3, // 连续瞬时失败次数 → 熔断
  circuitCooldownMs: 60 * 1000,
  maxMemoryEntries: 300,
  cleanMinScore: 60,
  downgradeMinScore: 50,
  minTitleSimilarity: 0.8,
});

// ───────────────────────────── 文本归一化 ─────────────────────────────

const BRACKET_RE = /[(\[（【{〈《「『][^)\]）】}〉》」』]*[)\]）】}〉》」』]/g;
const ARTIST_SPLIT_RE = /\s*(?:,|，|、|\/|&|＆|;|；|\+|＋|\band\b|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*/i;
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const UNKNOWN_ARTIST_RE = /^(未知歌手|未知艺术家|未知艺人|未知|佚名|群星|unknown|unknown artist|unknown singer|unknown artists|various artists|various|n\/a|na|none|null|undefined|-|—|无)$/i;

/** 版本词分类与权重。conflict=true 的分类不一致时会把候选降级。 */
const VERSION_PATTERNS = Object.freeze([
  {
    key: 'instrumental',
    penalty: 45,
    missingPenalty: 30,
    regex: /纯音乐|伴奏|消音|卡拉\s*ok|\bktv\b|\bkaraoke\b|\binstrumental\b|\binst\b\.?|钢琴(?:版|曲|伴奏)?|吉他(?:版|曲|伴奏)?|乐器(?:版)?|演奏(?:版)?|纯享版?|八音盒|music\s*box|古筝|二胡|小提琴|长笛|笛子|弦乐版?|指弹|fingerstyle|\bbgm\b|背景音乐|轻音乐|伴唱|无人声|助眠|白噪音|\blullaby\b|摇篮曲|piano(?:\s+version)?|guitar(?:\s+version)?|升调版?伴|降调版?伴/i,
  },
  {
    key: 'cover',
    penalty: 35,
    missingPenalty: 25,
    regex: /原唱|翻唱|翻自|翻录|\bcover\b|女声(?:版)?|男声(?:版)?|女生版|男生版|童声(?:版)?|网友改编|改编|\breaction\b|深情版|史诗版|史詩版|合唱版|对唱版|\bduet\b|串烧|\bmedley\b|\bmashup\b|联唱|ai\s*翻唱|ai版|重唱|\bremake\b|同人版?|英文版|英文翻唱|英语版|中文版|国语版|粤语版|日语版|日文版|韩语版|韩文版|\benglish\s+(?:version|ver\.?|cover)\b|\bchinese\s+(?:version|ver\.?|cover)\b|\bjapanese\s+(?:version|ver\.?|cover)\b|\bmandarin\s+(?:version|ver\.?)\b|\bcantonese\s+(?:version|ver\.?)\b|\bkorean\s+(?:version|ver\.?)\b/i,
  },
  {
    key: 'live',
    penalty: 12,
    missingPenalty: 10,
    regex: /\blive\b|现场(?:版|录音)?|演唱会|音乐会|歌友会|巡演|\bin\s+concert\b|\bconcert\b/i,
  },
  {
    key: 'acoustic',
    penalty: 8,
    missingPenalty: 6,
    regex: /\bacoustic\b|不插电|\bunplugged\b/i,
  },
  {
    key: 'remix',
    penalty: 25,
    missingPenalty: 15,
    regex: /\bremix\b|\bmix\b|混音版?|\bdj\b|dj版|\bbootleg\b|\bextended\s+(?:mix|version|play)\b|\bclub\s+mix\b|\bremixed\b/i,
  },
  {
    key: 'sped',
    penalty: 25,
    missingPenalty: 15,
    regex: /\bsped\s*up\b|\bspeed\s*up\b|\bnightcore\b|\bslowed\b|加速版?|升调版|降调版|变速版?|变速|0\.8x|1\.2x|\b8d\b|环绕(?:版)?/i,
  },
  {
    key: 'edit',
    penalty: 15,
    missingPenalty: 10,
    regex: /片段|试听版?|铃声|高潮版?|剪辑版?|前奏|间奏|\bshort\s+version\b|\bradio\s+edit\b|\btv\s*size\b|\bfull\s+version\b/i,
  },
  {
    key: 'demo',
    penalty: 15,
    missingPenalty: 10,
    regex: /\bdemo\b|小样|试唱|未发行/i,
  },
  {
    key: 'remaster',
    penalty: 3,
    missingPenalty: 0,
    regex: /\bremaster(?:ed)?\b|重制版?|重制|重录|典藏版?|臻品|无损|hi-?res|母带版?|高音质|修复版?/i,
  },
]);

/** 统一大小写 / 全半角 / 变音符号 / 引号 / & 等，便于匹配。 */
function normalizeForMatch(value) {
  return String(value === null || value === undefined ? '' : value)
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’'`´]/g, '')
    .replace(/[“”"]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[×✕]/g, ' x ')
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 去掉所有空白/标点/符号，用于紧凑比较。 */
function compactKey(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

/** 标题核心：去掉括号内容、feat. 后缀、尾部版本后缀、标点。 */
function coreTitle(rawTitle) {
  let s = normalizeForMatch(rawTitle);
  s = s.replace(BRACKET_RE, ' ');
  s = s.replace(/\b(?:feat|ft|featuring)\b\.?\s+.*$/i, ' ');
  // 去掉尾部“ - <修饰> <版本词> [年份] …”后缀，例如 “ - Galantis Remix”“ - Live at Wembley”“ - Remastered 2011”。
  s = s.replace(
    /\s*[-–—~|]\s*[^-–—~|]*\b(?:live|remaster(?:ed)?|acoustic|instrumental|remix|remixed|mix|demo|version|ver|edit|mono|stereo|bonus|explicit|clean|bootleg|tv\s*size|full\s+version|karaoke)\b[^-–—~|]*$/i,
    ' ',
  );
  s = s.replace(/[\p{P}\p{S}]/gu, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

/** 标题比较键：核心标题 + 完整标题 + 破折号分段（仅中文分段，避免英文复合词误伤）。 */
function titleKeys(rawTitle) {
  const norm = normalizeForMatch(rawTitle);
  const keys = new Set();
  const add = (value) => {
    const key = compactKey(value);
    if (key) keys.add(key);
  };
  add(coreTitle(rawTitle));
  add(norm);
  const segments = norm.split(/\s*[-–—~|]\s*/).map((s) => s.trim()).filter(Boolean);
  if (segments.length > 1) {
    for (const segment of segments) {
      const coreSeg = compactKey(coreTitle(segment));
      if (CJK_RE.test(coreSeg) && coreSeg.length >= 2) keys.add(coreSeg);
      const fullSeg = compactKey(segment);
      if (CJK_RE.test(fullSeg) && fullSeg.length >= 2) keys.add(fullSeg);
    }
  }
  return [...keys];
}

/** 字符 bigram Dice 系数（CJK 与英文都可用）。 */
function bigramDice(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const ca = Array.from(a);
  const cb = Array.from(b);
  if (ca.length < 2 || cb.length < 2) return 0;
  const grams = new Map();
  for (let i = 0; i < ca.length - 1; i += 1) {
    const gram = ca[i] + ca[i + 1];
    grams.set(gram, (grams.get(gram) || 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < cb.length - 1; i += 1) {
    const gram = cb[i] + cb[i + 1];
    const count = grams.get(gram) || 0;
    if (count > 0) {
      overlap += 1;
      grams.set(gram, count - 1);
    }
  }
  return (2 * overlap) / (ca.length - 1 + (cb.length - 1));
}

/** 字符集合 Jaccard（对「周杰伦 / 周杰倫」这类字形差异更宽容）。 */
function charJaccard(a, b) {
  const sa = new Set(Array.from(a || ''));
  const sb = new Set(Array.from(b || ''));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const ch of sa) if (sb.has(ch)) inter += 1;
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
}

function extractVersionTokens(text) {
  const src = normalizeForMatch(text);
  const tokens = new Set();
  for (const pattern of VERSION_PATTERNS) {
    if (pattern.regex.test(src)) tokens.add(pattern.key);
  }
  return tokens;
}

function compareVersions(trackTokens, candTokens) {
  let penalty = 0;
  let conflict = false;
  for (const pattern of VERSION_PATTERNS) {
    const inTrack = trackTokens.has(pattern.key);
    const inCand = candTokens.has(pattern.key);
    if (!inTrack && !inCand) continue;
    if (inCand && !inTrack) {
      penalty += pattern.penalty;
      if (pattern.key !== 'remaster') conflict = true;
    } else if (inTrack && !inCand) {
      penalty += pattern.missingPenalty;
      if (pattern.key !== 'remaster') conflict = true;
    }
  }
  return { penalty, conflict };
}

function artistModel(rawArtist) {
  const norm = normalizeForMatch(rawArtist);
  const stripped = norm.replace(BRACKET_RE, ' ');
  const full = [...new Set([compactKey(norm), compactKey(stripped)].filter(Boolean))];
  const parts = [];
  for (const variant of [norm, stripped]) {
    for (const part of variant.split(ARTIST_SPLIT_RE)) {
      const key = compactKey(part);
      if (key) parts.push(key);
    }
  }
  return { full, parts: [...new Set(parts)] };
}

function normalizeArtistName(value) {
  const s = cleanString(value, 200);
  if (!s || UNKNOWN_ARTIST_RE.test(s)) return '';
  return s;
}

/** 歌手匹配：返回 { score, state: 'match' | 'partial' | 'mismatch' | 'unknown' }。 */
function artistMatch(trackArtist, candArtist) {
  const t = artistModel(trackArtist);
  const c = artistModel(candArtist);
  if (!t.full.length || !c.full.length) return { score: 0, state: 'unknown' };
  if (t.full.some((a) => c.full.includes(a))) return { score: 25, state: 'match' };
  const tSet = new Set(t.parts);
  const cSet = new Set(c.parts);
  let inter = 0;
  for (const part of tSet) if (cSet.has(part)) inter += 1;
  if (inter > 0) {
    const minCount = Math.min(tSet.size, cSet.size);
    return { score: inter >= minCount ? 22 : 18, state: 'match' };
  }
  if (t.full.some((a) => c.full.some((b) => a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))))) {
    return { score: 21, state: 'match' };
  }
  let best = 0;
  for (const a of t.parts) {
    for (const b of c.parts) {
      if (a === b) return { score: 22, state: 'match' };
      const sim = Math.max(bigramDice(a, b), charJaccard(a, b));
      if (sim > best) best = sim;
    }
  }
  if (best >= 0.45) return { score: Math.round(18 * best * 10) / 10, state: 'partial' };
  return { score: -12, state: 'mismatch' };
}

/**
 * 标题包含关系里的“多余部分”是否无害：歌手名、版本词或常见修饰词。
 * 例：候选「晴天原唱周杰伦」相对「晴天」多出「原唱周杰伦」→ 歌手名 + 版本词 → 无害；
 *     候选「晴天娃娃」多出「娃娃」→ 非无害（标题视为不同，相似度封顶 0.7）；
 *     候选「Battle」相对「Battle Cries」少了实义词「cries」→ 非无害。
 */
function benignTitleExtra(extra, trackArtist) {
  if (!extra) return true;
  const artist = artistModel(trackArtist);
  const artistKeys = [...artist.full, ...artist.parts].filter((k) => k && k.length >= 2);
  for (const key of artistKeys) {
    if (extra === key) return true;
    if (extra.length >= 2 && (extra.includes(key) || key.includes(extra))) return true;
  }
  // 多出来的部分带有版本词（Live at Wembley / Galantis Remix / 原唱周杰伦 / 英文版 ...）：
  // 视为无害的“版本后缀”，后续版本词冲突会把它降到降级候选。
  const src = normalizeForMatch(extra);
  for (const pattern of VERSION_PATTERNS) {
    if (pattern.regex.test(src)) return true;
  }
  // 只允许常见修饰词、年份与标点残留（不能把任意英文实词当成无害）。
  let rest = src.replace(/official|audio|video|lyrics?|lyric|mv|hd|4k|高音质|完整版|歌词版|官方|正式版|原版|纯享|version|ver|版/g, '');
  rest = rest.replace(/[\s\p{P}\p{S}]/gu, '');
  return rest.length === 0;
}

function titleSimilarity(trackTitle, candTitle, trackArtist) {
  const trackKeys = titleKeys(trackTitle);
  const candKeys = titleKeys(candTitle);
  if (!trackKeys.length || !candKeys.length) return 0;
  let best = 0;
  for (const a of trackKeys) {
    for (const b of candKeys) {
      if (a === b) return 1;
      let sim = bigramDice(a, b);
      if (sim < 1 && a.length >= 2 && b.length >= 2) {
        const shorter = a.length <= b.length ? a : b;
        const longer = a.length <= b.length ? b : a;
        if (longer.includes(shorter)) {
          const extra = longer.replace(shorter, '');
          if (benignTitleExtra(extra, trackArtist)) sim = Math.max(sim, 0.98);
          // 多出/缺少实义字符（Battle vs Battle Cries、Idea 1 vs Idea 10、晴天 vs 晴天娃娃）
          // → 视为不同标题，相似度封顶，避免短标题被包含关系误判为同一首。
          else sim = Math.min(sim, 0.7);
        }
      }
      if (sim > best) best = sim;
    }
  }
  return Math.min(1, best);
}

/**
 * 对单个候选打分。返回：
 *  { score, titleSim, artistState, artistScore, durationDiffMs, durationScore, durationConflict,
 *    versionPenalty, versionConflict, titleOk, clean, downgrade }
 *  - clean：标题吻合、歌手匹配（或双方都缺歌手）、版本不冲突、时长不冲突、总分 ≥ 60 → 第一阶段候选；
 *    歌手仅“部分相似”（如字形差异 / 完全无关歌手）时只进入降级候选；
 *  - downgrade：标题吻合且总分 ≥ 50（含 clean）→ 第二阶段兜底候选。
 */
function scoreCandidate(track, candidate) {
  const tTitle = String(track && track.title !== undefined && track.title !== null ? track.title : '');
  const cTitle = String(candidate && candidate.title !== undefined && candidate.title !== null ? candidate.title : '');
  const titleSim = titleSimilarity(tTitle, cTitle, track ? track.artist : '');
  const artist = artistMatch(track ? track.artist : '', candidate ? candidate.artist : '');
  const tDur = toPositiveInt(track ? track.durationMs : 0);
  const cDur = toPositiveInt(candidate ? candidate.durationMs : 0);
  const diffMs = tDur > 0 && cDur > 0 ? Math.abs(tDur - cDur) : null;
  let durationPoints = 0;
  if (diffMs !== null) {
    if (diffMs <= 3000) durationPoints = 15;
    else if (diffMs <= 6000) durationPoints = 5;
    else if (diffMs <= 10000) durationPoints = 0;
    else durationPoints = -20;
  }
  const durationConflict = diffMs !== null && diffMs > 10000;
  const trackTokens = extractVersionTokens(`${tTitle} ${track && track.album ? track.album : ''}`);
  const candTokens = extractVersionTokens(`${cTitle} ${candidate && candidate.album ? candidate.album : ''}`);
  const version = compareVersions(trackTokens, candTokens);
  const rawScore = titleSim * 60 + artist.score + durationPoints - version.penalty;
  const score = Math.round(Math.max(0, Math.min(100, rawScore)) * 10) / 10;
  const titleOk = titleSim >= 0.8 - 1e-9;
  const artistOk = artist.state === 'match' || artist.state === 'unknown';
  const clean = titleOk && !version.conflict && artistOk && !durationConflict && score >= 60;
  const downgrade = titleOk && score >= 50;
  return {
    score,
    titleSim: Math.round(titleSim * 1000) / 1000,
    artistState: artist.state,
    artistScore: artist.score,
    durationDiffMs: diffMs,
    durationScore: durationPoints,
    durationConflict,
    versionPenalty: version.penalty,
    versionConflict: version.conflict,
    titleOk,
    clean,
    downgrade,
  };
}

// ───────────────────────────── 小工具 ─────────────────────────────

function cloneValue(value) {
  if (value === null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return value;
    }
  }
}

function formatScore(score) {
  return Number(score).toFixed(1).replace(/\.0$/, '');
}

function formatCandidate(candidate) {
  const title = candidate && candidate.title ? candidate.title : '(无标题)';
  const artist = candidate && candidate.artist ? candidate.artist : '未知歌手';
  const dur = candidate && Number(candidate.durationMs) > 0 ? `，${Math.round(Number(candidate.durationMs) / 1000)}s` : '';
  return `${title} - ${artist}${dur}`;
}

function truncateText(text, max = 300) {
  const s = String(text === null || text === undefined ? '' : text);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ───────────────────────────── 手动搜索：查询解析与排序 ─────────────────────────────

const ARTIST_STATE_RANK = Object.freeze({ match: 3, unknown: 2, partial: 1, mismatch: 0 });

/** 从查询文本中收集所有版本词片段（保留原始写法，如 "Live"、"英文版"、"Remix"）。 */
function collectVersionPhrases(text) {
  const src = normalizeForMatch(text);
  const phrases = [];
  const seen = new Set();
  for (const pattern of VERSION_PATTERNS) {
    const re = new RegExp(pattern.regex.source, 'gi');
    let match;
    while ((match = re.exec(src))) {
      const phrase = match[0].trim();
      if (phrase && !seen.has(phrase)) {
        seen.add(phrase);
        phrases.push(phrase);
      }
      if (match.index === re.lastIndex) re.lastIndex += 1;
    }
  }
  return phrases;
}

/** 去掉查询里的版本词，剩下歌名/歌手/专辑等实义 token 用于切分。 */
function stripVersionPhrases(text) {
  let s = normalizeForMatch(text);
  for (const pattern of VERSION_PATTERNS) {
    s = s.replace(new RegExp(pattern.regex.source, 'gi'), ' ');
  }
  return s;
}

/**
 * 把手动搜索的自由文本解析成若干种「歌名 / 歌手」解释，供候选打分：
 *  - "晴天 周杰伦" → title=晴天/artist=周杰伦（以及 title=周杰伦/artist=晴天 等反向解释）；
 *  - "周杰伦 晴天"（歌手在前）也能覆盖；
 *  - "Shape of You Ed Sheeran" 等英文多词歌名通过枚举切分覆盖；
 *  - "晴天 Live"、"晴天 周杰伦 Live"、"晴天 (Live)" 中的版本词会被摘出并追加到歌名，
 *    使 Live / 伴奏 / 英文版 / Remix 等查询优先返回对应版本，同时不破坏歌名匹配；
 *  - structuredFallbacks：LRCLIB q 全文搜索为空时的结构化查询兜底（最多两种切分）。
 */
function parseSearchQuery(rawQuery) {
  const original = cleanString(rawQuery, 240);
  const versionPhrases = collectVersionPhrases(original);
  const versionSuffix = versionPhrases.length ? `(${versionPhrases.join(' ')})` : '';
  let cleaned = stripVersionPhrases(original);
  cleaned = cleaned.replace(BRACKET_RE, ' ').replace(/[\p{P}\p{S}]+/gu, ' ');
  let tokens = cleaned.split(/\s+/).map((t) => t.trim()).filter(Boolean);
  if (tokens.length > 10) tokens = tokens.slice(0, 10);

  const interpretations = [];
  const seen = new Set();
  const addInterpretation = (titlePart, artistPart) => {
    const titleText = String(titlePart || '').trim();
    if (!titleText) return;
    const artistText = String(artistPart || '').trim();
    const title = versionSuffix ? `${titleText} ${versionSuffix}` : titleText;
    const key = `${title}|${artistText}`;
    if (seen.has(key)) return;
    seen.add(key);
    interpretations.push({ title, artist: artistText, album: '', durationMs: 0 });
  };
  const artistVariants = (parts) => {
    if (!parts.length) return [''];
    return [...new Set([parts.join(' '), parts.join(' / ')])];
  };
  const n = tokens.length;
  if (n > 0) {
    // 整串作为歌名（单 token 查询、或 "晴天 Live" 这类纯版本组合）
    addInterpretation(tokens.join(' '), '');
    // 枚举切分：前 i 个 token 作歌名（其余作歌手），以及反过来（歌手在前）
    for (let i = 1; i < n; i += 1) {
      const head = tokens.slice(0, i);
      const tail = tokens.slice(i);
      for (const artist of artistVariants(tail)) addInterpretation(head.join(' '), artist);
      for (const artist of artistVariants(head)) addInterpretation(tail.join(' '), artist);
    }
  }

  const structuredFallbacks = [];
  const seenFallback = new Set();
  const addFallback = (title, artist) => {
    if (!title) return;
    const key = `${title}|${artist}`;
    if (seenFallback.has(key)) return;
    seenFallback.add(key);
    structuredFallbacks.push({ title, artist });
  };
  if (n >= 2) {
    // 常见两段切分："晴天 周杰伦" → (晴天 | 周杰伦) 与 (周杰伦 | 晴天)
    addFallback(tokens.slice(0, n - 1).join(' '), tokens[n - 1]);
    addFallback(tokens[n - 1], tokens.slice(0, n - 1).join(' '));
    if (n > 2) {
      addFallback(tokens[0], tokens.slice(1).join(' '));
      addFallback(tokens[0], tokens.slice(1).join(' / '));
    }
  }

  return { original, tokens, versionPhrases, interpretations, structuredFallbacks };
}

/** 用全部查询解释给一个候选打分，取最高分（同时在同分时偏好 clean / 歌手更匹配的解释）。 */
function scoreSearchCandidate(queryInfo, candidate) {
  const interpretations = queryInfo && Array.isArray(queryInfo.interpretations) ? queryInfo.interpretations : [];
  if (!interpretations.length) {
    return {
      score: 0,
      titleSim: 0,
      artistState: 'unknown',
      artistScore: 0,
      durationDiffMs: null,
      durationScore: 0,
      durationConflict: false,
      versionPenalty: 0,
      versionConflict: false,
      titleOk: false,
      clean: false,
      downgrade: false,
    };
  }
  let best = null;
  for (const track of interpretations) {
    const scored = scoreCandidate(track, candidate);
    if (!best) {
      best = scored;
      continue;
    }
    const better =
      scored.score > best.score
      || (scored.score === best.score && Number(scored.clean) > Number(best.clean))
      || (scored.score === best.score
        && Number(scored.clean) === Number(best.clean)
        && (ARTIST_STATE_RANK[scored.artistState] || 0) > (ARTIST_STATE_RANK[best.artistState] || 0));
    if (better) best = scored;
  }
  return best;
}

/**
 * 手动搜索候选排序：
 *  score 降序 → clean 优先 → 版本冲突少者优先 → 歌手匹配度高者优先 →
 *  热度（网易云 pop，仅作同分兜底）降序 → 来源原始顺序。
 */
function rankSearchCandidates(queryInfo, candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  const scored = list.map((candidate, index) => ({
    candidate,
    index,
    match: scoreSearchCandidate(queryInfo, candidate),
  }));
  scored.sort((a, b) => {
    if (b.match.score !== a.match.score) return b.match.score - a.match.score;
    if (Number(b.match.clean) !== Number(a.match.clean)) return Number(b.match.clean) - Number(a.match.clean);
    if (Number(a.match.versionConflict) !== Number(b.match.versionConflict)) {
      return Number(a.match.versionConflict) - Number(b.match.versionConflict);
    }
    const artistRank = (ARTIST_STATE_RANK[b.match.artistState] || 0) - (ARTIST_STATE_RANK[a.match.artistState] || 0);
    if (artistRank) return artistRank;
    const popA = Number(a.candidate && a.candidate.popularity) || 0;
    const popB = Number(b.candidate && b.candidate.popularity) || 0;
    if (popB !== popA) return popB - popA;
    return a.index - b.index;
  });
  return scored;
}

/** 公共搜索返回值只保留契约字段（去掉内部 popularity 等）。 */
function toPublicCandidate(candidate) {
  return {
    provider: candidate.provider,
    providerName: candidate.providerName,
    id: candidate.id,
    title: candidate.title,
    artist: candidate.artist,
    album: candidate.album,
    durationMs: candidate.durationMs,
    albumArt: candidate.albumArt,
  };
}

function normalizeSearchResults(list, provider, limit = 0) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.id === undefined || item.id === null || item.id === '') continue;
    const id = String(item.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const duration = Number(item.durationMs);
    const popularityValue = Number(item.popularity);
    out.push({
      provider: provider.id,
      providerName: provider.name,
      id,
      title: cleanString(item.title, 200),
      artist: cleanString(item.artist, 200),
      album: cleanString(item.album, 200),
      durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null,
      albumArt: typeof item.albumArt === 'string' && item.albumArt ? item.albumArt : null,
      // 内部字段：仅用于手动搜索同分排序（网易云 pop）；resolve 评分不使用；公共搜索返回前会被剥离。
      popularity: Number.isFinite(popularityValue) && popularityValue > 0 ? Math.round(popularityValue) : null,
    });
    if (limit > 0 && out.length >= limit) break;
  }
  return out;
}

// ───────────────────────────── 服务 ─────────────────────────────

class LyricsService {
  /**
   * @param {{cacheDir?: string, logger?: object, fetchImpl?: Function, env?: object,
   *          cacheTtlMs?: number, negativeTtlMs?: number, searchCacheTtlMs?: number,
   *          resolveCacheTtlMs?: number, requestTimeoutMs?: number, timeoutMs?: number,
   *          candidateLimit?: number, candidatesToFetch?: number, failureThreshold?: number,
   *          circuitCooldownMs?: number, maxMemoryEntries?: number, now?: () => number}} [options]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.cacheDir = opts.cacheDir ? path.resolve(String(opts.cacheDir)) : path.join(__dirname, '..', 'data', 'cache', 'lyrics');
    this.fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : undefined;
    this.logger = opts.logger || null;
    this.log = this.logger && typeof this.logger.child === 'function' ? this.logger.child('lyrics') : this.logger;

    this.cacheTtlMs = this._positiveOption(opts.cacheTtlMs, DEFAULTS.cacheTtlMs);
    this.negativeTtlMs = this._positiveOption(opts.negativeTtlMs, DEFAULTS.negativeTtlMs);
    this.searchCacheTtlMs = this._positiveOption(opts.searchCacheTtlMs, DEFAULTS.searchCacheTtlMs);
    this.resolveCacheTtlMs = this._positiveOption(opts.resolveCacheTtlMs, DEFAULTS.resolveCacheTtlMs);
    this.requestTimeoutMs = this._positiveOption(
      opts.requestTimeoutMs !== undefined ? opts.requestTimeoutMs : opts.timeoutMs,
      DEFAULTS.requestTimeoutMs,
    );
    this.candidateLimit = clampInt(opts.candidateLimit, 10, 100, DEFAULTS.candidateLimit);
    this.candidatesToFetch = clampInt(opts.candidatesToFetch, 1, 20, DEFAULTS.candidatesToFetch);
    this.failureThreshold = clampInt(opts.failureThreshold, 1, 100, DEFAULTS.failureThreshold);
    this.circuitCooldownMs = this._positiveOption(opts.circuitCooldownMs, DEFAULTS.circuitCooldownMs);
    this.maxMemoryEntries = clampInt(opts.maxMemoryEntries, 10, 5000, DEFAULTS.maxMemoryEntries);
    this.cleanMinScore = DEFAULTS.cleanMinScore;
    this.downgradeMinScore = DEFAULTS.downgradeMinScore;
    this.minTitleSimilarity = DEFAULTS.minTitleSimilarity;
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;

    const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
    this._providers = new Map();
    for (const mod of createProviders(env)) {
      if (mod && mod.id) this._providers.set(mod.id, mod);
    }
    this._providerOrder = [
      ...DEFAULT_PROVIDER_ORDER.filter((id) => this._providers.has(id)),
      ...[...this._providers.keys()].filter((id) => !DEFAULT_PROVIDER_ORDER.includes(id)),
    ];

    this._mem = new Map(); // fetchById 缓存：`${provider}:${id}` -> { bundle | negative, expiresAt }
    this._searchMem = new Map(); // 搜索缓存
    this._resolveMem = new Map(); // resolve 结果缓存
    this._inflightFetch = new Map();
    this._inflightSearch = new Map();
    this._inflightResolve = new Map();
    this._pendingClears = new Set();
    this._circuits = new Map(); // providerId -> { failures, openUntil, lastError }
    this._cacheEpoch = 0; // 清缓存/强制刷新时自增，防止进行中的旧请求回写陈旧结果
  }

  _positiveOption(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  _log(level, message, data) {
    try {
      const fn = this.log && typeof this.log[level] === 'function' ? this.log[level] : null;
      if (fn) fn.call(this.log, message, data);
    } catch {}
  }

  // ───────────────────────────── 来源列表 ─────────────────────────────

  /** 同步返回 [{id, name, available}]。available=false 表示该来源正处于熔断冷却期。 */
  listProviders() {
    return this._providerOrder.map((id) => {
      const provider = this._providers.get(id);
      return { id: provider.id, name: provider.name, available: !this._isCircuitOpen(id) };
    });
  }

  // ───────────────────────────── 熔断 ─────────────────────────────

  _isCircuitOpen(providerId) {
    const circuit = this._circuits.get(providerId);
    if (!circuit || !circuit.openUntil) return false;
    if (this.now() >= circuit.openUntil) {
      circuit.openUntil = 0;
      circuit.failures = 0;
      this._log('info', `来源 ${providerId} 熔断冷却结束，恢复尝试`);
      return false;
    }
    return true;
  }

  _noteSuccess(providerId) {
    const circuit = this._circuits.get(providerId);
    if (circuit) {
      circuit.failures = 0;
      circuit.openUntil = 0;
    }
  }

  _noteFailure(providerId, err) {
    if (!err || err.transient !== true) return;
    const now = this.now();
    const circuit = this._circuits.get(providerId) || { failures: 0, openUntil: 0, lastError: null };
    if (circuit.openUntil && now < circuit.openUntil) return;
    circuit.failures += 1;
    circuit.lastError = String(err.message || err);
    if (circuit.failures >= this.failureThreshold) {
      circuit.openUntil = now + this.circuitCooldownMs;
      this._log('warn', `来源 ${providerId} 连续失败 ${circuit.failures} 次，熔断 ${Math.round(this.circuitCooldownMs / 1000)}s：${circuit.lastError}`);
    }
    this._circuits.set(providerId, circuit);
  }

  // ───────────────────────────── 缓存底层 ─────────────────────────────

  _key(providerId, id) {
    return `${providerId}:${id}`;
  }

  _cachePath(providerId, id) {
    const safeProvider = String(providerId).replace(/[^a-zA-Z0-9_-]/g, '');
    const safeId = encodeURIComponent(String(id));
    return path.join(this.cacheDir, `${safeProvider}-${safeId}.json`);
  }

  _memGet(map, key) {
    const hit = map.get(key);
    if (!hit) return null;
    if (!(Number(hit.expiresAt) > this.now())) {
      map.delete(key);
      return null;
    }
    return hit;
  }

  _memSet(map, key, value, ttlMs) {
    if (map.size >= this.maxMemoryEntries && !map.has(key)) {
      const oldest = map.keys().next();
      if (!oldest.done) map.delete(oldest.value);
    }
    map.set(key, { value, expiresAt: this.now() + Math.max(1, ttlMs) });
  }

  _memGetFetch(key) {
    const hit = this._memGet(this._mem, key);
    return hit ? hit.value : null;
  }

  _memSetFetch(key, entry, ttlMs) {
    this._memSet(this._mem, key, entry, ttlMs);
  }

  _searchMemGet(key) {
    const hit = this._memGet(this._searchMem, key);
    return hit ? hit.value : null;
  }

  _searchMemSet(key, value, ttlMs) {
    this._memSet(this._searchMem, key, value, ttlMs);
  }

  _resolveMemGet(key) {
    const hit = this._memGet(this._resolveMem, key);
    return hit ? hit.value : null;
  }

  _resolveMemSet(key, value, ttlMs) {
    this._memSet(this._resolveMem, key, value, ttlMs);
  }

  async _unlinkQuiet(file) {
    try {
      await fsp.unlink(file);
      return true;
    } catch {
      return false;
    }
  }

  async _awaitPendingClears() {
    if (!this._pendingClears.size) return;
    try {
      await Promise.allSettled([...this._pendingClears]);
    } catch {}
  }

  async _readDiskCache(providerId, id) {
    await this._awaitPendingClears();
    const file = this._cachePath(providerId, id);
    let text;
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch {
      return null;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      await this._unlinkQuiet(file);
      return null;
    }
    if (!data || typeof data !== 'object') {
      await this._unlinkQuiet(file);
      return null;
    }
    const now = this.now();
    const expiresAt = Number(data.expiresAt) || (Number(data.cachedAt) > 0 ? Number(data.cachedAt) + this.cacheTtlMs : 0);
    if (!(expiresAt > now)) {
      await this._unlinkQuiet(file);
      return null;
    }
    if (data.negative === true) {
      return {
        negative: true,
        expiresAt,
        code: data.code === ERROR_CODES.PROVIDER_ERROR ? ERROR_CODES.PROVIDER_ERROR : ERROR_CODES.LYRIC_NOT_FOUND,
        message: typeof data.message === 'string' && data.message ? data.message : '该歌曲没有可用歌词',
      };
    }
    if (data.bundle && typeof data.bundle === 'object') {
      return { bundle: data.bundle, expiresAt };
    }
    await this._unlinkQuiet(file);
    return null;
  }

  async _writeDiskCache(providerId, id, payload) {
    let tmp = null;
    try {
      await fsp.mkdir(this.cacheDir, { recursive: true });
      const file = this._cachePath(providerId, id);
      tmp = `${file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(payload), 'utf8');
      await fsp.rename(tmp, file);
      tmp = null;
    } catch (err) {
      this._log('debug', `写入歌词缓存失败：${err && err.message ? err.message : err}`);
      if (tmp) await this._unlinkQuiet(tmp);
    }
  }

  /**
   * 清除缓存并让后续请求重新拉取。同步清内存 / 去重表；返回删除磁盘文件的 Promise<number>。
   * - clearCache(providerId, id)：清除某首歌词（正/负缓存 + 内存搜索/解析缓存）
   * - clearCache(providerId)：清除某来源所有磁盘缓存
   * - clearCache()：清除全部
   * 注意：controller 里现有 `clearCache?.(...)` 未 await 也没问题——内存已同步失效，
   * 进行中的磁盘删除会被 fetchById 通过 _pendingClears 等待。
   */
  clearCache(providerId, id) {
    const provider = providerId === undefined || providerId === null || providerId === '' || providerId === 'all' || providerId === '*'
      ? null
      : String(providerId);
    const hasId = id !== undefined && id !== null && id !== '';
    const idText = hasId ? String(id) : null;

    // 1) 同步失效内存与进行中请求表
    this._cacheEpoch += 1;
    try {
      if (provider && hasId) {
        const key = this._key(provider, idText);
        this._mem.delete(key);
        this._inflightFetch.delete(key);
      } else if (provider) {
        const prefix = `${provider}:`;
        for (const key of [...this._mem.keys()]) if (key.startsWith(prefix)) this._mem.delete(key);
        for (const key of [...this._inflightFetch.keys()]) if (key.startsWith(prefix)) this._inflightFetch.delete(key);
      } else {
        this._mem.clear();
        this._inflightFetch.clear();
      }
      this._searchMem.clear();
      this._resolveMem.clear();
      this._inflightSearch.clear();
      this._inflightResolve.clear();
    } catch {}

    // 2) 异步删磁盘文件；删除完成前，fetchById 的磁盘读取会等待
    const job = (async () => {
      let removed = 0;
      try {
        if (provider && hasId) {
          if (await this._unlinkQuiet(this._cachePath(provider, idText))) removed += 1;
        } else {
          let names = [];
          try {
            names = await fsp.readdir(this.cacheDir);
          } catch {
            names = [];
          }
          const prefix = provider ? `${provider}-` : '';
          for (const name of names) {
            if (!name.endsWith('.json')) continue;
            if (prefix && !name.startsWith(prefix)) continue;
            if (await this._unlinkQuiet(path.join(this.cacheDir, name))) removed += 1;
          }
        }
      } catch {}
      return removed;
    })();
    this._pendingClears.add(job);
    const done = () => this._pendingClears.delete(job);
    job.then(done, done);
    return job;
  }

  /** 强制刷新 resolve 前的内存失效（不删磁盘；候选 fetch 时按 id 清缓存）。 */
  _prepareForceResolve() {
    this._cacheEpoch += 1;
    this._resolveMem.clear();
    this._searchMem.clear();
    this._inflightResolve.clear();
    this._inflightSearch.clear();
  }

  // ───────────────────────────── 来源调用辅助 ─────────────────────────────

  _providerRuntime() {
    return { fetchImpl: this.fetchImpl, timeoutMs: this.requestTimeoutMs, logger: this.log };
  }

  /** 把来源抛出的任意错误统一成 Error(code='LYRIC_NOT_FOUND'|'PROVIDER_ERROR')，并保留 transient 标记。 */
  _normalizeProviderError(provider, err) {
    const name = provider && provider.name ? provider.name : '歌词来源';
    if (err && (err.code === ERROR_CODES.LYRIC_NOT_FOUND || err.code === ERROR_CODES.PROVIDER_ERROR)) {
      return createLyricsError(err.code, String(err.message || '歌词获取失败'), {
        cause: err,
        transient: err.transient === true,
        status: err.status,
        empty: err.empty,
        timeout: err.timeout,
        cached: err.cached,
      });
    }
    return createLyricsError(
      ERROR_CODES.PROVIDER_ERROR,
      `${name}请求失败：${err && err.message ? err.message : String(err)}`,
      { cause: err, transient: true },
    );
  }

  /**
   * 把来源返回的原始歌词（未解析）组装成标准化 bundle。
   * 空歌词 / 仅占位提示（且非纯音乐）→ 抛 LYRIC_NOT_FOUND，让调用方继续尝试下一个候选/来源。
   */
  _buildBundle(provider, id, raw) {
    if (!raw || typeof raw !== 'object') {
      throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `${provider.name}返回了无法识别的歌词数据`, { transient: true });
    }
    const rawLrc = typeof raw.rawLrc === 'string' ? raw.rawLrc : '';
    const instrumentalFlag = raw.instrumental === true;
    let parsed;
    if (!rawLrc.trim()) {
      parsed = {
        lines: [],
        synced: false,
        instrumental: instrumentalFlag,
        meta: { title: '', artist: '', album: '', by: '', offsetMs: 0 },
      };
    } else {
      parsed = parseLrc(rawLrc, {
        translationText: typeof raw.translationText === 'string' ? raw.translationText : '',
        romajiText: typeof raw.romajiText === 'string' ? raw.romajiText : '',
      });
    }
    if (!parsed.instrumental && (!Array.isArray(parsed.lines) || parsed.lines.length === 0)) {
      throw createLyricsError(ERROR_CODES.LYRIC_NOT_FOUND, `${provider.name}没有该歌曲的可用歌词（歌词为空或仅为占位提示）`);
    }
    const meta = parsed.meta || { title: '', artist: '', album: '', by: '', offsetMs: 0 };
    const offsetMs = Number.isFinite(Number(meta.offsetMs)) ? Math.round(Number(meta.offsetMs)) : 0;
    const title = cleanString(raw.title, 200) || cleanString(meta.title, 200);
    const artist = cleanString(raw.artist, 200) || cleanString(meta.artist, 200);
    const album = cleanString(raw.album, 200) || cleanString(meta.album, 200);
    const durationMs = toPositiveInt(raw.durationMs);
    const albumArt = toHttpsUrl(typeof raw.albumArt === 'string' ? raw.albumArt : '');
    return {
      provider: provider.id,
      providerName: provider.name,
      id: String(id),
      title,
      artist,
      album,
      durationMs: durationMs || null,
      albumArt: albumArt || null,
      lines: parsed.lines,
      synced: parsed.synced,
      instrumental: Boolean(parsed.instrumental),
      rawLrc,
      fetchedAt: this.now(),
      // 附加字段：LRC [offset:] 与元数据；lines 时间不做平移（由播放器统一控制 offset）。
      offsetMs,
      meta: {
        title: cleanString(meta.title, 200),
        artist: cleanString(meta.artist, 200),
        album: cleanString(meta.album, 200),
        by: cleanString(meta.by, 200),
        offsetMs,
      },
    };
  }

  // ───────────────────────────── fetchById ─────────────────────────────

  /**
   * 按来源 + ID 获取标准化歌词 bundle。
   * @param {string} providerId
   * @param {string|number} id
   * @param {{force?: boolean}} [options] force=true 时忽略并清除该 key 的缓存
   * @returns {Promise<object>}
   */
  async fetchById(providerId, id, options = {}) {
    const pid = String(providerId === undefined || providerId === null ? '' : providerId).trim();
    const sid = String(id === undefined || id === null ? '' : id).trim();
    const provider = this._providers.get(pid);
    if (!provider) {
      throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `未注册或未启用的歌词来源：${pid || '(空)'}`);
    }
    if (!sid) throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, '缺少歌词 ID');
    const force = Boolean(options && options.force === true);
    const key = this._key(pid, sid);

    if (force) await this.clearCache(pid, sid);

    const existing = this._inflightFetch.get(key);
    if (existing) {
      // 同 key 并发请求复用同一个进行中的 Promise；每个调用方拿到独立副本，避免互相修改。
      return existing.then((bundle) => cloneValue(bundle));
    }

    const task = this._fetchByIdInner(provider, pid, sid, { force });
    this._inflightFetch.set(key, task);
    const cleanup = () => {
      if (this._inflightFetch.get(key) === task) this._inflightFetch.delete(key);
    };
    task.then(cleanup, cleanup);
    const bundle = await task;
    return cloneValue(bundle);
  }

  async _fetchByIdInner(provider, pid, sid, { force }) {
    const key = this._key(pid, sid);

    if (!force) {
      const mem = this._memGetFetch(key);
      if (mem) {
        if (mem.negative) {
          throw createLyricsError(mem.code || ERROR_CODES.LYRIC_NOT_FOUND, mem.message || '该歌曲没有可用歌词', { cached: true });
        }
        if (mem.bundle) return mem.bundle;
      }
      const disk = await this._readDiskCache(pid, sid);
      if (disk) {
        const ttlLeft = Math.max(1000, Number(disk.expiresAt) - this.now());
        if (disk.negative) {
          this._memSetFetch(key, { negative: true, code: disk.code, message: disk.message }, Math.min(this.negativeTtlMs, ttlLeft));
          throw createLyricsError(disk.code, disk.message, { cached: true });
        }
        if (disk.bundle) {
          this._memSetFetch(key, { bundle: disk.bundle }, Math.min(this.cacheTtlMs, ttlLeft));
          return disk.bundle;
        }
      }
    }

    const epoch = this._cacheEpoch;
    let raw;
    try {
      raw = await provider.fetchById(sid, this._providerRuntime());
    } catch (err) {
      const normalized = this._normalizeProviderError(provider, err);
      if (normalized.transient === true) {
        this._noteFailure(pid, normalized);
        throw normalized;
      }
      if (normalized.code === ERROR_CODES.LYRIC_NOT_FOUND) {
        this._noteSuccess(pid);
        if (this._cacheEpoch === epoch) {
          const now = this.now();
          this._memSetFetch(key, { negative: true, code: normalized.code, message: normalized.message }, this.negativeTtlMs);
          await this._writeDiskCache(pid, sid, {
            version: 1,
            negative: true,
            provider: pid,
            id: sid,
            code: normalized.code,
            message: normalized.message,
            cachedAt: now,
            expiresAt: now + this.negativeTtlMs,
          });
        }
      }
      throw normalized;
    }

    let bundle;
    try {
      bundle = this._buildBundle(provider, sid, raw);
    } catch (err) {
      const normalized = err && err.code ? this._normalizeProviderError(provider, err) : this._normalizeProviderError(provider, err);
      if (normalized.transient === true) {
        this._noteFailure(pid, normalized);
        throw normalized;
      }
      if (normalized.code === ERROR_CODES.LYRIC_NOT_FOUND) {
        this._noteSuccess(pid);
        if (this._cacheEpoch === epoch) {
          const now = this.now();
          this._memSetFetch(key, { negative: true, code: normalized.code, message: normalized.message }, this.negativeTtlMs);
          await this._writeDiskCache(pid, sid, {
            version: 1,
            negative: true,
            provider: pid,
            id: sid,
            code: normalized.code,
            message: normalized.message,
            cachedAt: now,
            expiresAt: now + this.negativeTtlMs,
          });
        }
      }
      throw normalized;
    }

    this._noteSuccess(pid);
    if (this._cacheEpoch === epoch) {
      const now = this.now();
      this._memSetFetch(key, { bundle }, this.cacheTtlMs);
      await this._writeDiskCache(pid, sid, {
        version: 1,
        provider: pid,
        id: sid,
        bundle,
        cachedAt: now,
        expiresAt: now + this.cacheTtlMs,
      });
    }
    return bundle;
  }

  // ───────────────────────────── search（公共搜索） ─────────────────────────────

  /**
   * 公共搜索（控制台搜索框 / 手动选歌 / 锁定歌词）。
   * 不再直接返回上游原始顺序：先拉候选池（网易云 100 / LRCLIB 20 / QQ 30），
   * 再用与 resolve 相同的标题、歌手、版本词、时长规则重排，返回前 limit 条。
   * 例：search('netease', '晴天 周杰伦') → 第一条即 186016「晴天 - 周杰伦」。
   * @returns {Promise<Array<{provider,providerName,id,title,artist,album,durationMs,albumArt}>>}
   */
  async search(providerId, query, options = {}) {
    const pid = cleanString(providerId, 40).toLowerCase() || 'netease';
    const provider = this._providers.get(pid);
    if (!provider) {
      throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `未注册或未启用的歌词来源：${pid}`);
    }
    const q = cleanString(query, 240);
    if (!q) return [];
    const opts = options && typeof options === 'object' ? options : {};
    const limit = clampInt(opts.limit, 1, 20, 8);
    const force = opts.force === true;
    const key = `pub|${pid}|${q}|${limit}`;

    if (!force) {
      const cached = this._searchMemGet(key);
      if (cached) return cloneValue(cached);
    }
    if (this._isCircuitOpen(pid)) {
      const err = createLyricsError(ERROR_CODES.PROVIDER_ERROR, `${provider.name}暂时不可用（近期连续失败，熔断冷却中）`);
      err.circuitOpen = true;
      throw err;
    }
    if (!force) {
      const existing = this._inflightSearch.get(key);
      if (existing) return existing.then((value) => cloneValue(value));
    }

    const epoch = this._cacheEpoch;
    const task = (async () => {
      const queryInfo = parseSearchQuery(q);
      const poolLimit = clampInt(provider.searchPoolSize, 1, 100, 20);
      let raw;
      try {
        raw = typeof provider.searchForQuery === 'function'
          ? await provider.searchForQuery(q, { ...this._providerRuntime(), limit: poolLimit, queryInfo })
          : await provider.search(q, { ...this._providerRuntime(), limit: poolLimit });
      } catch (err) {
        const normalized = this._normalizeProviderError(provider, err);
        if (normalized.transient === true) this._noteFailure(pid, normalized);
        throw normalized;
      }
      let list = normalizeSearchResults(raw, provider, 0);

      // LRCLIB 的 q 全文搜索偶尔为空：按查询的两种两段切分走结构化 track_name/artist_name 兜底。
      if (!list.length && provider.id === 'lrclib' && typeof provider.searchTrack === 'function' && queryInfo.structuredFallbacks.length) {
        for (const fallback of queryInfo.structuredFallbacks) {
          try {
            const structured = await provider.searchTrack(
              { title: fallback.title, artist: fallback.artist, album: '', durationMs: 0 },
              { ...this._providerRuntime(), withArtist: Boolean(fallback.artist), limit: poolLimit },
            );
            const more = normalizeSearchResults(structured, provider, 0);
            if (more.length) {
              list = more;
              break;
            }
          } catch (err) {
            const normalized = this._normalizeProviderError(provider, err);
            if (normalized.transient === true) {
              this._noteFailure(pid, normalized);
              throw normalized;
            }
          }
        }
      }
      this._noteSuccess(pid);

      // 按匹配逻辑重排候选池，取前 limit 条
      let top = rankSearchCandidates(queryInfo, list).slice(0, limit).map((entry) => entry.candidate);

      // 必要时补全封面 / 时长（目前仅网易云实现：详情接口批量补全，失败不影响搜索）
      if (top.length && typeof provider.enrich === 'function') {
        try {
          const enriched = await provider.enrich(top, this._providerRuntime());
          if (Array.isArray(enriched) && enriched.length === top.length) top = enriched;
        } catch {}
      }

      const result = top.map(toPublicCandidate);
      if (this._cacheEpoch === epoch) this._searchMemSet(key, result, this.searchCacheTtlMs);
      return result;
    })();
    this._inflightSearch.set(key, task);
    const cleanup = () => {
      if (this._inflightSearch.get(key) === task) this._inflightSearch.delete(key);
    };
    task.then(cleanup, cleanup);
    const list = await task;
    return cloneValue(list);
  }

  // ───────────────────────────── resolve ─────────────────────────────

  /**
   * 自动匹配歌词；任何单来源错误都不会抛出。
   * @param {{title?: string, artist?: string, album?: string, durationMs?: number, providerHint?: string|null}} track
   * @param {{providerHint?: string|null, preferredProvider?: string, force?: boolean}} [options]
   * @returns {Promise<object|null>} bundle + { matched:true, score, attempts }；全部失败返回 null
   */
  async resolve(track, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const rawTrack = track && typeof track === 'object' ? track : {};
    const title = cleanString(rawTrack.title, 200);
    if (!title) {
      this._log('debug', 'resolve 跳过：曲目缺少标题');
      return null;
    }
    const hintSource = opts.providerHint !== undefined ? opts.providerHint : rawTrack.providerHint;
    const normalizedTrack = {
      title,
      artist: normalizeArtistName(rawTrack.artist),
      album: cleanString(rawTrack.album, 200),
      durationMs: toPositiveInt(rawTrack.durationMs),
      providerHint: cleanString(hintSource, 40).toLowerCase() || null,
    };
    const preferredProvider = cleanString(opts.preferredProvider, 40).toLowerCase() || 'auto';
    const force = opts.force === true;
    const cacheKey = `resolve|${JSON.stringify([
      normalizedTrack.title,
      normalizedTrack.artist,
      normalizedTrack.album,
      normalizedTrack.durationMs,
      normalizedTrack.providerHint || '',
      preferredProvider,
    ])}`;

    if (force) this._prepareForceResolve();

    if (!force) {
      const cached = this._resolveMemGet(cacheKey);
      if (cached) {
        this._log('debug', `resolve 命中内存缓存：${normalizedTrack.title} - ${normalizedTrack.artist || '未知歌手'}`);
        return cloneValue(cached);
      }
      const existing = this._inflightResolve.get(cacheKey);
      if (existing) {
        const shared = await existing;
        return shared ? cloneValue(shared) : null;
      }
    }

    const epoch = this._cacheEpoch;
    const task = this._resolveTrack(normalizedTrack, { providerHint: normalizedTrack.providerHint, preferredProvider, force })
      .catch((err) => {
        this._log('error', `歌词解析异常：${err && err.message ? err.message : err}`);
        return null;
      });
    this._inflightResolve.set(cacheKey, task);
    const cleanup = () => {
      if (this._inflightResolve.get(cacheKey) === task) this._inflightResolve.delete(cacheKey);
    };
    task.then(cleanup, cleanup);

    const result = await task;
    if (result && this._cacheEpoch === epoch) {
      this._resolveMemSet(cacheKey, result, this.resolveCacheTtlMs);
    }
    return result ? cloneValue(result) : null;
  }

  _buildChain(providerHint, preferredProvider) {
    const ids = [];
    const add = (value) => {
      const pid = cleanString(value, 40).toLowerCase();
      if (!pid || pid === 'auto') return;
      if (!this._providers.has(pid)) return;
      if (!ids.includes(pid)) ids.push(pid);
    };
    // 首选链：preferredProvider（非 auto）→ providerHint → 默认顺序（netease → lrclib → 其他已注册来源）。
    add(preferredProvider);
    add(providerHint);
    for (const id of this._providerOrder) add(id);
    return ids.map((id) => this._providers.get(id));
  }

  _createPlan(provider, track) {
    const queries = [];
    if (track.artist) queries.push({ kind: 'full', withArtist: true, text: `${track.title} ${track.artist}` });
    queries.push({ kind: 'title', withArtist: false, text: track.title });
    return {
      provider,
      track,
      queries,
      queryIndex: 0,
      exhausted: false,
      candidates: new Map(),
      seq: 0,
      fetchedIds: new Set(),
      fetchedCount: 0,
      fetchFailures: [],
      attempted: false,
      aborted: false,
      lastError: null,
      skipReason: '',
      fallbackObtained: false,
    };
  }

  _sortedCandidates(plan) {
    return [...plan.candidates.values()].sort((a, b) => b.score - a.score || a.seq - b.seq);
  }

  async _searchTrackCached(provider, track, query, { force }) {
    const key = `track|${provider.id}|${query.withArtist ? 'full' : 'title'}|${track.title}|${track.artist}`;
    if (!force) {
      const cached = this._searchMemGet(key);
      if (cached) return cloneValue(cached);
      const existing = this._inflightSearch.get(key);
      if (existing) return existing.then((value) => cloneValue(value));
    }
    const epoch = this._cacheEpoch;
    const task = (async () => {
      const rawList = await provider.searchTrack(track, {
        ...this._providerRuntime(),
        query: query.text,
        withArtist: query.withArtist,
        limit: this.candidateLimit,
      });
      const list = normalizeSearchResults(rawList, provider, 0);
      if (this._cacheEpoch === epoch) this._searchMemSet(key, list, this.searchCacheTtlMs);
      return list;
    })();
    this._inflightSearch.set(key, task);
    const cleanup = () => {
      if (this._inflightSearch.get(key) === task) this._inflightSearch.delete(key);
    };
    task.then(cleanup, cleanup);
    const list = await task;
    return cloneValue(list);
  }

  /** 执行 plan 的下一个搜索 query（先 title artist，再 title）；失败返回规范化错误（不再抛）。 */
  async _runNextQuery(plan, { force }) {
    if (plan.exhausted) return null;
    if (plan.queryIndex >= plan.queries.length) {
      plan.exhausted = true;
      return null;
    }
    const query = plan.queries[plan.queryIndex];
    plan.queryIndex += 1;
    plan.attempted = true;
    let list;
    try {
      list = await this._searchTrackCached(plan.provider, plan.track, query, { force });
    } catch (err) {
      const normalized = this._normalizeProviderError(plan.provider, err);
      if (normalized.transient === true) this._noteFailure(plan.provider.id, normalized);
      if (plan.queryIndex >= plan.queries.length) plan.exhausted = true;
      return normalized;
    }
    this._noteSuccess(plan.provider.id);
    for (const candidate of list) {
      if (plan.candidates.has(candidate.id)) continue;
      const scored = scoreCandidate(plan.track, candidate);
      plan.candidates.set(candidate.id, { candidate, ...scored, seq: plan.seq });
      plan.seq += 1;
    }
    if (plan.queryIndex >= plan.queries.length) plan.exhausted = true;
    return null;
  }

  /**
   * 取 plan 中下一个尚未 fetch 的候选：
   *  - mode='primary'：只要 clean 候选；
   *  - mode='secondary'：任何 downgrade 候选（含 clean，用于第二轮续试）。
   * 当本轮没有合适候选时，会继续执行下一个搜索 query；query 用完仍没有则返回 null。
   */
  async _nextCandidate(plan, mode, { force }) {
    if (plan.aborted) return null;
    const wanted = mode === 'primary' ? (entry) => entry.clean === true : (entry) => entry.downgrade === true;
    for (;;) {
      const ready = this._sortedCandidates(plan).filter((entry) => wanted(entry) && !plan.fetchedIds.has(entry.candidate.id));
      if (ready.length) return ready[0];
      if (plan.exhausted) return null;
      const error = await this._runNextQuery(plan, { force });
      if (error) {
        plan.lastError = error;
        plan.aborted = true;
        return null;
      }
    }
  }

  /**
   * 对一个来源执行一轮候选抓取。
   * 返回 { kind:'synced'|'fallback', bundle, candidate, provider, score } 或 null。
   * 遇到同步歌词立即返回 synced；纯文本 / 纯音乐记为 fallback 并继续找下一个候选。
   */
  async _runPassForPlan(plan, mode, { force }) {
    let fetchedHere = 0;
    let fallback = null;
    while (fetchedHere < this.candidatesToFetch) {
      let next;
      try {
        next = await this._nextCandidate(plan, mode, { force });
      } catch (err) {
        plan.lastError = this._normalizeProviderError(plan.provider, err);
        plan.aborted = true;
        break;
      }
      if (!next) break;
      plan.fetchedIds.add(next.candidate.id);
      plan.fetchedCount += 1;
      fetchedHere += 1;
      plan.attempted = true;

      let bundle;
      try {
        bundle = await this.fetchById(plan.provider.id, next.candidate.id, { force });
      } catch (err) {
        const normalized = err && (err.code === ERROR_CODES.LYRIC_NOT_FOUND || err.code === ERROR_CODES.PROVIDER_ERROR)
          ? this._normalizeProviderError(plan.provider, err)
          : this._normalizeProviderError(plan.provider, err);
        plan.fetchFailures.push(`${formatCandidate(next.candidate)}：${normalized.message}`);
        if (normalized.transient === true) {
          this._noteFailure(plan.provider.id, normalized);
          plan.aborted = true;
          break;
        }
        // 未收录 / 仅占位：视为该候选没有歌词，继续下一个；上游有响应，重置失败计数。
        this._noteSuccess(plan.provider.id);
        continue;
      }
      this._noteSuccess(plan.provider.id);

      if (bundle.synced === true && bundle.instrumental !== true && Array.isArray(bundle.lines) && bundle.lines.length > 0) {
        return { kind: 'synced', bundle, candidate: next.candidate, provider: plan.provider, score: next.score };
      }
      // 未同步纯文本 / 纯音乐：留作兜底；继续尝试其他候选寻找同步歌词。
      plan.fallbackObtained = true;
      if (!fallback) fallback = { kind: 'fallback', bundle, candidate: next.candidate, provider: plan.provider, score: next.score };
    }
    return fallback;
  }

  _describePlanFailure(plan) {
    if (plan.skipReason) return plan.skipReason;
    if (plan.lastError) return truncateText(`搜索失败：${plan.lastError.message || plan.lastError}`);
    const scored = this._sortedCandidates(plan);
    if (plan.fallbackObtained) return '仅找到未同步歌词（纯文本/纯音乐），未被采用';
    if (plan.fetchFailures.length) {
      return truncateText(`候选歌词不可用：${plan.fetchFailures.join('；')}`, 300);
    }
    const cleanEligible = scored.filter((entry) => entry.clean);
    const downgradeEligible = scored.filter((entry) => entry.downgrade && !entry.clean);
    const unfetchedClean = cleanEligible.filter((entry) => !plan.fetchedIds.has(entry.candidate.id));
    let base;
    if (cleanEligible.length) {
      base = `已尝试 ${cleanEligible.length - unfetchedClean.length} 个候选但未取得可用歌词`;
      if (unfetchedClean.length) base += `（仍有 ${unfetchedClean.length} 个候选未尝试）`;
    } else if (downgradeEligible.length) {
      const top = downgradeEligible[0];
      base = `仅有降级候选（最高分 ${formatScore(top.score)}：${formatCandidate(top.candidate)}）`;
    } else if (scored.length) {
      const top = scored[0];
      base = `候选匹配度不足（最高分 ${formatScore(top.score)}：${formatCandidate(top.candidate)}）`;
    } else {
      base = '未找到候选歌曲';
    }
    return truncateText(base, 300);
  }

  _buildAttempts(plans, resultProviderId) {
    const list = [];
    for (const plan of plans) {
      if (!plan.attempted) continue;
      const provider = plan.provider;
      if (provider.id === resultProviderId) {
        list.push({ provider: provider.id, providerName: provider.name, ok: true, reason: null });
      } else {
        list.push({
          provider: provider.id,
          providerName: provider.name,
          ok: false,
          reason: this._describePlanFailure(plan),
        });
      }
    }
    return list;
  }

  _finalizeResolve(outcome, plans, track) {
    const attempts = this._buildAttempts(plans, outcome.provider.id);
    const result = {
      ...cloneValue(outcome.bundle),
      matched: true,
      score: outcome.score,
      attempts,
    };
    this._log('info', `歌词命中：「${track.title} - ${track.artist || '未知歌手'}」← ${outcome.provider.name}（id=${outcome.bundle.id}，得分 ${formatScore(outcome.score)}${outcome.kind === 'fallback' ? '，非同步兜底' : ''}）`, {
      provider: outcome.provider.id,
      id: outcome.bundle.id,
      score: outcome.score,
      attempts,
    });
    return result;
  }

  async _resolveTrack(track, { providerHint, preferredProvider, force }) {
    const chain = this._buildChain(providerHint, preferredProvider);
    if (!chain.length) {
      this._log('warn', '没有已注册的歌词来源，无法解析歌词');
      return null;
    }
    const plans = chain.map((provider) => this._createPlan(provider, track));
    this._log('info', `解析歌词：「${track.title} - ${track.artist || '未知歌手'}」（来源链：${chain.map((p) => p.id).join(' → ')}）`, {
      durationMs: track.durationMs || null,
      providerHint: providerHint || null,
      preferredProvider,
    });

    // ── 第一轮：只试 clean 候选（标题吻合、歌手不冲突、版本不冲突、时长不冲突）──
    let fallback = null;
    for (const plan of plans) {
      const provider = plan.provider;
      if (this._isCircuitOpen(provider.id)) {
        plan.attempted = true;
        plan.aborted = true;
        plan.skipReason = `${provider.name}暂时不可用（近期连续失败，熔断冷却中）`;
        continue;
      }
      plan.attempted = true;
      let outcome = null;
      try {
        outcome = await this._runPassForPlan(plan, 'primary', { force });
      } catch (err) {
        plan.lastError = this._normalizeProviderError(provider, err);
        plan.aborted = true;
      }
      if (outcome && outcome.kind === 'synced') {
        return this._finalizeResolve(outcome, plans, track);
      }
      if (outcome && outcome.kind === 'fallback' && !fallback) fallback = outcome;
    }
    if (fallback) {
      // 干净候选只找到纯文本/纯音乐：优先于“翻唱/伴奏/Live”等降级候选，直接返回。
      return this._finalizeResolve(fallback, plans, track);
    }

    // ── 第二轮：干净候选全部失败后，才尝试降级候选（翻唱/伴奏/Live/歌手不符/时长偏差大等）──
    let secondFallback = null;
    for (const plan of plans) {
      if (plan.aborted) continue;
      if (this._isCircuitOpen(plan.provider.id)) {
        if (!plan.skipReason) plan.skipReason = `${plan.provider.name}暂时不可用（近期连续失败，熔断冷却中）`;
        plan.aborted = true;
        continue;
      }
      plan.attempted = true;
      let outcome = null;
      try {
        outcome = await this._runPassForPlan(plan, 'secondary', { force });
      } catch (err) {
        plan.lastError = this._normalizeProviderError(plan.provider, err);
        plan.aborted = true;
      }
      if (outcome && outcome.kind === 'synced') {
        return this._finalizeResolve(outcome, plans, track);
      }
      if (outcome && outcome.kind === 'fallback' && !secondFallback) secondFallback = outcome;
    }
    if (secondFallback) return this._finalizeResolve(secondFallback, plans, track);

    const attempts = this._buildAttempts(plans, null);
    this._log('warn', `未找到歌词：「${track.title} - ${track.artist || '未知歌手'}」`, { attempts });
    return null;
  }
}

// 兼容 `require('./lyrics-service')` 直接拿到类，以及 `const { LyricsService } = require(...)` 两种写法。
module.exports = LyricsService;
module.exports.LyricsService = LyricsService;
module.exports.default = LyricsService;
module.exports.createLyricsService = (options) => new LyricsService(options);
module.exports.DEFAULTS = DEFAULTS;
module.exports._internal = {
  DEFAULTS,
  VERSION_PATTERNS,
  normalizeForMatch,
  compactKey,
  coreTitle,
  titleKeys,
  bigramDice,
  artistModel,
  artistMatch,
  titleSimilarity,
  extractVersionTokens,
  compareVersions,
  scoreCandidate,
  parseSearchQuery,
  scoreSearchCandidate,
  rankSearchCandidates,
  toPublicCandidate,
  normalizeArtistName,
  normalizeSearchResults,
  formatCandidate,
  formatScore,
};

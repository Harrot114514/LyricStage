'use strict';

/**
 * LyricStage · 歌词解析（lyrics-engine）
 * ---------------------------------------------------------------------------
 * parseLrc(lrcText, { translationText, romajiText })
 *   -> { lines: [{ timeMs, text, translation, romaji }], synced, instrumental,
 *        meta: { title, artist, album, by, offsetMs } }
 * parsePlainLyrics(text)
 *   -> { lines, synced: false, instrumental, meta }
 *
 * 设计约定（与 docs/CONTRACT.md §7 及 docs/LYRICS_PROVIDERS.md 一致）：
 *  - 支持 [mm:ss.xx] / [mm:ss.xxx] / [mm:ss] / [mm:ss:xx]，一行多个行首时间戳；
 *  - 只把“行首连续的时间戳”当作歌词行时间；正文里的 [mm:ss.xx] 与 <mm:ss.xx>
 *    增强标签会被剥离（正文里的时间戳不会新增歌词行）；
 *  - 同一时间戳的多行全部保留，按出现顺序稳定排序；
 *  - 只有时间戳没有文字的行会被丢弃（间奏期间保持上一句，符合直播叠加习惯）；
 *  - 翻译 / 罗马音按时间戳对齐，容差 ±150ms；无时间戳的翻译文本不会被使用；
 *  - 纯音乐行（「纯音乐，请欣赏」/ Instrumental 等）→ instrumental:true, lines:[]；
 *    「暂无歌词」等占位行 → lines:[], instrumental:false（让上层继续回退其他来源）；
 *  - 制作信息行（作词: / 作曲: / 编曲: 等）是普通歌词行，不丢弃；
 *  - [offset:] 只解析到 meta.offsetMs，不修改任何行时间（由播放器/上层统一处理）；
 *  - parsePlainLyrics 的行 timeMs 固定为 0，synced:false；
 *  - 所有文本会做 HTML 实体解码（&#58;、&amp; 等）、BOM 去除、CRLF 归一。
 */

const ALIGN_TOLERANCE_MS = 150;

const NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  middot: '·',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  divide: '÷',
  deg: '°',
  laquo: '«',
  raquo: '»',
  sup2: '²',
});

/** true = 该行存在时间戳（仅用于测试/诊断，不参与解析）。 */
const TIMESTAMP_PROBE_RE = /\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/;

const LEADING_TS_RE = /^\s*\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/;
const ANY_TS_RE = /\[\s*(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\s*\]/g;
const ENHANCED_TS_RE = /<\s*(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\s*>/g;

// 形如 [ti:...] / [ar:...] 的标签；键只允许字母开头（纯数字时间戳不会命中）。
const META_TAG_RE = /^\[([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*?)\]\s*$/;
// 已知元数据键（命中即消费，不作为歌词）；其余 [xxx:yyy]（如 [Verse 1: ...]）在纯文本里保留。
const KNOWN_META_KEYS = new Set([
  'ti', 'title', 'ar', 'artist', 'al', 'album', 'by', 'offset', 'offsetms', 'offset_ms',
  'length', 're', 've', 'au', 'tool', 'encoding', 'language', 'id', 'hash', 'total',
  'sign', 'qq', 'kana', 'lyricist', 'composer', 'arranger', 'producer', 'lyric', 'music',
]);
const META_FIELD_BY_KEY = Object.freeze({
  ti: 'title',
  title: 'title',
  ar: 'artist',
  artist: 'artist',
  al: 'album',
  album: 'album',
  by: 'by',
  offset: 'offsetMs',
  offsetms: 'offsetMs',
  offset_ms: 'offsetMs',
});

// 制作信息行前缀（仅用于判断“纯音乐 + 制作信息”这种网易云常见组合，不会被丢弃）。
const CREDIT_HEAD_RE = /^(作词|作曲|编曲|制作人|制作|监制|出品|出品人|发行|录音|录音师|录音工程|录音助理|混音|混音师|混音工程|母带|母带师|母带工程|和声|和声编写|吉他|贝斯|鼓|键盘|弦乐|编写|词|曲|演唱|原唱|统筹|企划|宣传|策划|封面|视觉|版权|导演|OP|SP|Lyrics|Lyrics by|Composed|Composer|Arranger|Producer|Written|Recorded|Mixed|Mastered|Vocals|Guitar|Bass|Drums|Piano|Strings|Label|Publisher|Music|Words|Songwriter|Mixing|Mastering|Engineer|Engineered|Additional|Background|Backing|Edited|Editor|A&R|Performer|Performed)$/i;

const PUNCT_STRIP_RE = /[\s\u3000\u200b，,。.！!？?、；;：:（）()\[\]【】<>《》「」『』"'“”‘’~～\-—_·•]/g;

function createEmptyMeta() {
  return { title: '', artist: '', album: '', by: '', offsetMs: 0 };
}

/**
 * 解码 HTML 实体（数字十进制 / 十六进制 + 常见命名实体）。
 * 单次扫描，不会把 &amp;#58; 二次解码成 ':'。
 */
function decodeHtmlEntities(input) {
  if (typeof input !== 'string' || !input.includes('&')) return typeof input === 'string' ? input : '';
  return input.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named !== undefined ? named : match;
  });
}

/** 把任意输入宽松地转成字符串并归一化换行 / BOM / 不换行空格。异常类型返回 ''。 */
function normalizeSourceText(value) {
  let text;
  if (typeof value === 'string') text = value;
  else if (Buffer.isBuffer(value)) text = value.toString('utf8');
  else if (value === null || value === undefined) text = '';
  else if (typeof value === 'number' || typeof value === 'boolean') text = String(value);
  else text = '';
  return text
    .replace(/^\uFEFF+/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\u200b/g, '');
}

function cleanTextFragment(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function fractionToMs(frac) {
  if (frac === undefined || frac === null || frac === '') return 0;
  const digits = String(frac).slice(0, 3);
  if (digits.length === 1) return Number(digits) * 100;
  if (digits.length === 2) return Number(digits) * 10;
  return Number(digits) || 0;
}

function timestampToMs(min, sec, frac) {
  const minutes = Number(min) || 0;
  const seconds = Number(sec) || 0;
  const ms = minutes * 60000 + seconds * 1000 + fractionToMs(frac);
  return Math.max(0, Math.round(ms));
}

/**
 * 剥离行内时间戳：<mm:ss.xx> 增强标签 + 残留的 [mm:ss.xx]。
 * 例：`<00:01.00>Hello <00:02.00>world` -> `Hello world`
 */
function stripEnhancedTags(text) {
  return String(text ?? '')
    .replace(ENHANCED_TS_RE, '')
    .replace(ANY_TS_RE, '');
}

/**
 * 解析一行里行首连续的时间戳。返回 null 表示不是带时间戳的行。
 * 只消费行首（允许空白间隔）的连续 `[mm:ss...]`；正文中的时间戳按“行内标签”剥离。
 */
function extractTimedLine(line) {
  const times = [];
  let rest = String(line ?? '');
  let match;
  // 防御异常输入（例如几千个重复时间戳）：上限 128 个/行。
  while (times.length < 128 && (match = LEADING_TS_RE.exec(rest))) {
    times.push(timestampToMs(match[1], match[2], match[3]));
    rest = rest.slice(match[0].length);
  }
  if (!times.length) return null;
  const text = cleanTextFragment(stripEnhancedTags(decodeHtmlEntities(rest)));
  return { times, text };
}

/** 解析已知元数据标签；非已知标签（或不是标签）返回 null。 */
function parseMetaTag(line) {
  const match = META_TAG_RE.exec(String(line ?? '').trim());
  if (!match) return null;
  const key = match[1].toLowerCase();
  if (!KNOWN_META_KEYS.has(key)) return null;
  return { key, value: cleanTextFragment(decodeHtmlEntities(match[2])) };
}

function applyMetaTag(meta, tag) {
  if (!meta || !tag) return;
  const field = META_FIELD_BY_KEY[tag.key];
  if (!field) return;
  if (field === 'offsetMs') meta.offsetMs = parseOffsetValue(tag.value);
  else meta[field] = String(tag.value ?? '');
}

/** 解析 [offset:500] / [offset:-500] / [offset:+1.5s] / [offset:300ms]。非法值返回 0。 */
function parseOffsetValue(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return 0;
  const compact = raw.replace(/\s+/g, '');
  const match = /^([+-]?)(\d+(?:\.\d+)?)(ms|毫秒|s|秒)?$/i.exec(compact);
  if (!match) {
    const direct = Number(compact);
    return Number.isFinite(direct) ? Math.round(direct) : 0;
  }
  let amount = Number(match[2]);
  if (!Number.isFinite(amount)) return 0;
  if (match[3] && /^(s|秒)$/i.test(match[3])) amount *= 1000;
  if (match[1] === '-') amount = -amount;
  return Math.round(amount);
}

function normalizedMarkerText(text) {
  return cleanTextFragment(decodeHtmlEntities(String(text ?? '').replace(/<[^>]*>/g, '')))
    .replace(PUNCT_STRIP_RE, '')
    .toLowerCase();
}

/** 纯音乐标记行：纯音乐 / 纯音乐，请欣赏 / Instrumental / Instrumental Music / 纯音乐版 ... */
function isInstrumentalMarker(text) {
  const s = normalizedMarkerText(text);
  if (!s) return false;
  if (/^(此歌曲为)?(没有填词的)?纯音乐(请欣赏|请您欣赏|欣赏)?(版)?$/.test(s)) return true;
  if (s.startsWith('纯音乐') && s.length <= 14) return true;
  if (/^(instrumental|inst)(music|track|version|song)?$/.test(s)) return true;
  return false;
}

/** 占位提示行：暂无歌词 / 歌词暂未收录 / No lyrics ...（不是纯音乐，但应当丢弃并继续回退）。 */
function isPlaceholderMarker(text) {
  const s = normalizedMarkerText(text);
  if (!s) return false;
  return /^(暂无歌词|暫無歌詞|歌词暂未收录|歌词暂缺|歌词暂未更新|暂无歌词请欣赏|暂时没有歌词|歌词加载失败|歌词获取失败|无歌词|没有歌词|nolyrics|lyricsnotavailable|lyricsunavailable|notlyrics|lyricsnotfound)$/.test(s);
}

/** 制作信息行（前缀匹配，如「作词 : 周杰伦」「Lyrics by：...」）。 */
function isCreditLike(text) {
  const t = cleanTextFragment(text);
  const index = t.search(/[:：]/);
  if (index <= 0 || index > 36) return false;
  const head = t.slice(0, index).trim().replace(/\s+/g, ' ');
  return CREDIT_HEAD_RE.test(head);
}

/**
 * 判断一组歌词行是否整体属于“标记类”（纯音乐 / 占位）。
 * 允许混入制作信息行（网易云纯音乐偶尔会带 credits）；全部是制作信息则不算。
 */
function isMarkerOnlySet(entries, markerFn) {
  const texts = (Array.isArray(entries) ? entries : [])
    .map((entry) => (typeof entry === 'string' ? entry : entry && entry.text))
    .map((t) => cleanTextFragment(t))
    .filter(Boolean);
  if (!texts.length) return false;
  let markers = 0;
  for (const text of texts) {
    if (markerFn(text)) markers += 1;
    else if (!isCreditLike(text)) return false;
  }
  return markers > 0;
}

/**
 * 把带时间戳的文本（翻译 / 罗马音 / 主歌词）解析成按时间稳定排序的条目。
 * 只保留带时间戳且有文字的行；空行、纯元数据行、无时间戳行忽略。
 */
function parseTimedEntries(text) {
  const entries = [];
  let order = 0;
  for (const rawLine of normalizeSourceText(text).split('\n')) {
    const line = rawLine.replace(/^\uFEFF+/, '');
    if (!line.trim()) continue;
    const timed = extractTimedLine(line);
    if (!timed || !timed.text) continue;
    for (const timeMs of timed.times) {
      entries.push({ timeMs, text: timed.text, order: order++ });
    }
  }
  entries.sort((a, b) => a.timeMs - b.timeMs || a.order - b.order);
  return entries;
}

/**
 * 在按时间排序的条目中找与 timeMs 最近、且差值 <= tolerance 的条目。
 * 差值相同取出现顺序更早的；没有命中返回 null。
 */
function findAlignedEntry(sortedEntries, timeMs, tolerance = ALIGN_TOLERANCE_MS) {
  const list = sortedEntries || [];
  if (!list.length) return null;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].timeMs < timeMs) lo = mid + 1;
    else hi = mid;
  }
  let best = null;
  let bestDiff = Infinity;
  const start = Math.max(0, lo - 3);
  const end = Math.min(list.length - 1, lo + 3);
  for (let i = start; i <= end; i += 1) {
    const entry = list[i];
    const diff = Math.abs(entry.timeMs - timeMs);
    if (diff > tolerance) continue;
    if (diff < bestDiff || (diff === bestDiff && best && entry.order < best.order)) {
      best = entry;
      bestDiff = diff;
    }
  }
  return best;
}

function alignAt(sortedEntries, timeMs) {
  const hit = findAlignedEntry(sortedEntries, timeMs, ALIGN_TOLERANCE_MS);
  return hit ? hit.text : '';
}

/** 已清洗的纯文本行 -> parsePlainLyrics 的返回结构。 */
function plainResultFromLines(textLines, meta) {
  const lines = (Array.isArray(textLines) ? textLines : [])
    .map((line) => cleanTextFragment(line))
    .filter(Boolean);
  if (lines.length) {
    if (isMarkerOnlySet(lines, isInstrumentalMarker)) {
      return { lines: [], synced: false, instrumental: true, meta };
    }
    if (isMarkerOnlySet(lines, isPlaceholderMarker)) {
      return { lines: [], synced: false, instrumental: false, meta };
    }
  }
  return {
    lines: lines.map((text) => ({ timeMs: 0, text, translation: '', romaji: '' })),
    synced: false,
    instrumental: false,
    meta,
  };
}

/**
 * 纯文本歌词（无时间轴）。支持 [ti:] 等元数据标签（会进入 meta）、HTML 实体、BOM/CRLF。
 * 返回的行 timeMs 固定为 0，translation/romaji 为空串；synced:false。
 */
function parsePlainLyrics(text) {
  const source = normalizeSourceText(text);
  const meta = createEmptyMeta();
  const textLines = [];
  for (const rawLine of source.split('\n')) {
    const line = rawLine.replace(/^\uFEFF+/, '').trim();
    if (!line) continue;
    const metaTag = parseMetaTag(decodeHtmlEntities(line));
    if (metaTag) {
      applyMetaTag(meta, metaTag);
      continue;
    }
    const cleaned = cleanTextFragment(stripEnhancedTags(decodeHtmlEntities(line)));
    if (cleaned) textLines.push(cleaned);
  }
  return plainResultFromLines(textLines, meta);
}

/**
 * LRC 解析主入口。
 * @param {string|Buffer} lrcText 主歌词文本
 * @param {{translationText?: string, romajiText?: string}} [options]
 */
function parseLrc(lrcText, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const source = normalizeSourceText(lrcText);
  const meta = createEmptyMeta();
  const timed = [];
  const untimed = [];
  let order = 0;

  for (const rawLine of source.split('\n')) {
    const line = rawLine.replace(/^\uFEFF+/, '');
    if (!line.trim()) continue;

    const timedLine = extractTimedLine(line);
    if (timedLine) {
      // 只有时间戳、没有文字的行：丢弃（间奏保持上一句）。
      if (!timedLine.text) continue;
      for (const timeMs of timedLine.times) {
        timed.push({ timeMs, text: timedLine.text, order: order++ });
      }
      continue;
    }

    const metaTag = parseMetaTag(decodeHtmlEntities(line));
    if (metaTag) {
      applyMetaTag(meta, metaTag);
      continue;
    }

    // 无时间戳的非元数据行：只作为“退回纯文本”的素材；有带时间轴歌词时忽略。
    const text = cleanTextFragment(stripEnhancedTags(decodeHtmlEntities(line)));
    if (text) untimed.push(text);
  }

  if (timed.length) {
    if (isMarkerOnlySet(timed, isInstrumentalMarker)) {
      return { lines: [], synced: true, instrumental: true, meta };
    }
    if (isMarkerOnlySet(timed, isPlaceholderMarker)) {
      return { lines: [], synced: false, instrumental: false, meta };
    }

    timed.sort((a, b) => a.timeMs - b.timeMs || a.order - b.order);

    const translationEntries = parseTimedEntries(opts.translationText ?? '');
    const romajiEntries = parseTimedEntries(opts.romajiText ?? '');

    const lines = timed.map((entry) => ({
      timeMs: entry.timeMs,
      text: entry.text,
      translation: alignAt(translationEntries, entry.timeMs),
      romaji: alignAt(romajiEntries, entry.timeMs),
    }));
    return { lines, synced: true, instrumental: false, meta };
  }

  // 没有任何带时间轴的行：退回纯文本解析，保留已解析出的元数据。
  const plain = plainResultFromLines(untimed, meta);
  return { lines: plain.lines, synced: false, instrumental: plain.instrumental, meta };
}

module.exports = {
  parseLrc,
  parsePlainLyrics,
  decodeHtmlEntities,
  stripEnhancedTags,
  isInstrumentalMarker,
  isPlaceholderMarker,
  isCreditLike,
  parseTimedEntries,
  parseMetaTag,
  parseOffsetValue,
  normalizeSourceText,
  ALIGN_TOLERANCE_MS,
  TIMESTAMP_PROBE_RE,
};

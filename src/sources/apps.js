'use strict';

/**
 * Player app mapping + window-title parsing for the SMTC source.
 *
 * The native bridge (native/SmtcBridge/AppMapper.cs, WindowScanner.cs) implements the
 * same rules so `SmtcBridge.exe --once` is readable on its own. Node re-applies them so
 * the mapping is covered by unit tests and mock fixtures behave like the real bridge.
 * Keep both sides in sync.
 */

const APP_RULES = Object.freeze([
  { keys: ['cloudmusic', 'netease', '网易云音乐', '网易云'], appId: 'cloudmusic.exe', appName: '网易云音乐', providerHint: 'netease' },
  { keys: ['qqmusic', 'qq音乐'], appId: 'qqmusic.exe', appName: 'QQ音乐', providerHint: 'qq' },
  { keys: ['kugou', '酷狗'], appId: 'kugou.exe', appName: '酷狗音乐', providerHint: 'kugou' },
  { keys: ['kwmusic', 'kuwo', '酷我'], appId: 'kwmusic.exe', appName: '酷我音乐', providerHint: 'kuwo' },
  { keys: ['spotify'], appId: 'spotify.exe', appName: 'Spotify', providerHint: 'spotify' },
  { keys: ['foobar'], appId: 'foobar2000.exe', appName: 'foobar2000', providerHint: null },
  { keys: ['musicbee'], appId: 'musicbee.exe', appName: 'MusicBee', providerHint: null },
  { keys: ['aimp'], appId: 'aimp.exe', appName: 'AIMP', providerHint: null },
  { keys: ['applemusic', 'apple music', 'appleinc.applemusic'], appId: 'applemusic.exe', appName: 'Apple Music', providerHint: null },
  { keys: ['lxmusic', 'lx music', '洛雪音乐', '洛雪'], appId: 'lxmusic.exe', appName: 'LX Music', providerHint: null },
]);

const MUSIC_APP_IDS = new Set(APP_RULES.map((r) => r.appId));

const WINDOW_SHELL_LABELS = new Set([
  '网易云音乐', '网易云', 'qq音乐', '酷狗音乐', '酷狗', '酷我音乐', '酷我',
  'spotify', 'spotify free', 'spotify premium', 'foobar2000', 'musicbee',
  'aimp', 'apple music', 'lx music', '洛雪音乐', '洛雪',
]);

// Trailing " - 网易云音乐" / " | Spotify" style suffixes.
const WINDOW_SUFFIX_RE = /\s*[-–—|·]\s*(?:网易云音乐|网易云|QQ音乐|酷狗音乐|酷狗|酷我音乐|酷我|Spotify(?: Free| Premium)?|foobar2000|MusicBee|AIMP|Apple Music|LX Music|洛雪音乐)\s*$/i;
const WINDOW_SPLIT_RE = /\s+[-–—－]\s+/;

/** Collapse control chars / whitespace and trim, capped to maxLength. */
function cleanText(value, maxLength = 300) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  let out = '';
  let pendingSpace = false;
  for (const raw of str) {
    const ch = /[\u0000-\u001f\u007f]/.test(raw) ? ' ' : raw;
    if (/\s/.test(ch)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out += ' ';
      pendingSpace = false;
    }
    out += ch;
    if (out.length >= maxLength) break;
  }
  return out.trim();
}

/**
 * Map a Windows SMTC SourceAppUserModelId (exe name, full path, AUMID) or a process name
 * to friendly app info. Unknown apps yield a friendly process/app name.
 * @param {string} raw
 * @returns {{appId:string, appName:string, providerHint:string|null, known:boolean}}
 */
function mapSourceApp(raw) {
  const input = raw === null || raw === undefined ? '' : String(raw).trim();
  const lower = input.toLowerCase();

  if (lower) {
    for (const rule of APP_RULES) {
      for (const key of rule.keys) {
        if (lower.includes(key)) {
          return { appId: rule.appId, appName: rule.appName, providerHint: rule.providerHint, known: true };
        }
      }
    }
  }

  let base = input;
  const slash = Math.max(base.lastIndexOf('\\'), base.lastIndexOf('/'));
  if (slash >= 0 && slash < base.length - 1) base = base.slice(slash + 1);

  if (base.includes('!')) {
    // AUMID: PackageFamilyName!AppId -> prefer the AppId part.
    const part = base.slice(base.lastIndexOf('!') + 1).trim();
    if (part) base = part;
  } else if (!/\.exe$/i.test(base) && base.includes('_')) {
    // Packaged id without "!": PFN_<publisherId> -> drop the publisher hash.
    const cut = base.indexOf('_');
    if (cut > 0) base = base.slice(0, cut);
  }

  const display = cleanText(base.replace(/\.exe$/i, ''), 80) || '未知应用';
  const appId = base.trim().toLowerCase() || 'unknown';
  return { appId, appName: display, providerHint: null, known: false };
}

/**
 * Resolve the app for a raw bridge session. Prefers the JS mapping (tested) but trusts
 * friendly bridge-provided values when the source id is empty/unhelpful.
 */
function resolveSessionApp(rawSession) {
  const raw = rawSession && typeof rawSession === 'object' ? rawSession : {};
  const source = cleanText(raw.sourceAppId || '', 1024);
  const mapped = mapSourceApp(source || raw.appId || '');
  if (mapped.known) return mapped;

  const bridgeId = cleanText(raw.appId || '', 120);
  const bridgeName = cleanText(raw.appName || '', 120);
  if (bridgeName && (!source || source === 'unknown-session')) {
    return {
      appId: (bridgeId || mapped.appId).toLowerCase(),
      appName: bridgeName,
      providerHint: null,
      known: false,
    };
  }
  return {
    appId: mapped.appId,
    appName: mapped.appName || bridgeName || '未知应用',
    providerHint: null,
    known: false,
  };
}

function isShellTitle(text, appName) {
  const lower = String(text || '').trim().toLowerCase();
  if (!lower) return true;
  if (WINDOW_SHELL_LABELS.has(lower)) return true;
  if (appName && lower === String(appName).trim().toLowerCase()) return true;
  return false;
}

/**
 * Parse a player window title into title/artist.
 * Real NetEase format: "白線を渡って - seatrus" (song - artist), optionally followed by
 * " - 网易云音乐". Steps: strip known app suffix(es) -> split on spaced dash ->
 * first segment = title, remaining joined = artist -> single segment = title only.
 * @returns {{windowTitle:string,title:string,artist:string,parsed:boolean,isShell:boolean}}
 */
function parseWindowTitle(rawTitle, appName = '') {
  const windowTitle = cleanText(rawTitle, 300);
  if (!windowTitle) return { windowTitle: '', title: '', artist: '', parsed: false, isShell: true };

  let cleaned = windowTitle;
  for (let i = 0; i < 3; i += 1) {
    const next = cleaned.replace(WINDOW_SUFFIX_RE, '').trim();
    if (!next || next === cleaned) break;
    cleaned = next;
  }

  if (isShellTitle(cleaned, appName)) {
    return { windowTitle, title: windowTitle, artist: '', parsed: false, isShell: true };
  }

  const parts = cleaned.split(WINDOW_SPLIT_RE).map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) {
    return { windowTitle, title: windowTitle, artist: '', parsed: false, isShell: false };
  }
  if (parts.length === 1) {
    return { windowTitle, title: cleanText(parts[0], 300) || windowTitle, artist: '', parsed: false, isShell: false };
  }

  const title = cleanText(parts[0], 300);
  const artist = cleanText(parts.slice(1).join(' - '), 300);
  if (!title) return { windowTitle, title: windowTitle, artist: '', parsed: false, isShell: false };
  return { windowTitle, title, artist, parsed: artist.length > 0, isShell: false };
}

function resolveWindowApp(rawWindow) {
  const raw = rawWindow && typeof rawWindow === 'object' ? rawWindow : {};
  const appIdRaw = raw.appId || raw.processName || raw.sourceAppId || '';
  const mapped = mapSourceApp(appIdRaw || raw.appName || '');
  if (mapped.known) return mapped;
  const bridgeName = cleanText(raw.appName || '', 80);
  return {
    appId: mapped.appId,
    appName: bridgeName || mapped.appName,
    providerHint: null,
    known: false,
  };
}

/**
 * Normalize raw window entries (from bridge `windows` or a mock fixture) into fallback
 * candidates. Mirrors the native scanner: keep known players only, drop app-shell
 * titles, prefer parsed windows per app, dedupe, sort parsed first and cap at 12.
 * @param {Array} rawWindows
 * @returns {Array<{appId,appName,providerHint,windowTitle,title,artist}>}
 */
function normalizeWindows(rawWindows) {
  const list = Array.isArray(rawWindows) ? rawWindows : [];
  const groups = new Map();

  for (const rawWindow of list) {
    if (!rawWindow || typeof rawWindow !== 'object') continue;
    const app = resolveWindowApp(rawWindow);
    if (!app.known || !MUSIC_APP_IDS.has(app.appId)) continue;

    let parsed;
    if (rawWindow.windowTitle !== undefined && rawWindow.windowTitle !== null) {
      parsed = parseWindowTitle(rawWindow.windowTitle, app.appName);
    } else {
      const title = cleanText(rawWindow.title, 300);
      const artist = cleanText(rawWindow.artist, 300);
      const windowTitle = title;
      parsed = {
        windowTitle,
        title: title || windowTitle,
        artist,
        parsed: Boolean(title && artist),
        isShell: isShellTitle(title, app.appName),
      };
    }
    if (parsed.isShell || !parsed.title) continue;

    if (!groups.has(app.appId)) groups.set(app.appId, { app, items: [] });
    groups.get(app.appId).items.push({ app, parsed });
  }

  const out = [];
  for (const { items } of groups.values()) {
    const parsedOnes = items.filter((x) => x.parsed.parsed);
    const chosen = parsedOnes.length ? parsedOnes : items;
    const seen = new Set();
    for (const { app, parsed } of chosen) {
      const key = `${app.appId}\u0001${parsed.title}\u0001${parsed.artist}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        appId: app.appId,
        appName: app.appName,
        providerHint: app.providerHint,
        windowTitle: parsed.windowTitle,
        title: parsed.title,
        artist: parsed.artist,
      });
    }
  }

  out.sort((a, b) => {
    const pa = a.artist ? 0 : 1;
    const pb = b.artist ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return a.appId.localeCompare(b.appId) || a.title.localeCompare(b.title) || a.windowTitle.localeCompare(b.windowTitle);
  });
  return out.slice(0, 12);
}

/**
 * Build the controller-facing `windowSessions` entries: window candidates augmented with
 * clock/status fields. Kept separate from `sessions` so SMTC always wins when present;
 * the controller maintains its own estimation clock for these.
 */
function buildWindowSessions(windows, updatedAt = Date.now()) {
  const list = Array.isArray(windows) ? windows : [];
  return list.map((w) => ({
    appId: w.appId,
    appName: w.appName,
    providerHint: w.providerHint ?? null,
    title: w.title,
    artist: w.artist,
    album: '',
    albumArt: null,
    windowTitle: w.windowTitle,
    fallbackCandidate: true,
    status: 'playing',
    positionMs: 0,
    durationMs: 0,
    sourceAppId: '',
    timelineValid: false,
    positionSource: 'window',
    updatedAt,
  }));
}

module.exports = {
  APP_RULES,
  MUSIC_APP_IDS,
  cleanText,
  mapSourceApp,
  resolveSessionApp,
  parseWindowTitle,
  normalizeWindows,
  buildWindowSessions,
};

/* LyricStage admin — store, API client, WebSocket bridge, shared state helpers */

export const store = {
  boot: null,
  state: null,
  ws: 'connecting', // connecting | open | closed
  wsAttempt: 0,
  bootError: null,
  clockOffset: 0,
};

/** One-shot navigation intents (e.g. "search this song" from stage → sources). */
export const navIntent = { sourcesQuery: null };

const bus = new EventTarget();
export function emit(type, detail) {
  bus.dispatchEvent(new CustomEvent(type, { detail }));
}
export function on(type, handler) {
  const listener = (event) => handler(event.detail);
  bus.addEventListener(type, listener);
  return () => bus.removeEventListener(type, listener);
}

export function navigate(hash) {
  if (!hash.startsWith('#')) hash = '#' + hash;
  if (location.hash === hash) {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else {
    location.hash = hash;
  }
}

export function serverNow() {
  return Date.now() + store.clockOffset;
}

export function activeSkinId() {
  return store.boot?.config?.activeSkin || store.skins?.find?.((s) => s.active)?.id || null;
}
export function activeSkin() {
  const id = activeSkinId();
  return store.boot?.skins?.find((s) => s.id === id) || null;
}
export function skins() {
  return store.boot?.skins || [];
}
export function sourceMode() {
  return store.state?.sourceMode || store.boot?.config?.sourceMode || 'auto';
}
export function currentTrack() {
  return store.state?.nowPlaying?.track || null;
}
export function hasTrack() {
  return Boolean(currentTrack());
}
export function currentLyrics() {
  return store.state?.lyrics || null;
}
export function currentLyricsOffset() {
  const l = currentLyrics();
  if (l && Number.isFinite(l.offsetMs)) return l.offsetMs;
  const c = store.boot?.config?.lyricOffsetMs;
  return Number.isFinite(c) ? c : 0;
}

export const MODE_META = {
  auto: {
    label: '自动捕获',
    en: 'Auto Capture',
    short: 'SMTC 自动捕获',
    description: '跟随网易云音乐、QQ 音乐等播放器的系统媒体会话，自动识别曲目并匹配歌词。',
    icon: 'radio',
  },
  stage: {
    label: '点歌台 · 演示',
    en: 'Stage Player',
    short: '点歌台 · 演示',
    description: '用内置演示曲目或搜索到的歌曲驱动舞台虚拟播放器，可暂停、拖动进度，不依赖真实播放器。',
    icon: 'stage',
  },
  external: {
    label: '外部推流',
    en: 'External Ingest',
    short: '外部推流',
    description: '通过 HTTP 接口把曲目与歌词推送到舞台，适合脚本、浏览器扩展与 Streamer.bot。',
    icon: 'bolt',
  },
};

export function modeMeta(mode) {
  return MODE_META[mode] || MODE_META.auto;
}

/* ---------- View model helpers ---------- */

export function normalizeSettings(settings) {
  const src = settings && typeof settings === 'object' ? settings : {};
  return {
    params: src.params && typeof src.params === 'object' ? { ...src.params } : {},
    customCss: typeof src.customCss === 'string' ? src.customCss : '',
  };
}

export function extrapolatePosition(np, now = serverNow()) {
  if (!np) return 0;
  const duration = Number.isFinite(np.durationMs) && np.durationMs > 0
    ? np.durationMs
    : (Number.isFinite(np.track?.durationMs) ? np.track.durationMs : 0);
  let pos = Number.isFinite(np.positionMs) ? np.positionMs : 0;
  if (np.status === 'playing' && Number.isFinite(np.updatedAt)) {
    pos += Math.max(0, now - np.updatedAt);
  }
  if (duration > 0) pos = Math.min(pos, duration);
  return Math.max(0, pos);
}

/** Index of the active lyric line for an effective position. Returns -1 before the first line. */
export function activeLineIndex(lines, effectiveMs) {
  if (!Array.isArray(lines) || !lines.length) return -1;
  let lo = 0;
  let hi = lines.length - 1;
  let result = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = Number(lines[mid]?.timeMs);
    if (Number.isFinite(t) && t <= effectiveMs) {
      result = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return result;
}

/* ---------- API client ---------- */

export class ApiError extends Error {
  constructor(message, status = 0, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

export async function api(path, options = {}) {
  const { method = 'GET', body, signal, raw = false, timeout = 20000 } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), timeout);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch (err) {
    clearTimeout(timer);
    if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      const reason = err?.message === 'timeout' || controller.signal.reason?.name === 'TimeoutError';
      if (signal?.aborted) throw err;
      throw new ApiError(reason ? '请求超时，服务暂时没有响应，请稍后重试。' : '请求已取消', 0);
    }
    throw new ApiError('无法连接 LyricStage 本地服务，请确认程序仍在运行。', 0);
  }
  clearTimeout(timer);
  if (raw) {
    if (!res.ok) {
      let data = null;
      try { data = await res.json(); } catch { /* ignore */ }
      throw new ApiError(data?.error || `请求失败（HTTP ${res.status}）`, res.status, data);
    }
    return res;
  }
  const contentType = res.headers.get('content-type') || '';
  let data = null;
  if (contentType.includes('application/json')) {
    data = await res.json().catch(() => null);
  } else {
    const text = await res.text().catch(() => '');
    data = text ? { raw: text } : null;
  }
  if (!res.ok) {
    const fallback = res.status === 409 ? '当前状态下无法完成该操作。' : `请求失败（HTTP ${res.status}）`;
    throw new ApiError(data?.error || data?.message || fallback, res.status, data);
  }
  return data;
}

export function errorMessage(err, fallback = '操作失败，请稍后重试。') {
  if (!err) return fallback;
  if (err instanceof ApiError) return err.message || fallback;
  if (err.name === 'AbortError') return '请求已取消';
  if (err.name === 'TimeoutError') return '请求超时，请稍后重试。';
  return err.message || fallback;
}

/* ---------- Bootstrap / state / skin ingestion ---------- */

export function applyBootstrap(boot, { silent = false } = {}) {
  if (!boot || typeof boot !== 'object') return;
  const prev = store.boot;
  store.boot = boot;
  if (boot.state && typeof boot.state === 'object') store.state = boot.state;
  store.bootError = null;
  if (!silent) emit('bootstrap', { boot, prev });
  else emit('bootstrap', { boot, prev, silent: true });
}

export function applyState(state, serverTime) {
  if (!state || typeof state !== 'object') return;
  if (Number.isFinite(serverTime)) store.clockOffset = serverTime - Date.now();
  store.state = state;
  if (store.boot?.config && state.sourceMode) {
    store.boot.config.sourceMode = state.sourceMode;
  }
  emit('state', { state });
}

export function applySkin(skinId, settings, serverTime) {
  if (Number.isFinite(serverTime)) store.clockOffset = serverTime - Date.now();
  const boot = store.boot;
  if (!boot || !skinId) return;
  const prevActive = boot.config?.activeSkin || null;
  const switched = prevActive !== skinId;
  const normalized = normalizeSettings(settings);
  const skin = (boot.skins || []).find((s) => s.id === skinId);
  if (skin) skin.settings = normalized;
  for (const s of boot.skins || []) {
    s.active = s.id === skinId;
    if (s.active && skin) s.settings = normalized;
  }
  if (boot.config) boot.config.activeSkin = skinId;
  emit('skin', { skinId, settings: normalized, switched, known: Boolean(skin) });
}

export async function refreshBootstrap({ silent = false } = {}) {
  const boot = await api('/api/bootstrap');
  applyBootstrap(boot, { silent });
  return boot;
}

export async function refreshState() {
  const data = await api('/api/state');
  if (data?.state) applyState(data.state);
  return data?.state || null;
}

/* ---------- WebSocket ---------- */

let socket = null;
let reconnectTimer = null;
let attempt = 0;
let everOpened = false;

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'hello') {
    if (Number.isFinite(msg.serverTime)) store.clockOffset = msg.serverTime - Date.now();
  } else if (msg.type === 'state') {
    applyState(msg.state, msg.serverTime);
  } else if (msg.type === 'skin') {
    applySkin(msg.skinId, msg.settings, msg.serverTime);
  }
}

function scheduleReconnect() {
  attempt += 1;
  store.wsAttempt = attempt;
  const base = Math.min(8000, 600 * 2 ** Math.min(attempt, 4));
  const delay = base + Math.floor(Math.random() * 280);
  emit('ws', { status: store.ws, attempt, retryIn: delay });
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(openSocket, delay);
}

function openSocket() {
  clearTimeout(reconnectTimer);
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  const prevStatus = store.ws;
  store.ws = everOpened ? 'closed' : 'connecting';
  if (prevStatus !== store.ws) emit('ws', { status: store.ws, attempt });
  let ws;
  try {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws?role=admin`);
  } catch {
    store.ws = 'closed';
    scheduleReconnect();
    return;
  }
  socket = ws;
  ws.addEventListener('open', () => {
    if (socket !== ws) return;
    const wasReconnect = everOpened;
    everOpened = true;
    attempt = 0;
    store.wsAttempt = 0;
    store.ws = 'open';
    emit('ws', { status: 'open', reconnected: wasReconnect });
    if (wasReconnect) {
      refreshBootstrap({ silent: true }).catch(() => {});
    }
  });
  ws.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    handleMessage(msg);
  });
  ws.addEventListener('close', () => {
    if (socket !== ws) return;
    socket = null;
    store.ws = 'closed';
    emit('ws', { status: 'closed', attempt });
    scheduleReconnect();
  });
  ws.addEventListener('error', () => {
    try { ws.close(); } catch { /* ignore */ }
  });
}

export function connectWS() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  if (!everOpened) attempt = 0;
  clearTimeout(reconnectTimer);
  if (socket) {
    const old = socket;
    socket = null;
    try { old.close(); } catch { /* ignore */ }
  }
  openSocket();
}

export function reconnectNow() {
  attempt = 0;
  connectWS();
}

/** True when the stored ws flag is not open and no socket is healthy. */
export function wsHealthy() {
  return store.ws === 'open' && socket && socket.readyState === WebSocket.OPEN;
}

/** 拖动等场景的临时预览：走 WS 让 OBS 叠加页实时跟随，不落盘。 */
export function sendPreviewParams(skinId, params) {
  if (skinId && params && socket && socket.readyState === WebSocket.OPEN) {
    try { socket.send(JSON.stringify({ type: 'preview-params', skinId, params })); } catch { /* ignore */ }
  }
}

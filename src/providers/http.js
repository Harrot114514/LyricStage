'use strict';

/**
 * 歌词来源共用的 HTTP / 错误工具。
 * 所有网络请求使用 Node 内置 fetch + AbortController（默认 8s 超时），不引入任何依赖。
 */

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// LRCLIB 要求可识别的 User-Agent，不要滥用公共接口。
const LRCLIB_UA = 'LyricStage/1.0 (local desktop lyric overlay; https://github.com/lyricstage)';

const ERROR_CODES = Object.freeze({
  LYRIC_NOT_FOUND: 'LYRIC_NOT_FOUND',
  PROVIDER_ERROR: 'PROVIDER_ERROR',
});

function createLyricsError(code, message, extra = {}) {
  const err = new Error(message);
  err.name = 'LyricsError';
  err.code = code;
  if (extra && typeof extra === 'object') {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) err[key] = value;
    }
  }
  return err;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function toPositiveInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

function cleanString(value, maxLength = 500) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

/** 把封面等图片地址统一成 https（协议相对地址补 https:，http:// 升级为 https://）。 */
function toHttpsUrl(value) {
  if (typeof value !== 'string') return '';
  let url = value.trim();
  if (!url) return '';
  if (url.startsWith('//')) url = `https:${url}`;
  else if (/^http:\/\//i.test(url)) url = `https://${url.slice(7)}`;
  return url;
}

function describeFetchError(err) {
  if (!err) return '未知错误';
  const cause = err.cause;
  const code = cause && (cause.code || cause.errno);
  const base = err.message || String(err);
  if (code && !base.includes(String(code))) return `${base}（${code}）`;
  return base;
}

function httpHint(status) {
  if (status === 403) return '（可能触发风控）';
  if (status === 429) return '（请求过于频繁，被限流）';
  if (status === 404) return '（接口或资源不存在）';
  if (status >= 500) return '（服务暂时不可用）';
  return '';
}

/**
 * GET 一个 JSON 接口，带超时、外部取消与中文错误信息。
 * @param {string} url
 * @param {{fetchImpl?: Function, headers?: Record<string,string>, timeoutMs?: number,
 *          signal?: AbortSignal, providerName?: string}} [options]
 * @returns {Promise<any>}
 */
async function requestJson(url, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    headers = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    providerName = '歌词来源',
  } = options || {};
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `${providerName}请求失败：当前环境不支持 fetch`);
  }
  const budget = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      controller.abort();
    } catch {}
  }, budget);
  const onExternalAbort = () => {
    externallyAborted = true;
    try {
      controller.abort();
    } catch {}
  };
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let response;
  let rawBody = '';
  try {
    response = await fetchFn(url, { method: 'GET', headers, signal: controller.signal, redirect: 'follow' });
    if (response && typeof response.text === 'function') {
      rawBody = await response.text();
    } else if (response && typeof response.json === 'function') {
      const parsedJson = await response.json();
      rawBody = JSON.stringify(parsedJson);
    } else if (typeof response === 'string') {
      rawBody = response;
    }
  } catch (err) {
    if (externallyAborted) {
      throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `${providerName}请求已取消`, { aborted: true });
    }
    if (timedOut) {
      throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `${providerName}请求超时（${budget}ms）`, { timeout: true, transient: true });
    }
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `${providerName}网络请求失败：${describeFetchError(err)}`, {
      cause: err,
      transient: true,
    });
  } finally {
    clearTimeout(timer);
    if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onExternalAbort);
  }

  const status = Number(response && response.status) || 0;
  const ok = response && typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
  const text = typeof rawBody === 'string' ? rawBody : '';

  if (!ok) {
    throw createLyricsError(
      ERROR_CODES.PROVIDER_ERROR,
      `${providerName}返回 HTTP ${status || '错误'}${httpHint(status)}`,
      { status, body: text.slice(0, 300), transient: true },
    );
  }
  if (!text.trim()) {
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `${providerName}返回了空响应`, { status, empty: true, transient: true });
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw createLyricsError(ERROR_CODES.PROVIDER_ERROR, `${providerName}返回内容无法解析（非 JSON）`, {
      status,
      body: text.slice(0, 300),
      cause: err,
      transient: true,
    });
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, Number(ms) || 0));
  });
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_UA,
  LRCLIB_UA,
  ERROR_CODES,
  createLyricsError,
  clampInt,
  toPositiveInt,
  cleanString,
  toHttpsUrl,
  requestJson,
  sleep,
};

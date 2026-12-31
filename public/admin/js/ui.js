/* LyricStage admin — DOM helpers, toasts, modal, clipboard, formatting */

/* ---------- DOM ---------- */

export function cx(...parts) {
  return parts.flat(Infinity).filter(Boolean).join(' ');
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value; // trusted static markup only
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'value') node.value = value;
    else if (key === 'checked' || key === 'disabled' || key === 'readOnly' || key === 'selected' || key === 'open' || key === 'hidden' || key === 'required') node[key] = Boolean(value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  append(node, children);
  return node;
}

export function append(node, children) {
  const list = Array.isArray(children) ? children.flat(Infinity) : [children];
  for (const child of list) {
    if (child == null || child === false || child === true) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export function icon(name, className = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cx('icon', className));
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

/** Editorial section label: `01 / NOW PLAYING / 正在播放`. */
export function slabel(idx, en, cn) {
  return el('span', { class: 'slabel' },
    idx != null ? el('span', { class: 'slabel__idx' }, idx) : null,
    el('span', { class: 'slabel__en' }, en),
    cn ? el('span', { class: 'slabel__cn' }, cn) : null,
  );
}

export function $one(selector, root = document) {
  return root.querySelector(selector);
}
export function $all(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

/* ---------- Formatting ---------- */

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function fmtTime(ms) {
  let total = Math.floor((Number.isFinite(ms) ? Math.max(0, ms) : 0) / 1000);
  const h = Math.floor(total / 3600);
  total -= h * 3600;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}

export function fmtMsSigned(ms) {
  const n = Math.round(Number.isFinite(ms) ? ms : 0);
  if (n === 0) return '0 ms';
  return `${n > 0 ? '+' : '-'}${Math.abs(n)} ms`;
}

export function fmtClock(ts = Date.now()) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function fmtDateTime(ts) {
  if (!Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function fmtRelative(ts, now = Date.now()) {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  const diff = Math.max(0, now - ts);
  if (diff < 5000) return '刚刚';
  if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return fmtDateTime(ts);
}

export function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function fmtUptime(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const total = Math.floor(ms / 1000);
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分 ${total % 60} 秒`;
}

/* ---------- Buttons ---------- */

/**
 * btn({ label, icon, variant, size, onClick, title, ariaLabel, type, className, id, disabled })
 */
export function btn({ label, icon: iconName, variant = 'outline', size = '', onClick, title, ariaLabel, type = 'button', className = '', id, disabled = false } = {}) {
  const classes = cx(
    'btn',
    variant && `btn--${variant}`,
    size && `btn--${size}`,
    !label && 'btn--icon-only',
    className,
  );
  const node = el('button', {
    class: classes,
    type,
    id,
    title,
    'aria-label': ariaLabel || (label ? undefined : title),
    disabled,
    onclick: onClick,
  }, iconName ? icon(iconName) : null, label ? el('span', { class: 'btn__label' }, label) : null);
  return node;
}

export async function withBusy(button, task, { keepDisabled = false } = {}) {
  if (!button || button.classList.contains('is-loading')) return undefined;
  const wasDisabled = button.disabled;
  button.classList.add('is-loading');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    return await task();
  } finally {
    if (button.isConnected) {
      button.classList.remove('is-loading');
      button.removeAttribute('aria-busy');
      button.disabled = keepDisabled ? true : (button.dataset.lockDisabled === 'true' ? true : wasDisabled);
    }
  }
}

/* ---------- Clipboard ---------- */

function fallbackCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  document.body.append(area);
  area.select();
  area.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  area.remove();
  if (!ok) throw new Error('copy failed');
}

export async function copyText(text, { successMessage = '已复制到剪贴板', silent = false } = {}) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      fallbackCopy(text);
    }
    if (!silent) toast(successMessage, 'success', { duration: 2600 });
    return true;
  } catch {
    if (!silent) toast('复制失败，请手动选中文本后复制。', 'error');
    return false;
  }
}

export function flashCopied(button) {
  if (!button) return;
  button.classList.add('is-copied');
  window.setTimeout(() => button.classList.remove('is-copied'), 1500);
}

export function copyButton(getText, {
  label = '复制',
  title,
  ariaLabel,
  className = 'btn btn--sm btn--ghost copy-btn',
  iconName = 'copy',
  successMessage = '已复制到剪贴板',
  flash = true,
} = {}) {
  const button = el('button', {
    class: className,
    type: 'button',
    title: title || ariaLabel || label,
    'aria-label': ariaLabel || label,
  }, icon(iconName), label ? el('span', { class: 'btn__label' }, label) : null);
  button.addEventListener('click', async () => {
    const value = typeof getText === 'function' ? getText() : getText;
    if (!value) { toast('暂无可复制的内容', 'info'); return; }
    const ok = await copyText(String(value), { successMessage, silent: true });
    if (ok) {
      if (flash) flashCopied(button);
      const labelEl = button.querySelector('.btn__label');
      if (labelEl && !button.dataset.copying) {
        button.dataset.copying = '1';
        const original = labelEl.textContent;
        labelEl.textContent = '已复制';
        window.setTimeout(() => {
          delete button.dataset.copying;
          if (labelEl.isConnected) labelEl.textContent = original;
        }, 1400);
      }
      toast(successMessage, 'success', { duration: 2600 });
    } else {
      toast('复制失败，请手动选中文本后复制。', 'error');
    }
  });
  return button;
}

/* ---------- Toasts ---------- */

const TOAST_TITLES = { success: '完成', error: '操作未完成', info: '提示' };
const TOAST_ICONS = { success: 'check', error: 'alert', info: 'info' };
const TOAST_MAX = 4;

export function toast(message, type = 'info', { title, duration, action } = {}) {
  const host = document.getElementById('toasts');
  if (!host) return null;
  const kind = ['success', 'error', 'info'].includes(type) ? type : 'info';
  const ttl = Number.isFinite(duration) ? duration : (kind === 'error' ? 6200 : 3800);

  const node = el('div', { class: `toast toast--${kind}`, role: kind === 'error' ? 'alert' : 'status' });
  node.style.setProperty('--ttl', `${ttl}ms`);
  let timer = null;
  let remaining = ttl;
  let startedAt = 0;
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    node.classList.add('is-leaving');
    window.setTimeout(() => node.remove(), 240);
  };
  const start = () => {
    startedAt = Date.now();
    clearTimeout(timer);
    timer = window.setTimeout(close, remaining);
  };
  const pause = () => {
    clearTimeout(timer);
    remaining = Math.max(600, remaining - (Date.now() - startedAt));
  };

  node.append(
    icon(TOAST_ICONS[kind], 'toast__icon'),
    el('div', { class: 'toast__body' },
      el('div', { class: 'toast__title' }, title || TOAST_TITLES[kind]),
      el('div', { class: 'toast__msg' }, message == null ? '' : String(message)),
      action ? el('button', {
        class: 'toast__action',
        type: 'button',
        onclick: () => { close(); action.onClick?.(); },
      }, action.label || '查看') : null,
    ),
    el('button', { class: 'toast__close', type: 'button', 'aria-label': '关闭提示', onclick: close }, icon('x')),
    el('span', { class: 'toast__bar', 'aria-hidden': 'true' }),
  );
  node.addEventListener('mouseenter', pause);
  node.addEventListener('mouseleave', () => { if (!closed) start(); });

  host.append(node);
  const items = Array.from(host.querySelectorAll('.toast'));
  while (items.length > TOAST_MAX) items.shift()?.remove();
  start();
  return { close };
}

/* ---------- Confirm modal ---------- */

export function confirmDialog({
  title = '确认操作',
  message = '',
  detail = '',
  eyebrow = 'CONFIRM',
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  iconName,
} = {}) {
  const dialog = document.getElementById('modal');
  if (!dialog) return Promise.resolve(false);
  if (dialog.open) {
    try { dialog.close(); } catch { /* ignore */ }
  }
  clear(dialog);
  dialog.className = cx('modal', danger && 'modal--danger');

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('click', onBackdrop);
      try { dialog.close(); } catch { /* ignore */ }
      resolve(value);
    };
    const onCancel = (event) => { event.preventDefault(); finish(false); };
    const onBackdrop = (event) => { if (event.target === dialog) finish(false); };

    const cancelBtn = el('button', { class: 'btn btn--ghost', type: 'button', onclick: () => finish(false) }, cancelLabel);
    const okBtn = el('button', {
      class: cx('btn', danger ? 'btn--solid-danger' : 'btn--primary'),
      type: 'button',
      onclick: () => finish(true),
    }, iconName ? icon(iconName) : null, el('span', { class: 'btn__label' }, confirmLabel));

    dialog.append(el('div', { class: 'modal__card' },
      el('div', { class: 'modal__icon' }, icon(iconName || (danger ? 'alert' : 'info'))),
      el('div', { class: 'modal__eyebrow' }, eyebrow),
      el('h2', { class: 'modal__title', id: 'modal-title', tabindex: '-1' }, title),
      el('div', { class: 'modal__msg' }, message, detail ? el('div', { class: 'mt-8' }, detail) : null),
      el('div', { class: 'modal__actions' }, cancelBtn, okBtn),
    ));
    dialog.addEventListener('cancel', onCancel);
    dialog.addEventListener('click', onBackdrop);
    try {
      dialog.showModal();
    } catch {
      finish(false);
      return;
    }
    cancelBtn.focus();
  });
}

/* ---------- Cover with designed fallback ---------- */

export function coverEl({ url, alt = '', size = 48, radius = 10, className = '', iconName = 'music' } = {}) {
  const wrap = el('div', {
    class: cx('cover', className),
    style: { width: `${size}px`, height: `${size}px`, borderRadius: `${radius}px` },
  });
  const fallback = el('div', { class: 'cover__fallback', 'aria-hidden': 'true' }, icon(iconName));
  // No lazy loading here: the image starts inside a display:none fallback state,
  // and lazy images in display:none containers never fire `load` in Chromium.
  const img = el('img', { alt, draggable: 'false' });
  if (url) {
    wrap.classList.add('is-fallback'); // until loaded, show the designed placeholder
    img.addEventListener('load', () => {
      if (img.naturalWidth > 0) wrap.classList.remove('is-fallback');
    });
    img.addEventListener('error', () => wrap.classList.add('is-fallback'));
    img.src = url;
  } else {
    wrap.classList.add('is-fallback');
  }
  wrap.append(fallback, img);
  return wrap;
}

/**
 * Edge/Chromium paints an opaque white canvas for embedded transparent documents
 * that don't declare a dark color-scheme. The overlay page should declare it itself;
 * this same-origin hardening is a belt-and-braces fallback for the admin preview.
 */
export function hardenIframe(iframe) {
  const apply = () => {
    try {
      const doc = iframe.contentDocument;
      if (doc?.documentElement) doc.documentElement.style.colorScheme = 'dark';
    } catch { /* cross-origin — ignore */ }
  };
  iframe.addEventListener('load', apply);
  return iframe;
}

/* ---------- File reading (UTF-8 with GB18030 fallback) ---------- */

export function readFileText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('文件读取失败，请重试。'));
    reader.onload = () => {
      try {
        const buffer = reader.result;
        let text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
        const bad = (text.match(/\uFFFD/g) || []).length;
        if (bad > Math.max(2, text.length * 0.01)) {
          try {
            const gb = new TextDecoder('gb18030', { fatal: false }).decode(buffer);
            if (gb && (gb.match(/\uFFFD/g) || []).length < bad) text = gb;
          } catch { /* keep utf-8 */ }
        }
        resolve(text.replace(/^\uFEFF/, ''));
      } catch (err) {
        reject(new Error('无法解析文件内容。'));
      }
    };
    reader.readAsArrayBuffer(file);
  });
}

export function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('文件读取失败，请重试。'));
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

/* ---------- Range fill helper ---------- */

export function paintRange(input) {
  if (!input) return;
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 100;
  const value = Number(input.value);
  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct))}%`);
}

/* ---------- Tiny DOM sync helpers ---------- */

export function setText(node, text) {
  if (!node) return;
  const value = text == null ? '' : String(text);
  if (node.textContent !== value) node.textContent = value;
}

export function setClass(node, name, active) {
  if (!node) return;
  node.classList.toggle(name, Boolean(active));
}

export function setHidden(node, hidden) {
  if (!node) return;
  node.hidden = Boolean(hidden);
}

export function rerenderSlot(slot, ...children) {
  if (!slot) return;
  clear(slot);
  append(slot, children);
}

/* LyricStage Admin — shell, hash router, boot, live connection UI */

import {
  store, on, api, errorMessage, applyBootstrap, connectWS, reconnectNow, refreshState,
} from './js/core.js';
import { el, icon, btn, toast, fmtClock, setText } from './js/ui.js';

const ROUTES = {
  stage: { label: '舞台', tag: 'Live Director', load: () => import('./js/pages/stage.js').then((m) => m.createStageView()) },
  appearance: { label: '外观', tag: 'Look & Feel', load: () => import('./js/pages/appearance.js').then((m) => m.createAppearanceView()) },
  skins: { label: '皮肤', tag: 'The Wardrobe', load: () => import('./js/pages/skins.js').then((m) => m.createSkinsView()) },
  sources: { label: '音源', tag: 'Signal Input', load: () => import('./js/pages/sources.js').then((m) => m.createSourcesView()) },
  obs: { label: 'OBS 联动', tag: 'Broadcast Link', load: () => import('./js/pages/obs.js').then((m) => m.createObsView()) },
  dev: { label: '开发者', tag: 'Under The Hood', load: () => import('./js/pages/dev.js').then((m) => m.createDevView()) },
};
const DEFAULT_ROUTE = 'stage';

const dom = {
  boot: document.getElementById('boot'),
  bootInner: document.getElementById('boot-inner'),
  views: document.getElementById('views'),
  sidebar: document.getElementById('sidebar'),
  navScrim: document.getElementById('nav-scrim'),
  menuBtn: document.getElementById('menu-btn'),
  crumb: document.getElementById('crumb-current'),
  topTag: document.getElementById('topbar-tag'),
  topClock: document.getElementById('top-clock'),
  wsPill: document.getElementById('ws-pill'),
  wsPillText: document.getElementById('ws-pill-text'),
  sideVersion: document.getElementById('side-version'),
  sidePort: document.getElementById('side-port'),
  sidePlatform: document.getElementById('side-platform'),
  sideServiceDot: document.getElementById('side-service-dot'),
  sideServiceText: document.getElementById('side-service-text'),
  sideWsText: document.getElementById('side-ws-text'),
  connBanner: document.getElementById('conn-banner'),
  connText: document.getElementById('conn-banner-text'),
  connRetry: document.getElementById('conn-retry'),
  openOverlay: document.getElementById('btn-open-overlay'),
};

const views = new Map();
let currentRoute = null;
let routeToken = 0;
let booted = false;
let bootRetryTimer = null;
let bootAttempts = 0;
let bootTemplate = dom.bootInner ? dom.bootInner.cloneNode(true) : null;
let wsEverOpen = false;
let clockTimer = null;

/* ------------------------------------------------------------------ boot UI */

function setBootTemplate() {
  if (!dom.bootInner || !bootTemplate) return;
  dom.bootInner.replaceChildren(...Array.from(bootTemplate.childNodes).map((n) => n.cloneNode(true)));
  dom.bootInner.className = 'boot__inner';
  dom.bootInner.id = 'boot-inner';
}

function showBootLoading(message) {
  setBootTemplate();
  const msg = dom.bootInner.querySelector('#boot-msg');
  if (msg) msg.textContent = message || '正在点亮舞台…';
}

function showBootError(err) {
  if (!dom.bootInner) return;
  const mark = bootTemplate?.querySelector('.boot__mark')?.cloneNode(true);
  const retryBtn = btn({
    label: '重新连接',
    icon: 'refresh',
    variant: 'primary',
    onClick: () => attemptBoot(true),
  });
  dom.bootInner.className = 'boot__inner';
  dom.bootInner.replaceChildren(
    el('div', { class: 'boot__error' },
      mark || el('div', { class: 'boot__mark' }),
      el('div', { class: 'boot__error-title' }, '本地服务还没有回应'),
      el('div', { class: 'boot__error-text' }, '控制台由 LyricStage 本地服务提供。请确认程序已经启动，然后重新连接。'),
      el('div', { class: 'boot__cmd' }, 'npm start'),
      el('div', { class: 'boot__actions' }, retryBtn),
      el('div', { class: 'boot__hint' }, `${errorMessage(err, '无法连接本地服务')} · 每 4 秒自动重试（第 ${bootAttempts} 次）`),
    ),
  );
}

function hideBoot() {
  dom.boot.classList.add('is-done');
  window.setTimeout(() => { dom.boot.hidden = true; }, 620);
}

/* --------------------------------------------------------------- shell paint */

function platformLabel(platform) {
  const map = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
  return map[platform] || platform || '—';
}

function updateSidebarStatic() {
  const app = store.boot?.app || {};
  setText(dom.sideVersion, app.version || '—');
  setText(dom.sidePort, app.port ? String(app.port) : '—');
  setText(dom.sidePlatform, platformLabel(app.platform));
  if (dom.openOverlay) {
    dom.openOverlay.href = app.overlayPath || '/overlay';
    dom.openOverlay.title = `打开叠加页 · ${app.overlayUrl || '/overlay'}`;
  }
}

function paintClock() {
  setText(dom.topClock, fmtClock(Date.now()));
}

function paintConnection() {
  const ws = store.ws;
  const offline = ws === 'closed';
  const online = ws === 'open';
  if (dom.wsPill) {
    dom.wsPill.classList.toggle('is-offline', offline);
    dom.wsPill.classList.toggle('is-connecting', !online && !offline);
  }
  setText(dom.wsPillText, online ? '实时同步' : (offline ? '重连中' : '连接中'));
  if (dom.sideWsText) {
    setText(dom.sideWsText, online ? '已连接' : (offline ? '重连中…' : '连接中'));
    dom.sideWsText.classList.toggle('is-online', online);
    dom.sideWsText.classList.toggle('is-offline', offline);
  }
  if (dom.sideServiceDot) {
    dom.sideServiceDot.className = `dot${offline ? ' dot--amber' : ''}`;
    dom.sideServiceDot.style.animation = offline ? 'blink 1s infinite' : '';
  }
  setText(dom.sideServiceText, '服务在线');
  const bannerVisible = booted && offline;
  if (dom.connBanner) dom.connBanner.hidden = !bannerVisible;
  if (bannerVisible && dom.connText) {
    const attempt = store.wsAttempt;
    dom.connText.textContent = attempt > 0
      ? `实时连接已断开，正在重连…（第 ${attempt} 次尝试）`
      : '实时连接已断开，正在重连…';
  }
}

/* ------------------------------------------------------------------- routing */

function parseHash() {
  const raw = (location.hash || '').replace(/^#\/?/, '').split('?')[0].trim();
  return ROUTES[raw] ? raw : DEFAULT_ROUTE;
}

function paintNav(id) {
  document.querySelectorAll('.nav-item').forEach((item) => {
    const isActive = item.dataset.route === id;
    if (isActive) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
  const route = ROUTES[id];
  setText(dom.crumb, route.label);
  setText(dom.topTag, route.tag);
  document.title = `${route.label} · LyricStage 控制台`;
}

function closeDrawer() {
  dom.sidebar?.classList.remove('is-open');
  if (dom.navScrim) dom.navScrim.hidden = true;
  dom.menuBtn?.setAttribute('aria-expanded', 'false');
  document.body.style.overflow = '';
}

function openDrawer() {
  dom.sidebar?.classList.add('is-open');
  if (dom.navScrim) dom.navScrim.hidden = false;
  dom.menuBtn?.setAttribute('aria-expanded', 'true');
  document.body.style.overflow = 'hidden';
}

function viewErrorPanel(message) {
  return el('section', { class: 'view' },
    el('div', { class: 'panel', style: { padding: '36px', textAlign: 'center' } },
      el('div', { class: 'empty__icon', style: { margin: '0 auto 12px' } }, icon('alert')),
      el('div', { class: 'empty__title' }, '这个页面没能加载出来'),
      el('div', { class: 'empty__text', style: { margin: '6px auto 0' } }, message || '请刷新页面后重试。'),
      el('div', { class: 'empty__actions' },
        btn({ label: '刷新页面', icon: 'refresh', variant: 'primary', onClick: () => location.reload() }),
      ),
    ),
  );
}

async function showRoute(id, { initial = false } = {}) {
  const token = ++routeToken;
  const route = ROUTES[id];
  if (!route) id = DEFAULT_ROUTE;
  if (currentRoute && currentRoute !== id) {
    views.get(currentRoute)?.deactivate?.();
  }
  const same = currentRoute === id;
  currentRoute = id;
  paintNav(id);
  closeDrawer();

  let view = views.get(id);
  if (!view) {
    const loading = el('div', { class: 'route-loading', 'aria-hidden': 'true' },
      el('div', { class: 'skeleton skeleton--title', style: { width: '220px', height: '34px', marginBottom: '14px' } }),
      el('div', { class: 'skeleton', style: { width: '100%', height: '320px', borderRadius: '16px' } }),
    );
    dom.views.append(loading);
    try {
      view = await route.load();
    } catch (err) {
      if (token !== routeToken) { loading.remove(); return; }
      loading.remove();
      const errView = viewErrorPanel(errorMessage(err, '页面模块加载失败'));
      dom.views.append(errView);
      views.set(id, errView);
      return;
    }
    if (token !== routeToken) {
      loading.remove();
      return;
    }
    loading.remove();
    view.root.hidden = true;
    dom.views.append(view.root);
    views.set(id, view);
  }

  for (const [key, v] of views) {
    if (key === id) continue;
    if (v.root) v.root.hidden = true;
    v.deactivate?.();
  }
  view.root.hidden = false;
  const activeView = views.get(id);
  activeView.activate?.();

  if (!initial && !same) window.scrollTo({ top: 0, behavior: 'auto' });
}

/* ------------------------------------------------------------- connection UI */

function setupConnection() {
  connectWS();

  on('ws', ({ status, attempt, reconnected }) => {
    paintConnection();
    if (status === 'open') {
      if (wsEverOpen) {
        toast(reconnected ? '实时连接已恢复，状态已同步。' : '实时连接已恢复。', 'success', { duration: 2600 });
      }
      wsEverOpen = true;
    }
  });

  dom.connRetry?.addEventListener('click', () => {
    if (dom.connText) dom.connText.textContent = '正在重新连接…';
    reconnectNow();
  });

  // Fallback polling: keep data reasonably fresh even if the WS channel is blocked.
  window.setInterval(() => {
    if (!booted || store.ws === 'open' || document.visibilityState !== 'visible') return;
    refreshState().catch(() => {});
  }, 3200);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && booted && store.ws !== 'open') {
      displayClockNow();
      refreshState().catch(() => {});
    }
  });
}

function displayClockNow() {
  paintClock();
}

/* ------------------------------------------------------------------ boot flow */

async function attemptBoot(manual = false) {
  clearTimeout(bootRetryTimer);
  bootAttempts += 1;
  if (manual) showBootLoading('正在重新连接本地服务…');
  try {
    const data = await api('/api/bootstrap', { timeout: 9000 });
    if (!data || typeof data !== 'object' || !data.app) {
      throw new Error('启动数据格式不正确');
    }
    applyBootstrap(data);
    booted = true;
    bootAttempts = 0;
    updateSidebarStatic();
    paintConnection();
    hideBoot();
    setupConnection();
    paintClock();
    if (!clockTimer) clockTimer = window.setInterval(paintClock, 1000);

    const initialId = parseHash();
    const raw = (location.hash || '').replace(/^#\/?/, '').split('?')[0].trim();
    if (!raw || !ROUTES[raw]) {
      history.replaceState(null, '', `#/${initialId}`);
    }
    window.addEventListener('hashchange', () => {
      const id = parseHash();
      const rawHash = (location.hash || '').replace(/^#\/?/, '').split('?')[0].trim();
      if (!ROUTES[rawHash]) history.replaceState(null, '', `#/${id}`);
      showRoute(id);
    });
    await showRoute(initialId, { initial: true });
  } catch (err) {
    bootAttempts = Math.max(bootAttempts, 1);
    if (document.getElementById('boot')?.hidden) dom.boot.hidden = false;
    showBootError(err);
    bootRetryTimer = window.setTimeout(() => { attemptBoot(false); }, 4000);
  }
}

/* ------------------------------------------------------------------- shell UI */

function initShell() {
  dom.menuBtn?.addEventListener('click', () => {
    if (dom.sidebar?.classList.contains('is-open')) closeDrawer(); else openDrawer();
  });
  dom.navScrim?.addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && dom.sidebar?.classList.contains('is-open')) closeDrawer();
  });
  window.addEventListener('resize', () => {
    if (window.innerWidth > 1100) closeDrawer();
  });
  paintClock();
}

initShell();
attemptBoot(false);

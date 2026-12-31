/* 06 · Developer — API cheat sheet, plugins, runtime logs, security notes */

import {
  store, on, api, errorMessage, activeSkinId, refreshBootstrap, applyState, refreshState,
} from '../core.js';
import {
  el, icon, cx, btn, toast, withBusy, copyButton, copyText, fmtClock, fmtDateTime, fmtRelative, fmtUptime,
  slabel, clear, append, setText,
} from '../ui.js';

const API_TABS = [
  {
    id: 'state',
    label: 'GET /api/state',
    title: '读取运行状态',
    desc: '一次拿到播放源、当前曲目、歌词与各来源状态。控制台与叠加页通过 WebSocket 实时接收同样的 state；调试或脚本轮询时用这个接口。',
    request: (base) => `curl "${base}/api/state"`,
    response: `{
  "ok": true,
  "state": {
    "revision": 42,
    "sourceMode": "stage",
    "nowPlaying": { "status": "playing", "positionMs": 30500,
                    "durationMs": 90000, "track": { "title": "星河入梦" } },
    "lyrics": { "status": "ready", "provider": "netease", "offsetMs": 0 },
    "sources": { "stage": { "playing": true }, "smtc": { "available": false } }
  }
}`,
  },
  {
    id: 'ingest',
    label: 'POST /api/ingest',
    title: '外部推流曲目与歌词',
    desc: '把任意脚本、浏览器扩展或 Streamer.bot 的曲目推给舞台。title 必填；可带 LRC 或 lines 跳过网络匹配；每条推流都会切到 external 模式并广播给叠加页。',
    request: (base) => `curl -X POST "${base}/api/ingest" \\\n  -H "Content-Type: application/json" \\\n  -d '{"title":"晴天","artist":"周杰伦","durationMs":269000,"positionMs":0,"status":"playing","activate":true}'`,
    response: `{
  "ok": true,
  "state": {
    "sourceMode": "external",
    "nowPlaying": {
      "status": "playing",
      "track": { "title": "晴天", "artist": "周杰伦" }
    },
    "sources": {
      "external": { "active": true, "title": "晴天" }
    }
  }
}`,
  },
  {
    id: 'ws',
    label: 'WS /ws',
    title: '订阅实时事件流',
    desc: '连接 /ws?role=external（overlay / admin 为内部角色）。连接后立即收到 hello 与一条全量 state；之后状态变化推送 state，换肤或调参推送 skin。客户端无需发送消息。',
    request: () => `const ws = new WebSocket("ws://127.0.0.1:4318/ws?role=external");

ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.type === "state") update(msg.state);
  if (msg.type === "skin") applySkin(msg.skinId, msg.settings);
};`,
    response: `{ "type": "hello", "role": "external", "version": "1.0.0", "serverTime": 1767000000000 }
{ "type": "state", "state": { "revision": 42, "sourceMode": "stage" }, "serverTime": 1767000000123 }
{ "type": "skin", "skinId": "aurora", "settings": { "params": {}, "customCss": "" }, "serverTime": 1767000000456 }`,
  },
];

const MORE_ENDPOINTS = [
  ['POST', '/api/source/mode', '切换 auto / stage / external'],
  ['POST', '/api/stage/play', '点歌台播放：{demo} 或 {provider, id}'],
  ['GET', '/api/lyrics/search', '按歌名 / 歌手搜索歌词候选'],
  ['POST', '/api/lyrics/select', '把选定歌词锁定到当前曲目'],
  ['PATCH', '/api/skin/params', '实时更新皮肤参数与自定义 CSS'],
  ['POST', '/api/obs/add-source', '在 OBS 场景中一键添加浏览器源'],
];

function endpointBase() {
  const overlay = store.boot?.app?.overlayUrl || `${location.origin}/overlay`;
  return overlay.replace(/\/overlay\/?$/, '');
}

export function createDevView() {
  const root = el('section', { class: 'view view--dev', 'aria-label': '开发者' });

  let apiTab = 'state';
  let docsLinks = [];
  let pluginLinks = [];
  let plugins = [];
  let pluginsSig = '';
  let pluginsBusy = false;

  // logs
  let logs = [];
  let logsLoaded = false;
  let logsLoading = false;
  let logsError = '';
  let logLevel = 'all';
  let autoRefresh = true;
  let logTimer = null;
  let logFilterRefs = new Map();
  let active = false;

  /* ------------------------------------------------------------------ head */

  const docsSkinLink = el('a', { class: 'btn btn--ghost', href: '/docs/SKIN_FORMAT.md', target: '_blank', rel: 'noopener' }, icon('file'), el('span', { class: 'btn__label' }, 'SKIN_FORMAT'));
  const docsPluginLink = el('a', { class: 'btn btn--ghost', href: '/docs/PLUGIN_API.md', target: '_blank', rel: 'noopener' }, icon('file'), el('span', { class: 'btn__label' }, 'PLUGIN_API'));
  docsLinks = [docsSkinLink, docsPluginLink];

  const head = el('header', { class: 'page-head' },
    el('div', { class: 'page-head__main' },
      el('div', { class: 'eyebrow' }, 'Developer 06', el('span', { class: 'sep' }, '/'), el('span', { class: 'eyebrow__dim' }, 'Under The Hood')),
      el('h1', { class: 'page-title' },
        el('span', { class: 'page-title__cn' }, '开发者'),
        el('span', { class: 'page-title__en' }, 'Dev'),
      ),
      el('p', { class: 'page-lead' }, '把舞台接进你的工作流。用 HTTP 与 WebSocket 驱动歌词，用插件扩展能力，或直接在日志里看清每一次匹配与推送。'),
    ),
    el('div', { class: 'page-head__actions' }, docsSkinLink, docsPluginLink),
  );

  /* ------------------------------------------------------------- API sheet */

  const apiTabs = el('div', { class: 'tabs api-tabs', role: 'tablist', 'aria-label': 'API 示例' });
  const apiTabButtons = new Map();
  const apiDesc = el('p', { class: 'api-desc' });
  const apiRequest = el('pre', {}, el('code', {}));
  const apiResponse = el('pre', {}, el('code', {}));
  const apiRequestTitle = el('span', { class: 'codeblock__title' });
  const apiResponseTitle = el('span', { class: 'codeblock__title' });
  const apiCopyRequest = copyButton(() => apiRequest.firstElementChild.textContent, {
    label: '复制', className: 'btn btn--sm btn--ghost copy-btn', successMessage: '已复制请求示例',
  });
  const apiCopyResponse = copyButton(() => apiResponse.firstElementChild.textContent, {
    label: '复制', className: 'btn btn--sm btn--ghost copy-btn', successMessage: '已复制响应示例',
  });

  const apiBlocks = el('div', { class: 'api-blocks' },
    el('div', { class: 'codeblock api-block' },
      el('div', { class: 'codeblock__bar' }, apiRequestTitle, apiCopyRequest),
      apiRequest,
    ),
    el('div', { class: 'codeblock api-block' },
      el('div', { class: 'codeblock__bar' }, apiResponseTitle, apiCopyResponse),
      apiResponse,
    ),
  );

  const apiPanel = el('section', { class: 'panel api-panel', 'aria-label': 'API 速查' },
    el('div', { class: 'panel-head panel-head--line' },
      slabel('01', 'API Cheat Sheet', 'API 速查'),
      el('span', { class: 'chip chip--sm chip--ghost chip--mono' }, 'REST + WS'),
    ),
    el('div', { class: 'api-body' },
      apiTabs,
      apiDesc,
      apiBlocks,
      el('div', { class: 'endpoint-head' },
        el('span', { class: 'endpoint-head__title' }, '更多端点'),
        el('span', { class: 'endpoint-head__hint' }, '全部接口都在本机 4318 端口，错误统一返回 { error }'),
      ),
      el('div', { class: 'endpoint-list' },
        MORE_ENDPOINTS.map(([method, path, desc]) => el('div', { class: 'endpoint' },
          el('span', { class: cx('method', `method--${method.toLowerCase()}`) }, method),
          el('code', { class: 'endpoint__path' }, path),
          el('span', { class: 'endpoint__desc' }, desc),
        )),
      ),
    ),
  );

  API_TABS.forEach((tab) => {
    const button = el('button', { class: 'tab-btn', type: 'button', role: 'tab', 'aria-selected': 'false' }, tab.label);
    button.addEventListener('click', () => { apiTab = tab.id; paintApiTab(); });
    apiTabButtons.set(tab.id, button);
    apiTabs.append(button);
  });

  function paintApiTab() {
    const tab = API_TABS.find((t) => t.id === apiTab) || API_TABS[0];
    for (const [id, button] of apiTabButtons) {
      const isActive = id === apiTab;
      button.classList.toggle('is-active', isActive);
      button.setAttribute('aria-selected', isActive ? 'true' : 'false');
    }
    setText(apiDesc, tab.desc);
    apiRequestTitle.replaceChildren(el('span', { class: 'codeblock__bar-dots' }, el('i'), el('i'), el('i')), tab.requestTitle || `请求 · ${tab.label}`);
    apiResponseTitle.replaceChildren(el('span', { class: 'codeblock__bar-dots' }, el('i'), el('i'), el('i')), '响应示例 · JSON');
    apiRequest.firstElementChild.textContent = tab.request(endpointBase());
    apiResponse.firstElementChild.textContent = tab.response;
  }

  /* --------------------------------------------------------------- plugins */

  const pluginList = el('div', { class: 'plugin-list' });
  const pluginCount = el('span', { class: 'chip chip--sm chip--ghost chip--mono' }, '0');
  const pluginReloadBtn = el('button', { class: 'btn btn--sm btn--outline', type: 'button' }, icon('refresh'), el('span', { class: 'btn__label' }, '重新加载'));
  const examplePluginLink = el('a', { class: 'plugin-link', href: '/examples/plugins/README.md', target: '_blank', rel: 'noopener' }, icon('file'), el('span', {}, '示例插件说明'));
  const pluginDocLink = el('a', { class: 'plugin-link', href: '/docs/PLUGIN_API.md', target: '_blank', rel: 'noopener' }, icon('shield'), el('span', {}, '插件 API 文档'));
  pluginLinks = [examplePluginLink, pluginDocLink];

  const pluginPanel = el('section', { class: 'panel plugin-panel', 'aria-label': '插件' },
    el('div', { class: 'panel-head panel-head--line' },
      slabel('02', 'Plugins', '插件'),
      el('div', { class: 'hstack' }, pluginCount, pluginReloadBtn),
    ),
    el('div', { class: 'plugin-body' },
      el('div', { class: 'plugin-dir' },
        el('span', { class: 'plugin-dir__icon' }, icon('folder')),
        el('div', { class: 'plugin-dir__meta' },
          el('b', {}, 'plugins/', el('span', {}, '插件目录')),
          el('span', {}, '将插件放在项目根目录的 plugins/ 下，每个插件含 plugin.json 与入口脚本；保存后点「重新加载」即可生效。'),
        ),
      ),
      pluginList,
      el('div', { class: 'plugin-links' }, examplePluginLink, pluginDocLink),
    ),
  );

  async function reloadPlugins(event) {
    if (pluginsBusy) return;
    pluginsBusy = true;
    installPluginSignature(''); // force repaint after reload
    await withBusy(event.currentTarget, async () => {
      try {
        const res = await api('/api/plugins/reload', { method: 'POST', body: {}, timeout: 30000 });
        await refreshBootstrap({ silent: true }).catch(() => {});
        try { await refreshState(); } catch { /* ignore */ }
        paintPlugins();
        const count = Array.isArray(res?.plugins) ? res.plugins.length : (store.boot?.plugins || []).length;
        toast(`插件已重新加载 · ${count} 个已发现`, 'success', { duration: 3000 });
      } catch (err) {
        installPluginSignature('');
        paintPlugins();
        toast(errorMessage(err, '重新加载插件失败，请检查插件目录与日志。'), 'error');
      }
    });
    pluginsBusy = false;
    paintPlugins();
  }
  pluginReloadBtn.addEventListener('click', reloadPlugins);

  function mergedPlugins() {
    const manifestList = Array.isArray(store.boot?.plugins) ? store.boot.plugins : [];
    const runtimeList = Array.isArray(store.state?.sources?.plugins) ? store.state.sources.plugins : [];
    const runtimeMap = new Map(runtimeList.map((p) => [p.id, p]));
    const seen = new Set();
    const merged = manifestList.map((p) => {
      const runtime = runtimeMap.get(p.id) || {};
      seen.add(p.id);
      return {
        id: p.id, name: p.name || p.id, version: p.version || '', description: p.description || '', path: p.path || '',
        status: runtime.status || p.status || 'idle', error: runtime.error || p.error || null, title: runtime.title || '',
      };
    });
    for (const runtime of runtimeList) {
      if (seen.has(runtime.id)) continue;
      merged.push({
        id: runtime.id, name: runtime.name || runtime.id, version: '', description: '', path: '',
        status: runtime.status || 'idle', error: runtime.error || null, title: runtime.title || '',
      });
    }
    return merged;
  }

  function installPluginSignature(sig) {
    pluginsSig = sig;
  }

  function paintPlugins() {
    const list = mergedPlugins();
    plugins = list;
    const sig = JSON.stringify(list);
    if (sig === pluginsSig) return;
    pluginsSig = sig;

    clear(pluginCount);
    append(pluginCount, [`${list.length} ${list.length === 1 ? 'PLUGIN' : 'PLUGINS'}`]);
    clear(pluginList);

    if (!list.length) {
      pluginList.append(el('div', { class: 'empty empty--sm plugin-empty' },
        el('div', { class: 'empty__icon' }, icon('layers')),
        el('div', { class: 'empty__title' }, '还没有安装插件'),
        el('div', { class: 'empty__text' }, '把插件目录放入 plugins/ 后点击「重新加载」。插件可以读取当前曲目与歌词，把舞台接到你的直播流程里。'),
        el('div', { class: 'empty__actions' },
          el('a', { class: 'btn btn--sm btn--outline', href: '/docs/PLUGIN_API.md', target: '_blank', rel: 'noopener' }, icon('file'), el('span', { class: 'btn__label' }, '阅读插件 API')),
        ),
      ));
      return;
    }

    for (const plugin of list) {
      const isRunning = plugin.status === 'running';
      const isError = plugin.status === 'error';
      const statusLabel = isRunning ? '运行中' : isError ? '异常' : '空闲';
      const statusCls = isRunning ? 'is-running' : isError ? 'is-error' : 'is-idle';
      const row = el('article', { class: cx('plugin-row', statusCls) },
        el('div', { class: 'plugin-row__main' },
          el('div', { class: 'plugin-row__top' },
            el('span', { class: 'plugin-row__dot', 'aria-hidden': 'true' }),
            el('span', { class: 'plugin-row__name' }, plugin.name),
            plugin.version ? el('span', { class: 'chip chip--sm chip--mono chip--ghost' }, `v${plugin.version}`) : null,
            el('span', { class: cx('chip chip--sm', isRunning ? 'chip--lime' : isError ? 'chip--coral' : 'chip--ghost') }, statusLabel),
            plugin.path ? el('code', { class: 'plugin-row__path', title: plugin.path }, plugin.path) : null,
          ),
          plugin.description ? el('div', { class: 'plugin-row__desc' }, plugin.description) : null,
          plugin.title ? el('div', { class: 'plugin-row__runtime' }, icon('music'), el('span', {}, `当前接管：${plugin.title}`)) : null,
          plugin.error ? el('div', { class: 'plugin-row__error' }, icon('alert'), el('span', {}, plugin.error)) : null,
        ),
      );
      pluginList.append(row);
    }
  }

  /* ------------------------------------------------------------------ logs */

  const logList = el('div', { class: 'log-list', role: 'log', 'aria-label': '运行日志' });
  const logCount = el('span', { class: 'chip chip--sm chip--ghost chip--mono' }, '0 LINES');
  const logAutoState = el('span', { class: 'log-auto-state' }, '每 3 秒自动刷新');
  const logAutoInput = el('input', { type: 'checkbox', role: 'switch', id: 'log-auto-refresh', checked: true, 'aria-label': '自动刷新日志' });
  const logAutoSwitch = el('label', { class: 'switch', for: 'log-auto-refresh' }, logAutoInput, el('span', { class: 'switch__track', 'aria-hidden': 'true' }));
  const logAutoLabel = el('label', { class: 'log-auto-label', for: 'log-auto-refresh' }, '自动刷新');
  const logRefreshBtn = el('button', { class: 'icon-btn log-refresh', type: 'button', title: '立即刷新日志', 'aria-label': '立即刷新日志' }, icon('refresh'));
  const logFilters = el('div', { class: 'tabs log-filters', role: 'tablist', 'aria-label': '日志级别筛选' });
  const LOG_LEVELS = [['all', '全部'], ['info', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR'], ['debug', 'DEBUG']];
  LOG_LEVELS.forEach(([level, label]) => {
    const button = el('button', { class: cx('tab-btn', level === logLevel && 'is-active'), type: 'button', role: 'tab', 'aria-selected': level === logLevel ? 'true' : 'false' }, label);
    button.addEventListener('click', () => {
      logLevel = level;
      for (const [key, ref] of logFilterRefs) {
        ref.classList.toggle('is-active', key === logLevel);
        ref.setAttribute('aria-selected', key === logLevel ? 'true' : 'false');
      }
      renderLogs();
    });
    logFilterRefs.set(level, button);
    logFilters.append(button);
  });

  const logPanel = el('section', { class: 'panel log-panel', 'aria-label': '运行日志' },
    el('div', { class: 'log-head' },
      el('div', { class: 'log-head__left' }, slabel('03', 'Runtime Logs', '运行日志'), logCount),
      el('div', { class: 'log-head__right' },
        logFilters,
        el('span', { class: 'log-head__divider', 'aria-hidden': 'true' }),
        el('span', { class: 'log-auto' }, logAutoSwitch, logAutoLabel, logAutoState),
        logRefreshBtn,
      ),
    ),
    logList,
  );

  function logLevelRank(level) {
    return { debug: 0, info: 1, warn: 2, error: 3 }[String(level || 'info').toLowerCase()] ?? 1;
  }

  function renderLogsLoading() {
    clear(logList);
    for (let i = 0; i < 5; i += 1) {
      const sr = el('div', { class: 'log-skeleton' },
        el('span', { class: 'skeleton', style: { width: '48px', height: '10px' } }),
        el('span', { class: 'skeleton', style: { width: '32px', height: '10px' } }),
        el('span', { class: 'skeleton', style: { width: `${220 + i * 34}px`, height: '10px', maxWidth: '60%' } }),
      );
      logList.append(sr);
    }
  }

  function updateLogCounts() {
    if (logsError && !logs.length) {
      clear(logCount); append(logCount, ['读取失败']);
    } else {
      clear(logCount); append(logCount, [`${logs.length} LINES`]);
    }
    setText(logAutoState, autoRefresh ? '每 3 秒自动刷新' : '自动刷新已关闭');
  }

  function renderLogs() {
    const prevHeight = logList.scrollHeight;
    const prevScroll = logList.scrollTop;
    clear(logList);

    if (logsError && !logsLoaded) {
      logList.append(el('div', { class: 'empty empty--sm log-empty' },
        el('div', { class: 'empty__icon' }, icon('alert')),
        el('div', { class: 'empty__title' }, '日志暂时读不到'),
        el('div', { class: 'empty__text' }, logsError),
        el('div', { class: 'empty__actions' },
          btn({ label: '重试', icon: 'refresh', variant: 'outline', size: 'sm', onClick: () => loadLogs({ silent: false }) }),
        ),
      ));
      updateLogCounts();
      return;
    }

    if (logsError) {
      logList.append(el('div', { class: 'log-error-strip' }, icon('alert'), el('span', {}, `刷新失败：${logsError} · 正在显示上一次读取的日志`)));
    }

    const sorted = [...logs].sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
    const filtered = logLevel === 'all' ? sorted : sorted.filter((entry) => String(entry.level || 'info').toLowerCase() === logLevel);

    if (!filtered.length) {
      logList.append(el('div', { class: 'empty empty--sm log-empty' },
        el('div', { class: 'empty__icon' }, icon('file')),
        el('div', { class: 'empty__title' }, logs.length ? `没有 ${logLevel.toUpperCase()} 级别的日志` : '暂时没有日志'),
        el('div', { class: 'empty__text' }, logs.length ? '切换到「全部」可以查看其它级别的运行记录。' : '启动、切歌、歌词匹配与 OBS 操作的记录会出现在这里。'),
      ));
    } else {
      for (const entry of filtered) {
        const level = String(entry.level || 'info').toLowerCase();
        const dataText = entry.data === undefined || entry.data === null ? ''
          : (typeof entry.data === 'string' ? entry.data : JSON.stringify(entry.data, null, 2));
        const row = el('div', { class: `log-row log-row--${level}` },
          el('span', { class: 'log-time', title: Number.isFinite(entry.ts) ? fmtDateTime(entry.ts) : '' }, Number.isFinite(entry.ts) ? fmtClock(entry.ts) : '--:--:--'),
          el('span', { class: 'log-level' }, level.toUpperCase()),
          el('span', { class: 'log-scope', title: entry.scope || '' }, entry.scope || 'app'),
          el('span', { class: 'log-msg' }, entry.message == null ? '' : String(entry.message)),
          dataText ? el('details', { class: 'log-data' }, el('summary', {}, 'data'), el('pre', {}, dataText)) : null,
        );
        logList.append(row);
      }
    }

    updateLogCounts();
    // keep the reading position steady when new lines arrive
    if (prevScroll > 6 && prevHeight > 0) {
      logList.scrollTop = prevScroll + Math.max(0, logList.scrollHeight - prevHeight);
    } else {
      logList.scrollTop = 0;
    }
  }

  async function loadLogs({ silent = false } = {}) {
    if (logsLoading) return;
    logsLoading = true;
    if (!logsLoaded && !silent) renderLogsLoading();
    try {
      const data = await api('/api/logs?limit=200', { timeout: 15000 });
      logs = Array.isArray(data?.logs) ? data.logs : [];
      logsLoaded = true;
      logsError = '';
      renderLogs();
    } catch (err) {
      logsError = errorMessage(err, '读取日志失败');
      if (!logsLoaded) renderLogs();
      else renderLogs();
      if (!silent) toast(logsError, 'error');
    } finally {
      logsLoading = false;
    }
  }

  logRefreshBtn.addEventListener('click', async () => {
    await withBusy(logRefreshBtn, async () => {
      await loadLogs({ silent: false });
      if (!logsError) toast('日志已刷新', 'success', { duration: 2000 });
    });
  });

  logAutoInput.addEventListener('change', () => {
    autoRefresh = logAutoInput.checked;
    updateLogCounts();
    if (autoRefresh) {
      startLogTimer();
      loadLogs({ silent: true });
    } else {
      stopLogTimer();
    }
  });

  function startLogTimer() {
    stopLogTimer();
    if (!autoRefresh) return;
    logTimer = window.setInterval(() => {
      if (!active || document.visibilityState !== 'visible' || !autoRefresh) return;
      loadLogs({ silent: true });
    }, 3000);
  }
  function stopLogTimer() {
    if (logTimer) { clearInterval(logTimer); logTimer = null; }
  }

  /* ------------------------------------------------------------- security */

  const securityPanel = el('section', { class: 'panel dev-security', 'aria-label': '安全提示' },
    el('div', { class: 'dev-security__item' },
      el('span', { class: 'dev-security__icon' }, icon('shield')),
      el('div', {}, el('b', {}, '仅在本机使用'), el('span', {}, '控制台、叠加页与推流接口面向本机。不要把 4318 端口做路由器转发或反向代理暴露到公网。')),
    ),
    el('div', { class: 'dev-security__item' },
      el('span', { class: 'dev-security__icon' }, icon('alert')),
      el('div', {}, el('b', {}, '只导入可信的皮肤与插件'), el('span', {}, '皮肤可包含 skin.js 与自定义 CSS，插件在本机进程中运行；导入即代表允许其代码执行，请确认来源可靠。')),
    ),
    el('div', { class: 'dev-security__item' },
      el('span', { class: 'dev-security__icon' }, icon('lock')),
      el('div', {}, el('b', {}, 'OBS 密码只写不读'), el('span', {}, 'WebSocket 密码只在保存时提交、不会回显；外部推流 /api/ingest 没有鉴权，请不要把端口暴露给不可信网络。')),
    ),
  );

  /* ----------------------------------------------------------------- layout */

  const devSide = el('div', { class: 'dev-side' }, pluginPanel, logPanel);
  const topGrid = el('div', { class: 'dev-grid' }, apiPanel, devSide);
  append(root, [head, topGrid, securityPanel]);

  /* ----------------------------------------------------------------- events */

  function syncDocs() {
    const docs = store.boot?.docs || {};
    const examples = store.boot?.examples || {};
    const skin = docs.skinFormat || '/docs/SKIN_FORMAT.md';
    const pluginDoc = docs.pluginApi || '/docs/PLUGIN_API.md';
    if (docsSkinLink.getAttribute('href') !== skin) docsSkinLink.href = skin;
    if (docsPluginLink.getAttribute('href') !== pluginDoc) docsPluginLink.href = pluginDoc;
    for (const link of pluginLinks) link.href = link === examplePluginLink ? (examples.pluginUrl || '/examples/plugins/README.md') : pluginDoc;
  }

  on('state', () => {
    paintPlugins();
    // Auto-refresh is intentionally not driven by every state event; logs poll on their own cadence.
  });

  on('bootstrap', () => {
    syncDocs();
    paintPlugins();
    paintApiTab();
  });

  /* -------------------------------------------------------------- lifecycle */

  function activate() {
    active = true;
    syncDocs();
    paintApiTab();
    paintPlugins();
    // prefill from inline state if any (cheap), then fetch fresh logs
    if (!logsLoaded) renderLogsLoading();
    loadLogs({ silent: logsLoaded });
    startLogTimer();
    updateLogCounts();
  }

  function deactivate() {
    active = false;
    stopLogTimer();
  }

  paintApiTab();
  paintPlugins();

  return { root, activate, deactivate };
}

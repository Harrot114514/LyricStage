/* 05 · OBS Link — browser source URL + WebSocket one-click setup */

import { store, on, api, errorMessage } from '../core.js';
import {
  el, icon, cx, btn, toast, withBusy, copyButton, slabel, clear, append, setText,
} from '../ui.js';

export function createObsView() {
  const root = el('section', { class: 'view view--obs', 'aria-label': 'OBS 联动' });

  let baseline = { host: '127.0.0.1', port: 4455, scene: '', sourceName: 'LyricStage 歌词', passwordSet: false };
  let passwordClear = false;
  let scenes = [];
  let currentScene = '';
  let lastResult = null;
  let lastOverlayUrl = '';
  let configLoaded = false;

  /* ---------------------------------------------------------------- helpers */

  function overlayUrl() {
    return store.boot?.app?.overlayUrl || `${location.origin}/overlay`;
  }

  function obsChip() {
    return store.boot?.app?.port ? `127.0.0.1:${store.boot.config?.obs?.port || 4455}` : 'WebSocket 5';
  }

  const head = el('header', { class: 'page-head' },
    el('div', { class: 'page-head__main' },
      el('div', { class: 'eyebrow' }, 'Broadcast Link 05', el('span', { class: 'sep' }, '/'), el('span', { class: 'eyebrow__dim' }, 'OBS Studio')),
      el('h1', { class: 'page-title' },
        el('span', { class: 'page-title__cn' }, 'OBS 联动'),
        el('span', { class: 'page-title__en' }, 'Link'),
      ),
      el('p', { class: 'page-lead' }, '把歌词叠加进直播画面。复制浏览器源地址手动添加，或通过 OBS WebSocket 一键创建浏览器源；两条路都通向同一个舞台。'),
    ),
    el('div', { class: 'page-head__actions' },
      el('span', { class: 'chip chip--sm chip--ghost' }, icon('shield'), '仅连接本机 OBS'),
      el('span', { class: 'chip chip--sm chip--ghost chip--mono' }, 'OBS WebSocket 5'),
    ),
  );

  /* ------------------------------------------------------- 01 browser source */

  const urlInput = el('input', {
    class: 'url-input', type: 'text', readonly: true, spellcheck: 'false', 'aria-label': 'OBS 浏览器源地址',
  });
  urlInput.addEventListener('focus', () => urlInput.select());
  urlInput.addEventListener('click', () => urlInput.select());

  const copyUrlBtn = copyButton(
    () => overlayUrl(),
    {
      label: '复制地址', iconName: 'copy', className: 'btn btn--primary obs-copy',
      ariaLabel: '复制 OBS 浏览器源地址', successMessage: '已复制 OBS 浏览器源地址',
    },
  );

  const pixelWin = el('div', { class: 'pxwin', 'aria-hidden': 'true' },
    el('div', { class: 'pxwin__bar' },
      el('span', { class: 'pxwin__dots' }, el('i'), el('i'), el('i')),
      el('span', { class: 'pxwin__title' }, 'OBS Studio'),
      el('span', { class: 'pxwin__meta' }, '33'),
    ),
    el('div', { class: 'pxwin__body' },
      el('div', { class: 'pxwin__preview' },
        el('span', { class: 'pxwin__preview-tag' }, 'PROGRAM'),
        el('span', { class: 'pxwin__preview-word' }, 'LyricStage'),
        el('span', { class: 'pxwin__preview-sub' }, '把每一句歌词送上舞台'),
        el('span', { class: 'pxwin__scan', 'aria-hidden': 'true' }),
      ),
      el('div', { class: 'pxwin__side' },
        el('div', { class: 'pxwin__panel-title' }, '来源'),
        el('div', { class: 'pxwin__row' }, el('i', { class: 'pxwin__row-icon' }), el('span', {}, '摄像头'), el('b', {}, '视频')),
        el('div', { class: 'pxwin__row' }, el('i', { class: 'pxwin__row-icon' }), el('span', {}, '画面采集'), el('b', {}, '采集')),
        el('div', { class: 'pxwin__row is-active' }, el('i', { class: 'pxwin__row-icon' }), el('span', {}, 'LyricStage 歌词'), el('b', {}, '浏览器')),
        el('div', { class: 'pxwin__row is-ghost' }, el('i', { class: 'pxwin__row-icon' }), el('span', {}, '＋ 浏览器源'), el('b', {}, '')),
        el('div', { class: 'pxwin__hint' }, el('span', { class: 'pxwin__cursor' }), '粘贴地址 · 按 OBS 画布尺寸'),
      ),
    ),
  );

  const steps = el('ol', { class: 'obs-steps' },
    el('li', {}, el('b', {}, '点击「来源」面板的 ＋'), '，选择「浏览器」。'),
    el('li', {}, el('b', {}, '粘贴上方地址'), '，宽度、高度填当前 OBS 画布尺寸（常见 ', el('span', { class: 'kbd' }, '1920 × 1080'), '；2K 画布填 ', el('span', { class: 'kbd' }, '2560 × 1440'), '）。'),
    el('li', {}, el('b', {}, '保持透明背景'), '，勾选「关闭源时关闭浏览器」可选；点击确定。'),
    el('li', {}, el('b', {}, '调整图层顺序'), '，把浏览器源放到场景最上层，歌词就会实时出现在直播画面里。'),
  );

  const browserPanel = el('section', { class: 'panel obs-browser-panel', 'aria-label': '浏览器源方式' },
    el('div', { class: 'panel-head panel-head--line' },
      slabel('01', 'Browser Source', '浏览器源'),
      el('span', { class: 'chip chip--sm chip--lime' }, icon('check'), '零配置 · 最稳妥'),
    ),
    el('div', { class: 'obs-browser-body' },
      el('div', { class: 'obs-url-label' },
        el('span', { class: 'tag' }, 'Overlay URL'),
        el('span', { class: 'field__help' }, '在 OBS 中添加浏览器源时粘贴这个地址；它只在本机可访问。'),
      ),
      el('div', { class: 'obs-url-row' }, urlInput, copyUrlBtn),
      el('div', { class: 'obs-url-chips' },
        el('span', { class: 'chip chip--sm chip--ghost' }, icon('monitor'), '按 OBS 画布尺寸（常见 1920×1080）'),
        el('span', { class: 'chip chip--sm chip--ghost' }, icon('layers'), '透明背景'),
        el('span', { class: 'chip chip--sm chip--ghost' }, icon('clock'), '60 FPS 更顺滑'),
        el('span', { class: 'chip chip--sm chip--ghost' }, icon('bolt'), '无需鼠标 / 0 外网依赖'),
      ),
      el('div', { class: 'obs-method' },
        el('div', { class: 'obs-method__steps' },
          el('div', { class: 'obs-method__title' }, '在 OBS 里，四步就好'),
          steps,
        ),
        el('div', { class: 'obs-method__art' }, pixelWin),
      ),
      el('div', { class: 'notice obs-notice' }, icon('info'),
        el('div', {}, el('b', {}, '提示：'), '叠加层会读取控制台里的当前皮肤与曲目；在 OBS 里不需要再单独配置字体或歌词。舞台按 1920×1080 设计并自动等比缩放——手动添加浏览器源时，宽高填当前 OBS 画布尺寸即可（常见 1920×1080，2K 画布填 2560×1440）。'),
      ),
    ),
  );

  /* ---------------------------------------------------------- 02 one-click */

  const hostInput = el('input', { class: 'input input--mono', id: 'obs-host', type: 'text', value: baseline.host, placeholder: '127.0.0.1', autocomplete: 'off', spellcheck: 'false', maxlength: '120' });
  const portInput = el('input', { class: 'input input--mono', id: 'obs-port', type: 'number', value: String(baseline.port), min: '1', max: '65535', step: '1', inputmode: 'numeric', placeholder: '4455' });
  const passwordInput = el('input', {
    class: 'input', id: 'obs-password', type: 'password', value: '', autocomplete: 'new-password',
    placeholder: baseline.passwordSet ? '已保存，留空保持不变' : '若 OBS 未设置密码，可留空', maxlength: '300',
  });
  const passwordClearInput = el('input', { type: 'checkbox', id: 'obs-password-clear' });
  const passwordClearLabel = el('label', { class: 'pw-clear', for: 'obs-password-clear' }, passwordClearInput, el('span', {}, '保存时清除已保存的密码'));
  const passwordBadge = el('span', { class: 'chip chip--sm chip--ghost' }, '未设置');
  const sceneInput = el('input', { class: 'input', id: 'obs-scene', type: 'text', list: 'obs-scenes', placeholder: '留空则使用当前节目场景', autocomplete: 'off', maxlength: '120' });
  const sceneDatalist = el('datalist', { id: 'obs-scenes' });
  const sceneChips = el('div', { class: 'scene-chips', hidden: true });
  const sourceNameInput = el('input', { class: 'input', id: 'obs-source-name', type: 'text', value: baseline.sourceName, placeholder: 'LyricStage 歌词', autocomplete: 'off', maxlength: '120' });
  const dirtyHint = el('span', { class: 'form-dirty', hidden: true }, icon('info'), '有未保存的修改 · 测试连接与一键添加仍使用已保存的配置');
  const saveBtn = el('button', { class: 'btn btn--outline', type: 'button' }, icon('check'), el('span', { class: 'btn__label' }, '保存配置'));
  const testBtn = el('button', { class: 'btn btn--outline', type: 'button' }, icon('radio'), el('span', { class: 'btn__label' }, '测试连接'));
  const addBtn = el('button', { class: 'btn btn--primary', type: 'button' }, icon('obs'), el('span', { class: 'btn__label' }, '一键添加到 OBS'));
  const obsResult = el('div', { class: 'obs-result', hidden: true, 'aria-live': 'polite' });
  const obsForm = el('form', { class: 'obs-form', id: 'obs-form', novalidate: true },
    el('div', { class: 'obs-form__grid' },
      el('div', { class: 'field' },
        el('label', { class: 'field__label', for: 'obs-host' }, 'Host'),
        hostInput,
        el('div', { class: 'field__help' }, 'OBS 与 LyricStage 在同一台电脑时保持 127.0.0.1。'),
      ),
      el('div', { class: 'field' },
        el('label', { class: 'field__label', for: 'obs-port' }, 'Port'),
        portInput,
        el('div', { class: 'field__help' }, 'OBS WebSocket 默认端口 4455。'),
      ),
      el('div', { class: 'field field--wide' },
        el('label', { class: 'field__label', for: 'obs-password' }, el('span', {}, 'Password', el('span', { class: 'field__optional' }, '只写不读')), passwordBadge),
        passwordInput,
        passwordClearLabel,
        el('div', { class: 'field__help' }, '密码不会回显；留空保存表示保持已保存的密码不变。'),
      ),
      el('div', { class: 'field field--wide' },
        el('label', { class: 'field__label', for: 'obs-scene' }, el('span', {}, 'Scene', el('span', { class: 'field__optional' }, '可留空，可手填'))),
        sceneInput,
        sceneDatalist,
        sceneChips,
        el('div', { class: 'field__help' }, '测试连接后可点击读取到的场景，也可以直接输入场景名；留空则由服务端使用已保存场景或当前节目场景。'),
      ),
      el('div', { class: 'field field--wide' },
        el('label', { class: 'field__label', for: 'obs-source-name' }, 'Source Name'),
        sourceNameInput,
        el('div', { class: 'field__help' }, '在 OBS 场景中创建的浏览器源名称，默认「LyricStage 歌词」。'),
      ),
    ),
    dirtyHint,
    el('div', { class: 'obs-form__actions' }, saveBtn, testBtn, addBtn),
  );

  const autoPanel = el('section', { class: 'panel obs-auto-panel', 'aria-label': '一键添加到 OBS' },
    el('div', { class: 'panel-head panel-head--line' },
      slabel('02', 'One-Click Setup', '一键添加'),
      el('span', { class: 'chip chip--sm chip--ghost', id: 'obs-pw-badge' }, icon('lock'), '密码只写不读'),
    ),
    el('div', { class: 'obs-auto-body' },
      el('p', { class: 'field__help obs-auto-intro' }, '连接本机 OBS 的 WebSocket 服务，直接在当前场景里创建名为「LyricStage 歌词」的浏览器源。尺寸会自动适配 OBS 当前画布（2K 画布也无需手动设置），地址就是上面的叠加页地址。'),
      obsForm,
      obsResult,
    ),
  );

  /* ---------------------------------------------------------------- help strip */

  const helpStrip = el('section', { class: 'panel obs-help', 'aria-label': 'OBS 连接帮助' },
    el('div', { class: 'obs-help__item' },
      el('span', { class: 'obs-help__icon' }, icon('obs')),
      el('div', {}, el('b', {}, '需要 OBS 28 及以上'), el('span', {}, '使用内置的 WebSocket 5 服务，无需安装插件。')),
    ),
    el('div', { class: 'obs-help__item' },
      el('span', { class: 'obs-help__icon' }, icon('dev')),
      el('div', {}, el('b', {}, '在哪里开启 WebSocket'), el('span', {}, 'OBS 菜单「工具 → WebSocket 服务器设置」→ 勾选启用，默认端口 4455，可设置密码。')),
    ),
    el('div', { class: 'obs-help__item' },
      el('span', { class: 'obs-help__icon' }, icon('shield')),
      el('div', {}, el('b', {}, '密码只写不读'), el('span', {}, '保存后密码不会回显；留空保持，勾选清除并保存可移除。若不想连 WebSocket，用左侧浏览器源地址即可。')),
    ),
  );

  const grid = el('div', { class: 'obs-grid' }, browserPanel, autoPanel);
  append(root, [head, grid, helpStrip]);

  /* ================================================================ form sync */

  function applyConfig(cfg, { force = false } = {}) {
    if (!cfg) return;
    const set = (input, value) => {
      if (force || document.activeElement !== input) input.value = value == null ? '' : String(value);
    };
    set(hostInput, cfg.host || '127.0.0.1');
    set(portInput, cfg.port || 4455);
    set(sceneInput, cfg.scene || '');
    set(sourceNameInput, cfg.sourceName || 'LyricStage 歌词');
    baseline = {
      host: cfg.host || '127.0.0.1',
      port: Number(cfg.port) || 4455,
      scene: cfg.scene || '',
      sourceName: cfg.sourceName || 'LyricStage 歌词',
      passwordSet: Boolean(cfg.passwordSet),
    };
    passwordClear = false;
    passwordClearInput.checked = false;
    passwordInput.value = '';
    passwordInput.disabled = false;
    passwordInput.placeholder = baseline.passwordSet ? '已保存，留空保持不变' : '若 OBS 未设置密码，可留空';
    passwordBadge.textContent = baseline.passwordSet ? '已保存' : '未设置';
    passwordBadge.className = cx('chip chip--sm', baseline.passwordSet ? 'chip--lime' : 'chip--ghost');
    passwordClearLabel.hidden = !baseline.passwordSet;
    updateDirty();
    syncUrl();
  }

  function updateDirty() {
    const dirty = hostInput.value.trim() !== String(baseline.host)
      || Number(portInput.value) !== Number(baseline.port)
      || sceneInput.value.trim() !== String(baseline.scene || '')
      || sourceNameInput.value.trim() !== String(baseline.sourceName || '')
      || Boolean(passwordInput.value)
      || Boolean(passwordClear && baseline.passwordSet);
    dirtyHint.hidden = !dirty;
    return dirty;
  }

  function syncUrl() {
    const url = overlayUrl();
    if (url !== lastOverlayUrl) {
      lastOverlayUrl = url;
      urlInput.value = url;
      urlInput.title = url;
      urlInput.parentElement?.classList.remove('flash');
    }
  }

  function validHostPort() {
    const host = hostInput.value.trim();
    const port = Number(portInput.value);
    if (!host) { hostInput.focus(); toast('请填写 OBS 主机地址（本机通常为 127.0.0.1）。', 'info'); return null; }
    if (!Number.isInteger(port) || port < 1 || port > 65535) { portInput.focus(); toast('OBS 端口必须是 1–65535 的整数，默认 4455。', 'error'); return null; }
    if (!sourceNameInput.value.trim()) { sourceNameInput.focus(); toast('来源名称不能为空。', 'info'); return null; }
    return { host, port };
  }

  function markPasswordClear() {
    passwordClear = passwordClearInput.checked;
    passwordInput.disabled = passwordClear;
    if (passwordClear) {
      passwordInput.value = '';
      passwordInput.placeholder = '保存后将清除已保存的密码';
    } else {
      passwordInput.placeholder = baseline.passwordSet ? '已保存，留空保持不变' : '若 OBS 未设置密码，可留空';
    }
    updateDirty();
  }

  hostInput.addEventListener('input', updateDirty);
  portInput.addEventListener('input', updateDirty);
  sceneInput.addEventListener('input', updateDirty);
  sourceNameInput.addEventListener('input', updateDirty);
  passwordInput.addEventListener('input', updateDirty);
  passwordClearInput.addEventListener('change', markPasswordClear);

  /* ================================================================ actions */

  async function fetchConfig() {
    try {
      const data = await api('/api/obs/config');
      if (data?.config) {
        applyConfig(data.config, { force: !configLoaded });
        configLoaded = true;
        if (store.boot?.config) store.boot.config.obs = { ...(store.boot.config.obs || {}), ...data.config };
      }
    } catch (err) {
      if (!configLoaded) {
        applyConfig(store.boot?.config?.obs || baseline, { force: true });
        configLoaded = true;
      }
    }
  }

  async function saveConfig() {
    const valid = validHostPort();
    if (!valid) return;
    const payload = {
      host: valid.host,
      port: valid.port,
      scene: sceneInput.value.trim(),
      sourceName: sourceNameInput.value.trim(),
    };
    if (passwordInput.value) payload.password = passwordInput.value;
    else if (passwordClear) payload.password = '';
    await withBusy(saveBtn, async () => {
      try {
        const res = await api('/api/obs/config', { method: 'PUT', body: payload });
        if (res?.config) {
          applyConfig(res.config, { force: true });
          if (store.boot?.config) store.boot.config.obs = { ...(store.boot.config.obs || {}), ...res.config };
        } else {
          await fetchConfig();
        }
        toast('OBS 配置已保存 · 可以测试连接了', 'success', { duration: 3000 });
      } catch (err) {
        // keep user input for correction; show dirty state
        updateDirty();
        toast(errorMessage(err, '保存 OBS 配置失败，请检查填写内容。'), 'error');
      }
    });
  }

  function guidanceList() {
    return el('ul', { class: 'obs-guide-list' },
      el('li', {}, '确认 OBS 已启动，且版本为 ', el('b', {}, '28 或更高'), '。'),
      el('li', {}, '在 OBS 菜单「工具 → WebSocket 服务器设置」中勾选「启用 WebSocket 服务器」，默认端口 ', el('b', {}, '4455'), '。'),
      el('li', {}, '若 OBS 中设置了密码，请在上方填写一致；保存配置后再测试。'),
      el('li', {}, '确认主机为 ', el('b', {}, '127.0.0.1'), '、端口未被防火墙或其它程序占用；保存配置后再试。'),
    );
  }

  function renderResult() {
    clear(obsResult);
    if (!lastResult) { obsResult.hidden = true; return; }
    obsResult.hidden = false;

    if (lastResult.type === 'test-ok') {
      const data = lastResult.data || {};
      const sceneChipButtons = (data.scenes || []).map((name) => el('button', {
        class: cx('scene-chip', name === data.currentScene && 'is-current'),
        type: 'button',
        title: name === data.currentScene ? '当前节目场景，点击填入' : '点击填入场景',
        onclick: () => {
          sceneInput.value = name;
          updateDirty();
          sceneInput.focus({ preventScroll: true });
          toast(`已填入场景「${name}」${name !== data.currentScene ? ' · 添加时请确认 OBS 当前已切到该场景' : ''}`, 'info', { duration: 2800 });
        },
      }, name === data.currentScene ? icon('check') : null, name));
      obsResult.append(el('div', { class: 'obs-result__card is-ok' },
        el('div', { class: 'obs-result__head' },
          el('span', { class: 'obs-result__icon' }, icon('check')),
          el('div', {},
            el('div', { class: 'obs-result__title' }, '连接成功 · OBS WebSocket 已就绪'),
            el('div', { class: 'obs-result__sub' }, `OBS ${data.obsVersion || '—'} · WebSocket ${data.obsWebSocketVersion || '—'}`),
          ),
        ),
        el('div', { class: 'obs-result__rows' },
          el('div', {}, el('span', {}, 'OBS 版本'), el('b', {}, data.obsVersion || '—')),
          el('div', {}, el('span', {}, 'WebSocket 版本'), el('b', {}, data.obsWebSocketVersion || '—')),
          el('div', {}, el('span', {}, '当前节目场景'), el('b', {}, data.currentScene || '—')),
          el('div', {}, el('span', {}, '场景数量'), el('b', {}, `${(data.scenes || []).length} 个`)),
        ),
        (data.scenes || []).length ? el('div', { class: 'obs-result__scenes' },
          el('span', { class: 'obs-result__scenes-label' }, '可用场景 · 点击填入'),
          el('div', { class: 'scene-chip-row' }, sceneChipButtons),
        ) : null,
        el('div', { class: 'obs-result__hint' }, '配置已确认；现在可以点「一键添加到 OBS」，或在左侧按浏览器源方式手动添加。'),
      ));
      return;
    }

    if (lastResult.type === 'test-error') {
      obsResult.append(el('div', { class: 'obs-result__card is-error' },
        el('div', { class: 'obs-result__head' },
          el('span', { class: 'obs-result__icon' }, icon('alert')),
          el('div', {},
            el('div', { class: 'obs-result__title' }, '没能连上 OBS'),
            el('div', { class: 'obs-result__sub' }, lastResult.message || '请检查 OBS WebSocket 设置后重试。'),
          ),
        ),
        el('div', { class: 'obs-result__label' }, '请逐项检查'),
        guidanceList(),
      ));
      return;
    }

    if (lastResult.type === 'add-ok') {
      const data = lastResult.data || {};
      const canvasW = Number(data.canvas?.width) || 0;
      const canvasH = Number(data.canvas?.height) || 0;
      const srcW = Number(data.width) || canvasW;
      const srcH = Number(data.height) || canvasH;
      const sizeText = srcW && srcH ? `${srcW} × ${srcH}` : '自动适配 OBS 画布';
      const canvasText = canvasW && canvasH ? `${canvasW} × ${canvasH}` : '';
      const copySuccessUrl = copyButton(
        () => data.url || overlayUrl(),
        { label: '复制地址', iconName: 'copy', className: 'btn btn--sm btn--outline', successMessage: '已复制浏览器源地址' },
      );
      obsResult.append(el('div', { class: 'obs-result__card is-success' },
        el('div', { class: 'obs-result__head' },
          el('span', { class: 'obs-result__icon is-lime' }, icon('spark')),
          el('div', {},
            el('div', { class: 'obs-result__title' }, `已添加到场景「${data.scene || '—'}」`),
            el('div', { class: 'obs-result__sub' }, `浏览器源「${data.sourceName || 'LyricStage 歌词'}」· ${sizeText}${canvasText ? `（适配 OBS 画布 ${canvasText}）` : '（适配 OBS 画布）'} · 透明背景`),
          ),
        ),
        el('div', { class: 'obs-result__rows' },
          el('div', {}, el('span', {}, '目标场景'), el('b', {}, data.scene || '—')),
          el('div', {}, el('span', {}, '来源名称'), el('b', {}, data.sourceName || '—')),
          el('div', {}, el('span', {}, '浏览器源尺寸'), el('b', {}, sizeText + (canvasText ? ` · 画布 ${canvasText}` : ''))),
          el('div', {}, el('span', {}, '来源地址'), el('b', { class: 'mono obs-result__url', title: data.url || overlayUrl() }, data.url || overlayUrl())),
        ),
        el('div', { class: 'obs-result__switch' },
          icon('arrow-right'),
          el('div', {}, el('b', {}, `现在切到场景「${data.scene || '—'}」`), el('span', {}, '在 OBS 中切换到该场景（或把它设为节目场景），浏览器源就会开始显示实时歌词。')),
        ),
        el('div', { class: 'obs-result__actions' }, copySuccessUrl),
      ));
      return;
    }

    if (lastResult.type === 'add-error') {
      obsResult.append(el('div', { class: 'obs-result__card is-error' },
        el('div', { class: 'obs-result__head' },
          el('span', { class: 'obs-result__icon' }, icon('alert')),
          el('div', {},
            el('div', { class: 'obs-result__title' }, '添加浏览器源失败'),
            el('div', { class: 'obs-result__sub' }, lastResult.message || '请先测试连接并确认 OBS 状态。'),
          ),
        ),
        el('div', { class: 'obs-result__label' }, '可以这样处理'),
        el('ul', { class: 'obs-guide-list' },
          el('li', {}, '先点「测试连接」确认 OBS 在线；若失败，检查「工具 → WebSocket 服务器设置」是否启用、密码是否一致。'),
          el('li', {}, '确认场景名称存在；可以测试连接后点击读取到的场景填入，或留空使用当前节目场景。'),
          el('li', {}, '如果 OBS 中已有同名浏览器源，请修改 Source Name 后重试；也可以直接在左侧浏览器源方式手动添加。'),
        ),
      ));
    }
  }

  saveBtn.addEventListener('click', saveConfig);
  obsForm.addEventListener('submit', (event) => { event.preventDefault(); saveConfig(); });

  testBtn.addEventListener('click', async () => {
    await withBusy(testBtn, async () => {
      try {
        const data = await api('/api/obs/test', { method: 'POST', body: {}, timeout: 20000 });
        scenes = Array.isArray(data?.scenes) ? data.scenes : [];
        currentScene = data?.currentScene || '';
        renderSceneChoices();
        lastResult = { type: 'test-ok', data };
        renderResult();
        toast(`OBS 连接成功 · ${data?.obsVersion || 'WebSocket 已就绪'}`, 'success', { duration: 3000 });
      } catch (err) {
        lastResult = { type: 'test-error', message: errorMessage(err, '连接 OBS 失败，请检查 WebSocket 设置。') };
        renderResult();
        toast(lastResult.message, 'error', { duration: 5200 });
      }
    });
  });

  addBtn.addEventListener('click', async () => {
    if (!sourceNameInput.value.trim()) {
      sourceNameInput.focus();
      toast('来源名称不能为空，例如「LyricStage 歌词」。', 'info');
      return;
    }
    await withBusy(addBtn, async () => {
      try {
        const body = {
          sourceName: sourceNameInput.value.trim(),
        };
        const scene = sceneInput.value.trim();
        if (scene) body.scene = scene;
        const data = await api('/api/obs/add-source', { method: 'POST', body, timeout: 25000 });
        lastResult = { type: 'add-ok', data: data || { scene: scene || currentScene || '当前场景', sourceName: body.sourceName, url: overlayUrl() } };
        if (lastResult.data.scene && !scenes.includes(lastResult.data.scene)) {
          scenes = [...scenes, lastResult.data.scene];
          renderSceneChoices();
        }
        renderResult();
        toast(`已添加到场景「${lastResult.data.scene}」· 请切换到该场景查看歌词`, 'success', { duration: 4200 });
        obsResult.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch (err) {
        lastResult = { type: 'add-error', message: errorMessage(err, '添加浏览器源失败，请先测试连接并检查 OBS 设置。') };
        renderResult();
        toast(lastResult.message, 'error', { duration: 5200 });
      }
    });
  });

  function renderSceneChoices() {
    clear(sceneDatalist);
    for (const name of scenes) sceneDatalist.append(el('option', { value: name }));
    clear(sceneChips);
    if (!scenes.length) { sceneChips.hidden = true; return; }
    sceneChips.hidden = false;
    append(sceneChips, [
      el('span', { class: 'scene-chips__label' }, '检测到的场景'),
      ...scenes.map((name) => el('button', {
        class: cx('scene-chip', name === currentScene && 'is-current'),
        type: 'button',
        title: name === currentScene ? '当前节目场景' : '点击填入',
        onclick: () => {
          sceneInput.value = name;
          updateDirty();
        },
      }, name === currentScene ? icon('check') : null, name)),
      btn({ label: '清空', icon: 'x', variant: 'ghost', size: 'sm', onClick: () => { sceneInput.value = ''; updateDirty(); } }),
    ]);
  }

  /* ================================================================ events */

  on('bootstrap', () => {
    syncUrl();
    if (!configLoaded) {
      const cfg = store.boot?.config?.obs;
      if (cfg) applyConfig(cfg, { force: true });
    } else if (!updateDirty()) {
      // keep an untouched form in sync with server config changes
      const cfg = store.boot?.config?.obs;
      if (cfg && (cfg.host !== baseline.host || Number(cfg.port) !== Number(baseline.port) || (cfg.scene || '') !== baseline.scene || (cfg.sourceName || '') !== baseline.sourceName || Boolean(cfg.passwordSet) !== baseline.passwordSet)) {
        applyConfig(cfg);
      }
    }
  });

  /* ================================================================ lifecycle */

  let fetchedOnce = false;

  function activate() {
    syncUrl();
    if (!fetchedOnce) {
      fetchedOnce = true;
      fetchConfig();
    }
  }

  function deactivate() {}

  const bootCfg = store.boot?.config?.obs;
  applyConfig(bootCfg || baseline, { force: true });
  syncUrl();

  return { root, activate, deactivate };
}

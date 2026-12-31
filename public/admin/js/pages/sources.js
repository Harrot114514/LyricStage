/* 04 · Sources — input modes, SMTC, lyric search, local LRC, external ingest */

import {
  store, on, api, errorMessage, navigate, navIntent, applyState, refreshState,
  modeMeta, sourceMode, hasTrack, activeSkinId,
} from '../core.js';
import {
  el, icon, cx, btn, coverEl, fmtTime, fmtRelative, fmtDateTime, fmtMsSigned, toast, withBusy,
  readFileText, copyButton, copyText, slabel, clear, append, setText, setHidden,
} from '../ui.js';

const MODES = ['auto', 'stage', 'external'];
const MUSIC_APP_RE = /cloudmusic|netease|qqmusic|kugou|kuwo|spotify|foobar|musicbee|aimp|applemusic|lxmusic|网易云|QQ音乐|酷狗|酷我/i;

function looksLikeMusicApp(session) {
  return Boolean(session?.providerHint) || MUSIC_APP_RE.test(`${session?.appId || ''} ${session?.appName || ''}`);
}

export function createSourcesView() {
  const root = el('section', { class: 'view view--sources', 'aria-label': '音源' });

  /* ---------------------------------------------------------------- local state */

  let currentMode = sourceMode();
  let modeBusy = null;
  let searchState = { query: '', provider: '', results: null, error: '', loading: false, providerName: '', searched: false };
  let searchSeq = 0;
  let searchAbort = null;
  let searchTimer = null;
  let composing = false;
  let prefSaving = false;
  let lrcFile = null; // { file, text, lines }
  let lrcBusy = false;
  let demoEntries = [];
  let demoBuildSig = '';
  let lastSmtcSig = '';
  let lastLyricsSig = '';
  let lastExternalSig = '';
  let lastModeSig = '';
  let externalAutoOpen = false;
  let externalTab = 'bash';
  let lastPrefSynced = '';

  /* ----------------------------------------------------------------- page head */

  const headModeChip = el('span', { class: 'inline-flex' });

  const head = el('header', { class: 'page-head' },
    el('div', { class: 'page-head__main' },
      el('div', { class: 'eyebrow' }, 'Signal Input 04', el('span', { class: 'sep' }, '/'), el('span', { class: 'eyebrow__dim' }, 'Sources')),
      el('h1', { class: 'page-title' },
        el('span', { class: 'page-title__cn' }, '音源'),
        el('span', { class: 'page-title__en' }, 'Sources'),
      ),
      el('p', { class: 'page-lead' }, '决定歌词从哪里来。自动捕获系统播放器、用点歌台试听，或让脚本通过外部推流接管舞台。'),
    ),
    el('div', { class: 'page-head__actions' }, headModeChip),
  );

  /* ============================================================== 01 · modes */

  const modeCards = new Map();
  const modeGrid = el('div', { class: 'mode-grid', role: 'group', 'aria-label': '播放源模式' });
  MODES.forEach((mode, index) => {
    const meta = modeMeta(mode);
    const iconSlot = el('span', { class: 'mode-card__icon' }, icon(meta.icon));
    const stateSlot = el('span', { class: 'mode-card__state' });
    let card;
    card = el('button', {
      class: 'mode-card',
      type: 'button',
      'aria-pressed': 'false',
      'data-mode': mode,
      onclick: () => switchMode(mode),
    },
      el('span', { class: 'mode-card__top' },
        el('span', { class: 'mode-card__idx' }, `0${index + 1}`),
        iconSlot,
        stateSlot,
      ),
      el('span', { class: 'mode-card__en' }, meta.en),
      el('span', { class: 'mode-card__title' }, meta.label),
      el('span', { class: 'mode-card__desc' }, meta.description),
      el('span', { class: 'mode-card__radio', 'aria-hidden': 'true' }),
    );
    modeCards.set(mode, { card, stateSlot, iconSlot });
    modeGrid.append(card);
  });
  const modeNote = el('div', { class: 'mode-note' });
  const modeSection = el('section', { class: 'mode-section', 'aria-label': '播放源模式' },
    el('div', { class: 'section-head' },
      slabel('01', 'Input Matrix', '播放源模式'),
      el('span', { class: 'section-head__hint' }, icon('info'), '切换会立即改变舞台输入；点歌台模式会自动开始播放演示曲目。'),
    ),
    modeGrid,
    modeNote,
  );

  /* ============================================================ 02 · search */

  const searchInput = el('input', {
    class: 'input search-input', id: 'source-search-input', type: 'search',
    placeholder: '搜索歌名、歌手，例如：晴天 周杰伦', autocomplete: 'off', spellcheck: 'false',
    'aria-label': '搜索歌词',
  });
  const searchClearBtn = el('button', { class: 'search-clear', type: 'button', 'aria-label': '清空搜索', hidden: true }, icon('x'));
  const searchProvider = el('select', { class: 'select search-provider', id: 'source-search-provider', 'aria-label': '歌词来源' });
  const searchSubmit = el('button', { class: 'btn btn--primary search-submit', type: 'submit' }, icon('search'), el('span', { class: 'btn__label' }, '搜索'));
  const searchForm = el('form', { class: 'search-form', id: 'source-search-form', role: 'search' },
    el('div', { class: 'search-field' },
      el('span', { class: 'search-field__icon' }, icon('search')),
      searchInput,
      searchClearBtn,
    ),
    searchProvider,
    searchSubmit,
  );
  const searchHint = el('span', { class: 'search-hint' }, '输入歌名或歌手，停顿片刻会自动搜索；仅搜标题可能命中其它版本，加上歌手更准。结果可锁定到当前曲目，或直接载入舞台试听。');
  const searchCurrentBtn = el('button', { class: 'search-current', type: 'button', hidden: true }, icon('music'), el('span', {}, '用当前曲目搜索'));
  const searchMetaChip = el('span', { class: 'chip chip--sm chip--ghost' }, '等待搜索');
  const searchResults = el('div', { class: 'search-results', 'aria-live': 'polite' });

  const searchPanel = el('section', { class: 'panel search-panel', 'aria-label': '歌词搜索' },
    el('div', { class: 'panel-head panel-head--line' },
      slabel('02', 'Lyric Search', '歌词搜索'),
      searchMetaChip,
    ),
    el('div', { class: 'search-body' },
      searchForm,
      el('div', { class: 'search-subline' }, searchHint, searchCurrentBtn),
      searchResults,
    ),
  );

  /* ============================================================== 03 · SMTC */

  const smtcStatusSlot = el('span', { class: 'inline-flex' });
  const smtcRefreshBtn = el('button', { class: 'icon-btn smtc-refresh', type: 'button', title: '刷新 SMTC 会话', 'aria-label': '刷新 SMTC 会话' }, icon('refresh'));
  smtcRefreshBtn.addEventListener('click', async () => {
    await withBusy(smtcRefreshBtn, async () => {
      try { await refreshState(); } catch (err) { toast(errorMessage(err, '刷新 SMTC 状态失败'), 'error'); }
    });
  });
  const smtcBody = el('div', { class: 'smtc-body' });
  const smtcPanel = el('section', { class: 'panel smtc-panel', 'aria-label': 'SMTC 自动捕获' },
    el('div', { class: 'panel-head panel-head--line' },
      slabel('03', 'SMTC Capture', '自动捕获'),
      el('div', { class: 'hstack' }, smtcStatusSlot, smtcRefreshBtn),
    ),
    smtcBody,
  );

  /* ============================================================ 04 · lyric state */

  const lyricsStatusSlot = el('span', { class: 'inline-flex' });
  const prefSelect = el('select', { class: 'select select--sm pref-select', id: 'source-pref-provider', 'aria-label': '歌词来源偏好' });
  const prefState = el('span', { class: 'pref-state' }, '已保存');
  const prefRow = el('div', { class: 'pref-row' },
    el('div', { class: 'pref-row__label' },
      el('label', { for: 'source-pref-provider' }, '歌词来源偏好'),
      el('span', { class: 'field__help' }, '自动顺序会优先播放器提示，再回退到通用源；指定来源后只在该来源匹配。'),
    ),
    el('div', { class: 'pref-row__control' }, prefSelect, prefState),
  );
  const lyricsBlock = el('div', { class: 'lyric-state-block' });
  const lyricsPanel = el('section', { class: 'panel lyric-state-panel', 'aria-label': '当前歌词状态' },
    el('div', { class: 'panel-head panel-head--line' },
      slabel('04', 'Lyric State', '当前歌词'),
      lyricsStatusSlot,
    ),
    el('div', { class: 'lyric-state-body' }, prefRow, lyricsBlock),
  );

  /* ============================================================== 05 · demos */

  const demoList = el('div', { class: 'demo-list' });
  const demoPanel = el('section', { class: 'panel source-demo-panel', 'aria-label': '演示曲目' },
    el('div', { class: 'panel-head panel-head--line' },
      slabel('05', 'Stage Demos', '演示曲目'),
      el('span', { class: 'chip chip--sm chip--ghost' }, icon('stage'), '点歌台 · 虚拟时钟'),
    ),
    demoList,
  );

  /* ================================================================ 06 · local LRC */

  const lrcInput = el('input', { type: 'file', accept: '.lrc,.txt,text/plain', class: 'sr-only', tabindex: '-1', 'aria-hidden': 'true' });
  const lrcChoose = el('button', { class: 'lrc-drop', type: 'button' },
    el('span', { class: 'lrc-drop__icon' }, icon('upload-cloud')),
    el('span', { class: 'lrc-drop__text' },
      el('b', {}, '选择本地 .lrc 文件'),
      el('span', {}, '或把文件拖到这里 · 支持 UTF-8 / GB18030 · 最大 5 MB'),
    ),
  );
  const lrcFileName = el('b', { class: 'lrc-file__name' }, '');
  const lrcFileInfo = el('span', { class: 'lrc-file__info' }, '');
  const lrcRemove = el('button', { class: 'icon-btn', type: 'button', 'aria-label': '移除已选文件', title: '移除已选文件' }, icon('x'));
  const lrcFileEl = el('div', { class: 'lrc-file', hidden: true },
    el('span', { class: 'lrc-file__icon' }, icon('file')),
    el('div', { class: 'lrc-file__meta' }, lrcFileName, lrcFileInfo),
    lrcRemove,
  );
  const lrcApplyLabel = el('span', { class: 'btn__label' }, '应用到当前曲目');
  const lrcApplyBtn = el('button', { class: 'btn btn--primary btn--sm', type: 'button' }, icon('upload'), lrcApplyLabel);
  const lrcNote = el('span', { class: 'lrc-note' });
  const lrcPanel = el('section', { class: 'panel lrc-panel', 'aria-label': '本地 LRC 歌词' },
    el('div', { class: 'panel-head panel-head--line' },
      slabel('06', 'Local LRC', '本地歌词'),
      el('span', { class: 'chip chip--sm chip--ghost' }, icon('file'), 'UTF-8 · GB18030'),
    ),
    el('div', { class: 'lrc-body' },
      el('p', { class: 'field__help lrc-intro' }, '有正在播放的曲目时覆盖当前歌词；否则用 LRC 的标题 / 文件名载入舞台并开始播放。'),
      lrcInput, lrcChoose, lrcFileEl,
      el('div', { class: 'lrc-actions' }, lrcApplyBtn, lrcNote),
    ),
  );

  /* ============================================================ 07 · external */

  const externalBadge = el('span', { class: 'chip chip--sm chip--ghost' }, '未激活');
  const externalCopyBtn = el('button', { class: 'btn btn--sm btn--ghost copy-btn', type: 'button', 'aria-label': '复制当前示例' }, icon('copy'), el('span', { class: 'btn__label' }, '复制'));
  const externalTabs = el('div', { class: 'tabs external-tabs', role: 'tablist', 'aria-label': '推流示例语言' });
  const externalPre = el('pre', {}, el('code', {}));
  const externalCode = el('div', { class: 'codeblock external-code' },
    el('div', { class: 'codeblock__bar' },
      el('span', { class: 'codeblock__title' }, el('span', { class: 'codeblock__bar-dots' }, el('i'), el('i'), el('i')), 'POST /api/ingest'),
      el('div', { class: 'hstack' }, externalTabs, externalCopyBtn),
    ),
    externalPre,
  );
  const externalStat = el('div', { class: 'external-stat' });
  const externalDetails = el('details', { class: 'panel external-panel' },
    el('summary', { class: 'external-summary' },
      el('span', { class: 'external-summary__left' }, slabel('07', 'External Ingest', '外部推流')),
      el('span', { class: 'external-summary__right' }, externalBadge, el('span', { class: 'external-summary__hint' }, '脚本 / 扩展 / Streamer.bot'), icon('chevron-down', 'external-summary__chevron')),
    ),
    el('div', { class: 'external-body' },
      el('div', { class: 'external-main' }, externalCode),
      el('div', { class: 'external-side' },
        el('div', { class: 'external-side__title' }, '当前外部推流状态'),
        externalStat,
        el('ul', { class: 'external-fields' },
          el('li', {}, el('code', {}, 'title'), '必填；', el('code', {}, 'status'), ' 默认 playing；', el('code', {}, 'positionMs'), ' 默认 0'),
          el('li', {}, el('code', {}, 'activate: false'), ' 只更新缓存；', el('code', {}, 'lyrics'), ' 可带 LRC 文本或 lines 数组，跳过网络匹配'),
          el('li', {}, '页面显示期间进度按服务端接收时刻外推；暂停、拖动、切歌时再次推送即可'),
        ),
      ),
    ),
  );

  /* ================================================================= layout */

  const searchGrid = el('div', { class: 'sources-grid' },
    searchPanel,
    el('div', { class: 'sources-side' }, smtcPanel, lyricsPanel),
  );
  const lowerGrid = el('div', { class: 'sources-lower' }, demoPanel, lrcPanel);

  append(root, [head, modeSection, searchGrid, lowerGrid, externalDetails]);

  /* ================================================================ provider options */

  function providers() {
    return Array.isArray(store.boot?.providers) ? store.boot.providers : [];
  }

  function buildProviderOptions() {
    const list = providers();
    const autoLabel = '自动选择';
    const prevSearch = searchProvider.value || '';
    clear(searchProvider);
    searchProvider.append(el('option', { value: '' }, autoLabel));
    for (const p of list) {
      searchProvider.append(el('option', { value: p.id, disabled: p.available === false }, `${p.name || p.id}${p.available === false ? '（不可用）' : ''}`));
    }
    if (prevSearch && list.some((p) => p.id === prevSearch && p.available !== false)) searchProvider.value = prevSearch;
    else searchProvider.value = '';

    const pref = store.boot?.config?.preferredProvider || 'auto';
    clear(prefSelect);
    prefSelect.append(el('option', { value: 'auto' }, '自动 · 播放器提示优先，再回退'));
    for (const p of list) {
      prefSelect.append(el('option', { value: p.id, disabled: p.available === false }, `${p.name || p.id}${p.available === false ? '（不可用）' : ''}`));
    }
    prefSelect.value = pref;
    lastPrefSynced = pref;
    syncPrefState();
  }

  function syncPrefState() {
    const pref = store.boot?.config?.preferredProvider || 'auto';
    const target = providers().find((p) => p.id === pref);
    setText(prefState, pref === 'auto' ? '自动顺序' : `仅 ${target?.name || pref}`);
  }

  /* ================================================================ mode section */

  function syncMode(state) {
    const mode = state?.sourceMode || currentMode;
    currentMode = mode;
    const meta = modeMeta(mode);
    for (const [key, refs] of modeCards) {
      const active = key === mode;
      refs.card.classList.toggle('is-active', active);
      refs.card.setAttribute('aria-pressed', active ? 'true' : 'false');
      refs.card.disabled = Boolean(modeBusy);
      refs.card.classList.toggle('is-loading', modeBusy === key);
      clear(refs.stateSlot);
      if (active) append(refs.stateSlot, el('span', { class: 'mode-card__live' }, el('i', { class: 'dot' }), '使用中'));
      else if (modeBusy === key) append(refs.stateSlot, el('span', { class: 'mode-card__switching' }, '切换中…'));
    }
    const sig = `${mode}|${meta.label}`;
    if (sig !== lastModeSig) {
      lastModeSig = sig;
      clear(headModeChip);
      append(headModeChip, el('span', { class: 'chip chip--lime' }, icon(meta.icon), `当前 · ${meta.label}`));
      let note = '';
      if (mode === 'stage') note = '点歌台模式使用虚拟播放器，支持暂停与拖动进度；通过搜索试听的歌曲也会在这里播放，不影响真实播放器。';
      else if (mode === 'external') note = '外部推流模式等待 POST /api/ingest；切换后舞台不会自动播放演示曲目，收到推流后立即显示。';
      else note = '自动捕获模式会跟随系统媒体会话（SMTC）；若网易云等播放器未开启 SMTC，会自动回退到窗口标题兜底（进度为估算），也可改用点歌台或外部推流。';
      clear(modeNote);
      append(modeNote, [icon(mode === 'stage' ? 'stage' : mode === 'external' ? 'bolt' : 'radio'), el('span', {}, note)]);
    }
    if (mode === 'external' && !externalAutoOpen) {
      externalAutoOpen = true;
      externalDetails.open = true;
    } else if (mode !== 'external') {
      externalAutoOpen = false;
    }
  }

  async function switchMode(mode) {
    if (modeBusy || mode === currentMode) return;
    modeBusy = mode;
    syncMode(store.state || { sourceMode: currentMode });
    try {
      const res = await api('/api/source/mode', { method: 'POST', body: { mode } });
      if (res?.state) applyState(res.state);
      const meta = modeMeta(mode);
      toast(`已切换到「${meta.label}」`, 'success', { duration: 2800 });
      if (mode === 'stage' && !res?.state?.nowPlaying?.track) {
        toast('点歌台会自动播放第一首演示曲目。', 'info', { duration: 2800 });
      }
    } catch (err) {
      toast(errorMessage(err, '切换播放源模式失败，请稍后重试。'), 'error');
    } finally {
      modeBusy = null;
      syncMode(store.state || { sourceMode: currentMode });
    }
  }

  /* ================================================================ SMTC panel */

  const MODE_STATUS_LABEL = { playing: '播放中', paused: '已暂停', stopped: '已停止' };

  function smtcStatusInfo(smtc) {
    if (!smtc) return { label: '状态未知', cls: 'chip--ghost' };
    if (smtc.fallbackActive) return { label: '窗口兜底', cls: 'chip--amber' };
    if (smtc.status === 'starting') return { label: '启动中', cls: 'chip--amber' };
    if (smtc.available) return { label: '已就绪', cls: 'chip--lime' };
    return { label: '不可用', cls: 'chip--amber' };
  }

  function renderSmtc(state) {
    const smtc = state.sources?.smtc || { available: false, status: 'unavailable', message: '', sessions: [] };
    const sig = JSON.stringify({
      a: smtc.available, s: smtc.status, m: smtc.message, fb: smtc.fallbackActive === true,
      sessions: smtc.sessions || [], windows: smtc.windows || [],
      cur: state.nowPlaying?.track?.key || '', posSource: state.nowPlaying?.positionSource || '', mode: state.sourceMode || '',
    });
    if (sig === lastSmtcSig) return;
    lastSmtcSig = sig;

    const info = smtcStatusInfo(smtc);
    clear(smtcStatusSlot);
    append(smtcStatusSlot, el('span', { class: cx('chip chip--sm', info.cls) }, info.label));

    clear(smtcBody);
    const avail = Boolean(smtc.available);
    const starting = smtc.status === 'starting';
    const sessions = Array.isArray(smtc.sessions) ? smtc.sessions : [];
    const windows = Array.isArray(smtc.windows) ? smtc.windows : [];
    const fallbackActive = smtc.fallbackActive === true || state.nowPlaying?.positionSource === 'window';
    const now = Date.now();
    const curTrack = state.nowPlaying?.track || null;

    if (fallbackActive) {
      const fallbackApp = windows[0]?.appName || curTrack?.appName || '播放器';
      smtcBody.append(el('div', { class: 'smtc-fallback-note' },
        icon('window'),
        el('div', {},
          el('b', {}, `已通过${fallbackApp}窗口兜底识别曲目`),
          el('span', {}, `检测到窗口但未开启 SMTC，当前进度为估算；如为网易云音乐，请在「设置 → 系统 → 开启 SMTC」并重启客户端后进度才精确。`),
        ),
      ));
    }

    if (!avail) {
      const guide = el('div', { class: 'smtc-guide' });
      append(guide, [
        el('div', { class: 'smtc-guide__head' },
          el('span', { class: 'smtc-guide__icon' }, icon(starting ? 'refresh' : 'radio', starting ? 'spin' : '')),
          el('div', {},
            el('div', { class: 'smtc-guide__title' }, starting ? '正在启动播放器捕获…' : '暂时无法自动捕获播放器'),
            el('div', { class: 'smtc-guide__text' }, starting
              ? 'SMTC 桥接程序正在启动，稍等片刻后会自动出现播放器会话。'
              : (smtc.message || '系统媒体会话（SMTC）当前不可用。')),
          ),
        ),
        el('ol', { class: 'smtc-steps' },
          el('li', {}, el('b', {}, 'Windows 10 及以上'), '：自动捕获依赖系统自带的 SMTC 媒体会话接口。'),
          el('li', {}, el('b', {}, '网易云音乐'), '：打开「设置 → 系统 → 开启 SMTC」。'),
          el('li', {}, el('b', {}, '其它播放器'), '：QQ 音乐、酷狗、Spotify、foobar2000 等播放中的会话也可被捕获。'),
          el('li', {}, el('b', {}, '仍不可用？'), '先退回点歌台或外部推流，舞台同样可以正常直播。'),
        ),
        el('div', { class: 'smtc-guide__actions' },
          btn({ label: '切到点歌台 · 演示', icon: 'stage', variant: 'primary', size: 'sm', onClick: () => switchMode('stage') }),
          btn({ label: '切到外部推流', icon: 'bolt', variant: 'outline', size: 'sm', onClick: () => switchMode('external') }),
          btn({ label: '重新检测', icon: 'refresh', variant: 'ghost', size: 'sm', onClick: async (event) => {
            const target = event.currentTarget;
            await withBusy(target, async () => {
              try { await refreshState(); toast('已重新检测 SMTC 状态', 'info', { duration: 2200 }); }
              catch (err) { toast(errorMessage(err, '重新检测 SMTC 失败'), 'error'); }
            });
          } }),
        ),
      ]);
      smtcBody.append(guide);
      if (windows.length) smtcBody.append(renderWindowFallback(windows, curTrack, fallbackActive));
      return;
    }

    if (!sessions.length && !windows.length) {
      smtcBody.append(el('div', { class: 'empty empty--sm smtc-empty' },
        el('div', { class: 'empty__icon' }, icon('radio')),
        el('div', { class: 'empty__title' }, '还没有发现正在播放的会话'),
        el('div', { class: 'empty__text' }, '在网易云音乐、QQ 音乐、Spotify 等播放器中点播放，舞台会自动识别曲目并匹配歌词。'),
        el('div', { class: 'empty__actions' },
          btn({ label: '切到点歌台试听', icon: 'stage', variant: 'outline', size: 'sm', onClick: () => switchMode('stage') }),
        ),
      ));
      return;
    }

    if (sessions.length) {
      const ordered = [...sessions].sort((a, b) => Number(looksLikeMusicApp(b)) - Number(looksLikeMusicApp(a)));
      smtcBody.append(el('div', { class: 'smtc-list-label' },
        el('span', {}, '系统媒体会话 · SMTC'),
        el('span', { class: 'smtc-list-label__hint' }, '音乐应用优先展示'),
      ));
      const list = el('div', { class: 'smtc-sessions' });
      for (const s of ordered) {
        const isMusic = looksLikeMusicApp(s);
        const currentKey = state.nowPlaying?.track?.key || '';
        const isCurrent = isMusic && currentKey && state.nowPlaying?.track?.title === s.title && state.nowPlaying?.track?.artist === s.artist && state.nowPlaying?.positionSource !== 'window';
      const duration = Number(s.durationMs) || 0;
      let pos = Number(s.positionMs) || 0;
      if (s.status === 'playing' && Number.isFinite(s.updatedAt)) {
        pos += Math.max(0, now - s.updatedAt);
      }
      if (duration > 0) pos = Math.min(pos, duration);
      const ratio = duration > 0 ? Math.max(0, Math.min(1, pos / duration)) : 0;
      const statusLabel = MODE_STATUS_LABEL[s.status] || s.status || '未知';
      const timelineLabel = s.timelineValid === false
        ? (s.positionSource === 'estimated' ? '本地时钟估算' : '时间轴无效')
        : (s.positionSource === 'smtc' ? 'SMTC 时间轴' : (s.positionSource || '时间轴'));
      const fill = el('i', { class: 'meter__fill', style: { transform: `scaleX(${ratio})` } });
      const session = el('article', { class: cx('smtc-session', isCurrent && 'is-current', !isMusic && 'is-secondary') },
        el('div', { class: 'smtc-session__top' },
          coverEl({ url: s.albumArt || '', alt: `${s.title || '会话'} 封面`, size: 42, radius: 9, iconName: 'music' }),
          el('div', { class: 'smtc-session__meta' },
            el('div', { class: 'smtc-session__title-row' },
              el('span', { class: 'smtc-session__title' }, s.title || '未知标题'),
              el('span', { class: cx('chip chip--sm', s.status === 'playing' ? 'chip--lime' : (s.status === 'paused' ? 'chip--amber' : 'chip--ghost')) },
                s.status === 'playing' ? el('i', { class: 'dot' }) : null, statusLabel),
            ),
            el('div', { class: 'smtc-session__sub' }, [s.artist || '未知歌手', s.album].filter(Boolean).join(' · ')),
            el('div', { class: 'smtc-session__tags' },
              el('span', { class: 'chip chip--sm chip--ghost', title: `进程：${s.appId || '未知'}` }, icon('window'), s.appName || s.appId || '未知应用'),
              !isMusic ? el('span', { class: 'chip chip--sm chip--ghost', title: '非音乐应用会话，不会抢占音乐播放器的舞台' }, '非音乐应用 · 不抢占') : null,
              el('span', { class: cx('chip chip--sm', s.timelineValid === false ? 'chip--amber' : 'chip--ghost'), title: '进度来源' }, icon('clock'), timelineLabel),
              isCurrent ? el('span', { class: 'chip chip--sm chip--lime' }, icon('check'), '舞台当前') : null,
            ),
          ),
        ),
        el('div', { class: 'smtc-session__progress' },
          el('div', { class: 'meter', 'aria-hidden': 'true' }, fill),
          el('div', { class: 'smtc-session__times' },
            el('span', {}, `${fmtTime(pos)} / ${fmtTime(duration)}`),
            el('span', {}, `更新于 ${fmtRelative(s.updatedAt, now)}`),
          ),
        ),
      );
      list.append(session);
      }
      smtcBody.append(list);
    }

    if (windows.length) smtcBody.append(renderWindowFallback(windows, curTrack, fallbackActive));

    if (state.sourceMode !== 'auto') {
      smtcBody.append(el('div', { class: 'smtc-footnote' }, icon('info'), el('span', {}, '当前不是自动捕获模式；这些会话已发现，但舞台只会在切到「自动捕获」后跟随。')));
    }
  }

  function renderWindowFallback(windows, curTrack, fallbackActive) {
    const wrap = el('div', { class: 'smtc-windows-wrap' },
      el('div', { class: 'smtc-list-label' },
        el('span', {}, '窗口兜底列表'),
        el('span', { class: 'smtc-list-label__hint' }, fallbackActive ? '进度为估算' : '未开启 SMTC 的播放器窗口'),
      ),
    );
    const list = el('div', { class: 'smtc-windows' });
    for (const w of windows) {
      const isCurrentWin = Boolean(fallbackActive && curTrack && w.title && (curTrack.title === w.title || curTrack.artist === w.artist));
      list.append(el('div', { class: cx('smtc-window', isCurrentWin && 'is-current') },
        el('span', { class: 'smtc-window__icon' }, icon('window')),
        el('div', { class: 'smtc-window__meta' },
          el('div', { class: 'smtc-window__title-row' },
            el('span', { class: 'smtc-window__title' }, w.title || w.windowTitle || '未知标题'),
            el('span', { class: 'chip chip--sm chip--ghost' }, w.appName || w.appId || '未知应用'),
            isCurrentWin
              ? el('span', { class: 'chip chip--sm chip--amber' }, icon('clock'), '舞台当前 · 估算进度')
              : el('span', { class: 'chip chip--sm chip--ghost' }, '窗口识别'),
          ),
          el('div', { class: 'smtc-window__sub', title: w.windowTitle || '' }, [w.artist || '未知歌手', w.windowTitle ? `窗口标题：${w.windowTitle}` : null].filter(Boolean).join(' · ')),
        ),
      ));
    }
    wrap.append(list);
    return wrap;
  }

  /* ================================================================ search */

  function providerNameFor(id) {
    if (!id) return '自动选择';
    return providers().find((p) => p.id === id)?.name || id;
  }

  function syncSearchMeta() {
    if (searchState.loading) { clear(searchMetaChip); append(searchMetaChip, el('span', { class: 'chip chip--sm chip--amber' }, icon('refresh', 'spin'), '搜索中…')); return; }
    if (searchState.error) { clear(searchMetaChip); append(searchMetaChip, el('span', { class: 'chip chip--sm chip--coral' }, icon('alert'), '搜索失败')); return; }
    if (!searchState.searched) { clear(searchMetaChip); append(searchMetaChip, el('span', { class: 'chip chip--sm chip--ghost' }, '最多 8 条')); return; }
    const pn = searchState.providerName || providerNameFor(searchState.provider);
    clear(searchMetaChip);
    append(searchMetaChip, el('span', { class: cx('chip chip--sm', searchState.results?.length ? 'chip--lime' : 'chip--ghost') },
      searchState.results?.length ? icon('check') : null, `${searchState.results?.length || 0} 条 · ${pn}`));
  }

  function syncSearchControls() {
    searchClearBtn.hidden = !searchInput.value;
    searchInput.classList.toggle('is-invalid', false);
    searchCurrentBtn.hidden = !hasTrack() || !searchState.searched;
    searchSubmit.disabled = searchState.loading;
    searchSubmit.classList.toggle('is-loading', searchState.loading);
    searchProvider.disabled = searchState.loading;
    syncSearchMeta();
  }

  function setSearchResultsState(patch) {
    searchState = { ...searchState, ...patch };
    renderSearchResults();
    syncSearchControls();
  }

  function focusSearchWithQuery(q) {
    searchInput.value = q;
    searchClearBtn.hidden = !q;
    runSearch(q, { force: true });
  }

  function renderSearchInitial() {
    const box = el('div', { class: 'search-initial' },
      el('div', { class: 'search-initial__icon' }, icon('search')),
      el('div', { class: 'search-initial__title' }, '搜一首歌，把歌词接上舞台'),
      el('div', { class: 'search-initial__text' }, '输入歌名或歌手开始搜索；仅搜标题可能命中其它版本，加上歌手更准。找到后可锁定为当前曲目歌词，或载入舞台试听；也可以上传本地 .lrc。'),
    );
    const chips = ['晴天 周杰伦', '星河入梦', '晚风来信', '周杰伦'];
    const suggestionRow = el('div', { class: 'search-suggest' },
      el('span', { class: 'search-suggest__label' }, '试试'),
      ...chips.map((q) => el('button', { class: 'search-suggest__chip', type: 'button', onclick: () => focusSearchWithQuery(q) }, q)),
    );
    if (hasTrack()) {
      const track = store.state?.nowPlaying?.track;
      suggestionRow.prepend(el('button', {
        class: 'search-suggest__chip search-suggest__chip--current', type: 'button',
        onclick: () => focusSearchWithQuery([track.title, track.artist].filter(Boolean).join(' ')),
      }, icon('music'), '用当前曲目搜索'));
    }
    box.append(suggestionRow);
    return box;
  }

  function renderSearchResults() {
    clear(searchResults);
    if (searchState.loading) {
      const skel = el('div', { class: 'result-skeletons' });
      for (let i = 0; i < 3; i += 1) {
        skel.append(el('div', { class: 'result-skeleton' },
          el('div', { class: 'skeleton', style: { width: '46px', height: '46px', borderRadius: '9px' } }),
          el('div', { class: 'grow' },
            el('div', { class: 'skeleton skeleton--title', style: { width: `${52 + i * 8}%`, marginBottom: '8px' } }),
            el('div', { class: 'skeleton skeleton--text', style: { width: `${34 + i * 6}%` } }),
          ),
        ));
      }
      searchResults.append(skel);
      return;
    }

    if (searchState.error) {
      searchResults.append(el('div', { class: 'notice notice--error search-error' },
        icon('alert'),
        el('div', { class: 'grow' },
          el('b', {}, '没有搜到结果，查询出了点问题。'),
          el('div', { style: { marginTop: '2px' } }, searchState.error),
          el('div', { class: 'notice__actions' },
            btn({ label: '重试', icon: 'refresh', variant: 'outline', size: 'sm', onClick: () => runSearch(searchInput.value, { force: true }) }),
            btn({ label: '换一个来源', icon: 'sources', variant: 'ghost', size: 'sm', onClick: () => { searchProvider.focus(); } }),
          ),
        ),
      ));
      return;
    }

    if (!searchState.searched) {
      searchResults.append(renderSearchInitial());
      return;
    }

    if (!searchState.results?.length) {
      searchResults.append(el('div', { class: 'empty empty--sm search-empty' },
        el('div', { class: 'empty__icon' }, icon('search')),
        el('div', { class: 'empty__title' }, `没有找到「${searchState.query}」的歌词`),
        el('div', { class: 'empty__text' }, '试试更准确的中文歌名或歌手，换一个歌词来源；也可以上传本地 .lrc 文件。'),
        el('div', { class: 'empty__actions' },
          btn({ label: '换一个来源', icon: 'sources', variant: 'outline', size: 'sm', onClick: () => searchProvider.focus() }),
          btn({ label: '上传本地 LRC', icon: 'upload', variant: 'ghost', size: 'sm', onClick: () => { lrcPanel.scrollIntoView({ behavior: 'smooth', block: 'center' }); lrcChoose.focus({ preventScroll: true }); } }),
        ),
      ));
      return;
    }

    const list = el('div', { class: 'result-list' });
    searchState.results.forEach((result) => {
      const lockBtn = el('button', { class: 'btn btn--sm btn--ghost', type: 'button', 'data-action': 'lock' },
        icon('lock'), el('span', { class: 'btn__label' }, '锁定当前歌词'));
      lockBtn.addEventListener('click', () => lockResult(result, lockBtn));
      const playBtn = el('button', { class: 'btn btn--sm btn--outline', type: 'button', 'data-action': 'play' },
        icon('play'), el('span', { class: 'btn__label' }, '载入舞台试听'));
      playBtn.addEventListener('click', () => playResult(result, playBtn));
      const item = el('article', { class: 'result-item', 'data-provider': result.provider || '', 'data-id': String(result.id ?? '') },
        coverEl({ url: result.albumArt || '', alt: `${result.title || '歌曲'} 封面`, size: 46, radius: 9, iconName: 'music' }),
        el('div', { class: 'result-meta' },
          el('div', { class: 'result-title-row' },
            el('span', { class: 'result-title', title: result.title || '' }, result.title || '未知曲目'),
            el('span', { class: 'chip chip--sm chip--ghost' }, result.providerName || providerNameFor(result.provider)),
          ),
          el('div', { class: 'result-sub' }, [result.artist || '未知歌手', result.album].filter(Boolean).join(' · ')),
          el('div', { class: 'result-dur' }, icon('clock'), fmtTime(result.durationMs)),
        ),
        el('div', { class: 'result-actions' }, lockBtn, playBtn),
      );
      list.append(item);
    });
    searchResults.append(list);
    searchResults.append(el('div', { class: 'result-footnote' },
      icon('info'), el('span', {}, '锁定会把这份歌词绑定到当前播放曲目，并记入歌词覆盖；试听会切到点歌台并从 0 开始播放。'),
    ));
    syncSearchActions();
  }

  function syncSearchActions() {
    const canLock = hasTrack();
    for (const b of searchResults.querySelectorAll('[data-action="lock"]')) {
      if (b.classList.contains('is-loading')) continue;
      b.disabled = !canLock;
      b.title = canLock ? '把这份歌词锁定到当前播放曲目' : '当前没有播放中的曲目：请先点「载入舞台试听」或用下方演示曲目开始播放';
    }
  }

  async function runSearch(rawQuery, { force = false } = {}) {
    const q = String(rawQuery || '').trim();
    searchClearBtn.hidden = !searchInput.value;
    if (!q) {
      searchInput.classList.add('is-invalid');
      searchInput.focus();
      toast('请输入歌名或歌手，例如：晴天 周杰伦', 'info', { duration: 2400 });
      window.setTimeout(() => searchInput.classList.remove('is-invalid'), 1600);
      return;
    }
    const provider = searchProvider.value || '';
    const key = `${q}|${provider}`;
    if (searchState.loading && searchState.key === key) return;
    if (!force && searchState.searched && !searchState.error && searchState.key === key && searchState.results) {
      return;
    }
    clearTimeout(searchTimer);
    if (searchAbort) { try { searchAbort.abort(); } catch { /* ignore */ } }
    const controller = new AbortController();
    searchAbort = controller;
    const seq = ++searchSeq;
    searchState = { ...searchState, query: q, provider, key, loading: true, error: '', searched: true, results: null };
    renderSearchResults();
    syncSearchControls();
    try {
      const params = new URLSearchParams({ q, limit: '8' });
      if (provider) params.set('provider', provider);
      const data = await api(`/api/lyrics/search?${params.toString()}`, { signal: controller.signal, timeout: 30000 });
      if (seq !== searchSeq) return;
      const results = Array.isArray(data?.results) ? data.results : [];
      setSearchResultsState({
        loading: false, error: '', results, searched: true,
        providerName: providerNameFor(data?.provider || provider), query: q, provider, key,
      });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (seq !== searchSeq) return;
      setSearchResultsState({ loading: false, error: errorMessage(err, '搜索失败，请稍后重试。'), results: null, searched: true, query: q, provider, key });
    } finally {
      if (seq === searchSeq) {
        searchAbort = null;
        syncSearchControls();
      }
    }
  }

  async function lockResult(result, button) {
    if (!hasTrack()) {
      toast('还没有正在播放的曲目。先用下方演示曲目或「载入舞台试听」开始播放，再锁定歌词。', 'info', { duration: 4600 });
      syncSearchActions();
      return;
    }
    await withBusy(button, async () => {
      try {
        const res = await api('/api/lyrics/select', { method: 'POST', body: { provider: result.provider, id: result.id } });
        if (res?.state) applyState(res.state);
        toast(`已锁定歌词 · ${result.title}${result.artist ? ` — ${result.artist}` : ''}`, 'success', { duration: 3200 });
      } catch (err) {
        if (err?.status === 409) toast(err.message || '当前没有正在播放的曲目，请先用点歌台试听。', 'error', { duration: 5200 });
        else toast(errorMessage(err, '锁定歌词失败，请稍后重试。'), 'error');
      }
    });
    syncSearchActions();
  }

  async function playResult(result, button) {
    await withBusy(button, async () => {
      try {
        const res = await api('/api/stage/play', { method: 'POST', body: { provider: result.provider, id: result.id } });
        if (res?.state) applyState(res.state);
        toast(`已在舞台试听《${result.title || '歌曲'}》`, 'success', {
          duration: 4200,
          action: { label: '去舞台查看 →', onClick: () => navigate('#/stage') },
        });
      } catch (err) {
        toast(errorMessage(err, '载入舞台试听失败，请稍后重试。'), 'error');
      }
    });
  }

  // search events
  searchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    clearTimeout(searchTimer);
    runSearch(searchInput.value, { force: true });
  });
  searchInput.addEventListener('compositionstart', () => { composing = true; });
  searchInput.addEventListener('compositionend', () => {
    composing = false;
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  searchInput.addEventListener('input', () => {
    searchClearBtn.hidden = !searchInput.value;
    searchInput.classList.remove('is-invalid');
    if (composing) return;
    clearTimeout(searchTimer);
    const q = searchInput.value.trim();
    if (q.length < 2) return;
    searchTimer = window.setTimeout(() => {
      if (composing) return;
      if (searchInput.value.trim() !== q) return;
      runSearch(q, { force: false });
    }, 620);
  });
  searchClearBtn.addEventListener('click', () => {
    clearTimeout(searchTimer);
    if (searchAbort) { try { searchAbort.abort(); } catch { /* ignore */ } }
    searchSeq += 1;
    searchInput.value = '';
    searchState = { query: '', provider: searchProvider.value || '', results: null, error: '', loading: false, providerName: '', searched: false };
    searchInput.classList.remove('is-invalid');
    searchClearBtn.hidden = true;
    renderSearchResults();
    syncSearchControls();
    searchInput.focus();
  });
  searchProvider.addEventListener('change', () => {
    clearTimeout(searchTimer);
    if (searchState.searched && searchInput.value.trim()) runSearch(searchInput.value, { force: true });
    else syncSearchMeta();
  });
  searchCurrentBtn.addEventListener('click', () => {
    const track = store.state?.nowPlaying?.track;
    if (!track) return;
    focusSearchWithQuery([track.title, track.artist].filter(Boolean).join(' '));
  });

  /* ================================================================ lyrics state */

  const STATUS_META = {
    ready: { label: '已就绪', cls: 'chip--lime' },
    loading: { label: '匹配中', cls: 'chip--amber' },
    missing: { label: '未找到', cls: 'chip--amber' },
    error: { label: '匹配出错', cls: 'chip--coral' },
    idle: { label: '待匹配', cls: 'chip--ghost' },
  };

  function lyMeta(ly) {
    if (ly.status === 'ready') {
      if (ly.instrumental) return { label: '纯音乐', cls: 'chip--lime' };
      return { label: '已就绪', cls: 'chip--lime' };
    }
    return STATUS_META[ly.status] || STATUS_META.idle;
  }

  function renderLyricState(state) {
    const ly = state.lyrics || {};
    const track = state.nowPlaying?.track || null;
    const pref = store.boot?.config?.preferredProvider || 'auto';
    const sig = JSON.stringify({
      track: track ? [track.key, track.title, track.artist] : null,
      status: ly.status, provider: ly.provider, providerName: ly.providerName, title: ly.title, artist: ly.artist,
      locked: ly.locked, synced: ly.synced, matched: ly.matched, instrumental: ly.instrumental, error: ly.error,
      offsetMs: ly.offsetMs, fetchedAt: ly.fetchedAt, attempts: ly.attempts || [], pref,
    });
    if (sig === lastLyricsSig) return;
    lastLyricsSig = sig;

    const meta = lyMeta(ly);
    clear(lyricsStatusSlot);
    append(lyricsStatusSlot, el('span', { class: cx('chip chip--sm', meta.cls) },
      ly.status === 'loading' ? icon('refresh', 'spin') : null, meta.label));

    clear(lyricsBlock);

    if (!track) {
      lyricsBlock.append(el('div', { class: 'empty empty--sm lyric-empty' },
        el('div', { class: 'empty__icon' }, icon('music')),
        el('div', { class: 'empty__title' }, '当前没有播放中的曲目'),
        el('div', { class: 'empty__text' }, '开始播放后，这里会显示歌词匹配状态、来源尝试记录与锁定操作。先去下方点一首演示曲目试试吧。'),
      ));
      return;
    }

    const title = ly.title || track.title || '未知曲目';
    const artist = ly.artist || track.artist || '未知歌手';
    const flags = [];
    if (ly.locked) flags.push(el('span', { class: 'chip chip--sm chip--lime' }, icon('lock'), '手动锁定'));
    if (ly.status === 'ready' && ly.synced) flags.push(el('span', { class: 'chip chip--sm chip--ghost' }, icon('check'), '逐句同步'));
    if (ly.status === 'ready' && !ly.synced) flags.push(el('span', { class: 'chip chip--sm chip--amber' }, '无时间轴'));
    if (ly.instrumental) flags.push(el('span', { class: 'chip chip--sm chip--lime' }, icon('music'), '纯音乐'));
    if (ly.matched === false && ly.status !== 'ready') flags.push(el('span', { class: 'chip chip--sm chip--amber' }, '未自动匹配'));

    lyricsBlock.append(el('div', { class: 'lyric-current-head' },
      coverEl({ url: ly.albumArt || track.albumArt || '', alt: `${title} 封面`, size: 44, radius: 9, iconName: 'music' }),
      el('div', { class: 'lyric-current-meta' },
        el('div', { class: 'lyric-current-title', title: title }, title),
        el('div', { class: 'lyric-current-artist' }, [artist, ly.album || track.album].filter(Boolean).join(' · ')),
      ),
      el('div', { class: 'lyric-current-flags' },
        el('span', { class: 'chip chip--sm chip--ghost' }, icon('sources'), ly.providerName || ly.provider || '未匹配来源'),
        ...flags,
      ),
    ));

    if (ly.error) {
      lyricsBlock.append(el('div', { class: 'notice notice--error lyric-error' }, icon('alert'), el('div', {}, ly.error)));
    } else if (ly.status === 'missing') {
      lyricsBlock.append(el('div', { class: 'notice notice--warn lyric-error' }, icon('info'),
        el('div', {}, '没有匹配到自动歌词。可以在上方搜索并锁定，或上传本地 .lrc；也可以点「重新匹配」再试一次。')));
    }

    const attempts = Array.isArray(ly.attempts) ? ly.attempts : [];
    if (attempts.length) {
      const list = el('div', { class: 'attempt-list' },
        el('span', { class: 'attempt-list__label' }, '来源尝试'),
        ...attempts.map((a) => el('div', { class: cx('attempt', a.ok ? 'is-ok' : 'is-fail') },
          el('span', { class: 'attempt__dot', 'aria-hidden': 'true' }),
          el('span', { class: 'attempt__name' }, a.providerName || a.provider || '歌词源'),
          el('span', { class: 'attempt__reason' }, a.ok ? '命中' : (a.reason || '无结果')),
        )),
      );
      lyricsBlock.append(list);
    }

    const metaBits = [];
    if (ly.fetchedAt) metaBits.push(`匹配于 ${fmtDateTime(ly.fetchedAt)}`);
    if (Number.isFinite(ly.offsetMs) && ly.offsetMs !== 0) metaBits.push(`偏移 ${fmtMsSigned(ly.offsetMs)}`);
    metaBits.push(`来源偏好：${pref === 'auto' ? '自动顺序' : providerNameFor(pref)}`);
    lyricsBlock.append(el('div', { class: 'lyric-meta-line' }, metaBits.join(' · ')));

    const actions = el('div', { class: 'lyric-actions' });
    const rematchBtn = btn({ label: '重新匹配', icon: 'refresh', variant: 'outline', size: 'sm', onClick: (event) => refreshLyrics(event.currentTarget, false) });
    rematchBtn.title = '重新执行一次歌词匹配（允许使用本地缓存）';
    const cacheBtn = btn({ label: '刷新缓存', icon: 'bolt', variant: 'ghost', size: 'sm', onClick: (event) => refreshLyrics(event.currentTarget, true) });
    cacheBtn.title = '清空当前曲目的歌词缓存，重新从歌词源获取';
    const unlockBtn = btn({ label: '取消锁定', icon: 'lock', variant: 'ghost', size: 'sm', onClick: (event) => clearOverride(event.currentTarget) });
    unlockBtn.disabled = !ly.locked;
    unlockBtn.title = ly.locked ? '清除手动锁定与覆盖记忆，恢复自动匹配' : '当前没有手动锁定的歌词';
    actions.append(rematchBtn, cacheBtn, unlockBtn);
    lyricsBlock.append(actions);
  }

  async function refreshLyrics(button, force) {
    await withBusy(button, async () => {
      try {
        const res = await api('/api/lyrics/refresh', { method: 'POST', body: { force: Boolean(force) } });
        if (res?.state) applyState(res.state);
        const ly = res?.state?.lyrics;
        if (!res?.state?.nowPlaying?.track) {
          toast('当前没有正在播放的曲目，无法匹配歌词。', 'info');
        } else if (ly?.status === 'ready') {
          toast(force ? '已清空缓存并重新获取歌词' : '已重新执行歌词匹配', 'success', { duration: 2800 });
        } else if (ly?.status === 'missing') {
          toast('已重新匹配，但仍未找到歌词。可以手动搜索或上传本地 LRC。', 'info', { duration: 4200 });
        } else if (ly?.status === 'error') {
          toast(ly.error || '歌词匹配失败，请稍后重试。', 'error');
        } else if (ly?.status === 'loading') {
          toast('正在重新匹配歌词…', 'info', { duration: 2200 });
        }
      } catch (err) {
        toast(errorMessage(err, '重新匹配歌词失败，请稍后重试。'), 'error');
      }
    });
  }

  async function clearOverride(button) {
    await withBusy(button, async () => {
      try {
        const res = await api('/api/lyrics/override', { method: 'DELETE' });
        if (res?.state) applyState(res.state);
        toast('已取消歌词锁定，恢复自动匹配', 'success', { duration: 3000 });
      } catch (err) {
        toast(errorMessage(err, '取消歌词锁定失败，请稍后重试。'), 'error');
      }
    });
  }

  // preferred provider
  prefSelect.addEventListener('change', async () => {
    const value = prefSelect.value;
    const prev = store.boot?.config?.preferredProvider || 'auto';
    if (value === prev || prefSaving) { prefSelect.value = prev; return; }
    prefSaving = true;
    prefSelect.disabled = true;
    setText(prefState, '保存中…');
    prefState.className = 'pref-state is-saving';
    try {
      const res = await api('/api/settings', { method: 'PUT', body: { preferredProvider: value } });
      if (store.boot?.config && res?.config) {
        store.boot.config.preferredProvider = res.config.preferredProvider || value;
      }
      lastPrefSynced = value;
      setText(prefState, '已保存');
      prefState.className = 'pref-state is-saved';
      toast(`歌词来源偏好已设为「${value === 'auto' ? '自动顺序' : providerNameFor(value)}」`, 'success', { duration: 3000 });
      lastLyricsSig = '';
      renderLyricState(store.state || {});
    } catch (err) {
      prefSelect.value = lastPrefSynced || prev;
      setText(prefState, '保存失败');
      prefState.className = 'pref-state is-error';
      toast(errorMessage(err, '保存歌词来源偏好失败，已恢复原设置。'), 'error');
    } finally {
      prefSaving = false;
      prefSelect.disabled = false;
      syncPrefState();
    }
  });

  /* ================================================================ demos */

  function buildDemos() {
    const demos = Array.isArray(store.boot?.demos) ? store.boot.demos : [];
    const sig = JSON.stringify(demos.map((d) => [d.id, d.title, d.artist, d.coverUrl, d.durationMs]));
    if (sig === demoBuildSig) return;
    demoBuildSig = sig;
    clear(demoList);
    demoEntries = [];
    if (!demos.length) {
      demoList.append(el('div', { class: 'empty empty--sm' },
        el('div', { class: 'empty__icon' }, icon('music')),
        el('div', { class: 'empty__title' }, '还没有演示曲目'),
        el('div', { class: 'empty__text' }, '演示曲目由 bootstrap.demos 提供；搜索歌曲也可以直接载入舞台试听。'),
      ));
      return;
    }
    demos.forEach((demo, index) => {
      const playSlot = el('span', { class: 'demo-row__play-icon' }, icon('play'));
      const btnPlay = el('button', { class: 'demo-row__play', type: 'button', 'aria-label': `播放演示曲目《${demo.title}》` }, playSlot);
      const eq = el('span', { class: 'demo-row__eq', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'), el('i'));
      const row = el('div', { class: 'demo-row', 'data-demo-id': demo.id },
        coverEl({ url: demo.coverUrl || '', alt: `${demo.title} 封面`, size: 46, radius: 9, iconName: 'music' }),
        el('div', { class: 'demo-row__meta' },
          el('div', { class: 'demo-row__title-row' },
            el('span', { class: 'demo-row__title' }, demo.title || '未命名曲目'),
            el('span', { class: 'demo-row__artist' }, demo.artist || '未知歌手'),
          ),
          el('div', { class: 'demo-row__sub' }, [demo.album, demo.description].filter(Boolean).join(' · ')),
        ),
        el('div', { class: 'demo-row__right' },
          el('span', { class: 'demo-row__dur' }, fmtTime(demo.durationMs)),
          eq,
          btnPlay,
        ),
      );
      const entry = { demo, row, btnPlay, playSlot, iconName: 'play' };
      btnPlay.addEventListener('click', () => onDemoClick(entry));
      demoEntries.push(entry);
      demoList.append(row);
    });
    syncDemos(store.state);
  }

  function syncDemos(state) {
    if (!state) return;
    const mode = state.sourceMode;
    const st = state.sources?.stage || {};
    const np = state.nowPlaying || {};
    for (const entry of demoEntries) {
      const isActive = mode === 'stage' && st.demoId === entry.demo.id;
      const isPlaying = isActive && np.status === 'playing';
      entry.row.classList.toggle('is-active', isActive);
      entry.row.classList.toggle('is-playing', isPlaying);
      const wantIcon = isPlaying ? 'pause' : 'play';
      if (wantIcon !== entry.iconName) {
        entry.iconName = wantIcon;
        clear(entry.playSlot);
        append(entry.playSlot, icon(wantIcon));
      }
      const label = isActive
        ? (isPlaying ? `暂停演示曲目《${entry.demo.title}》` : `继续播放演示曲目《${entry.demo.title}》`)
        : `播放演示曲目《${entry.demo.title}》`;
      entry.btnPlay.setAttribute('aria-label', label);
      entry.btnPlay.title = label;
    }
  }

  async function onDemoClick(entry) {
    const btnPlay = entry.btnPlay;
    if (btnPlay.classList.contains('is-loading')) return;
    const mode = store.state?.sourceMode || 'auto';
    const st = store.state?.sources?.stage || {};
    const np = store.state?.nowPlaying || {};
    const isActive = mode === 'stage' && st.demoId === entry.demo.id;
    btnPlay.classList.add('is-loading');
    btnPlay.disabled = true;
    try {
      let res;
      if (isActive && (np.status === 'playing' || np.status === 'paused')) {
        res = await api('/api/stage/toggle', { method: 'POST', body: {} });
        if (res?.state) applyState(res.state);
      } else {
        res = await api('/api/stage/play', { method: 'POST', body: { demo: entry.demo.id } });
        if (res?.state) applyState(res.state);
        if (mode !== 'stage') toast(`已切到点歌台 · 正在播放《${entry.demo.title}》`, 'success', { duration: 3000 });
      }
    } catch (err) {
      toast(errorMessage(err, '播放演示曲目失败，请稍后重试。'), 'error');
    } finally {
      btnPlay.classList.remove('is-loading');
      btnPlay.disabled = false;
      syncDemos(store.state);
    }
  }

  /* ================================================================ local LRC */

  function lrcHasTimeline(text) {
    return /\[\d{1,2}:\d{1,2}(?:[.:]\d{1,3})?\]/.test(text);
  }

  async function pickLrcFile(file) {
    if (!file) return;
    if (!/\.(lrc|txt)$/i.test(file.name || '')) {
      toast('请选择 .lrc 歌词文件（也支持 .txt 文本歌词）。', 'error');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast('文件过大（上限 5 MB），请检查后重试。', 'error');
      return;
    }
    try {
      const text = await readFileText(file);
      if (!text.trim()) { toast('文件内容为空，无法读取歌词。', 'error'); return; }
      if (!lrcHasTimeline(text)) {
        toast('没有在文件中找到 [mm:ss] 时间轴，请确认这是有效的 LRC 歌词文件。', 'error', { duration: 4600 });
        return;
      }
      lrcFile = { file, text, lineCount: text.split(/\r?\n/).filter((l) => l.trim()).length };
      updateLrcUI();
      toast(`已读取 ${file.name}，点击按钮即可应用`, 'info', { duration: 2600 });
    } catch (err) {
      toast(errorMessage(err, '读取歌词文件失败。'), 'error');
    }
  }

  function updateLrcUI() {
    const has = Boolean(lrcFile);
    lrcFileEl.hidden = !has;
    lrcChoose.hidden = has;
    lrcApplyBtn.disabled = !has || lrcBusy;
    lrcApplyBtn.title = has ? '' : '先选择或拖入一个 .lrc 文件';
    if (has) {
      lrcFileName.textContent = lrcFile.file.name;
      lrcFileName.title = lrcFile.file.name;
      lrcFileInfo.textContent = `${(lrcFile.file.size / 1024).toFixed(1)} KB · ${lrcFile.lineCount} 行 · 已读取，尚未应用`;
    }
    const track = store.state?.nowPlaying?.track;
    const hasNow = Boolean(track);
    setText(lrcApplyLabel, hasNow ? '应用到当前曲目' : '载入舞台播放');
    if (lrcFile) {
      lrcNote.textContent = hasNow
        ? `将覆盖当前曲目《${track.title || '未知曲目'}》的歌词（仅本次运行有效，不会改写 LRC 文件）。`
        : '当前没有播放中的曲目，将用 LRC 元数据 / 文件名载入舞台并开始播放。';
    } else {
      lrcNote.textContent = hasNow
        ? `当前曲目：《${track.title || '未知曲目'}》 · 上传后会覆盖其歌词。`
        : '当前没有播放中的曲目；上传后会直接载入舞台播放。';
    }
  }

  lrcChoose.addEventListener('click', () => lrcInput.click());
  lrcInput.addEventListener('change', () => {
    const file = lrcInput.files?.[0];
    if (file) pickLrcFile(file);
    lrcInput.value = '';
  });
  lrcRemove.addEventListener('click', () => {
    if (lrcBusy) return;
    lrcFile = null;
    updateLrcUI();
  });
  lrcApplyBtn.addEventListener('click', async () => {
    if (!lrcFile || lrcBusy) return;
    lrcBusy = true;
    lrcApplyBtn.classList.add('is-loading');
    lrcApplyBtn.disabled = true;
    lrcApplyBtn.setAttribute('aria-busy', 'true');
    const hadTrack = hasTrack();
    const current = { ...lrcFile };
    try {
      const res = await api('/api/lyrics/local', {
        method: 'POST',
        body: { lrc: current.text, filename: current.file.name, applyTo: 'auto' },
        timeout: 60000,
      });
      if (res?.state) applyState(res.state);
      toast(hadTrack
        ? `本地歌词已应用到当前曲目 · ${current.file.name}`
        : `已用本地 LRC 载入舞台并开始播放 · ${current.file.name}`, 'success', { duration: 3600 });
      lrcFile = null;
    } catch (err) {
      toast(errorMessage(err, '应用本地歌词失败，请检查 LRC 格式。'), 'error');
    } finally {
      lrcBusy = false;
      lrcApplyBtn.classList.remove('is-loading');
      lrcApplyBtn.removeAttribute('aria-busy');
      updateLrcUI();
    }
  });

  // drag & drop on the local LRC panel
  let lrcDrag = 0;
  lrcPanel.addEventListener('dragenter', (event) => {
    if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
    event.preventDefault(); lrcDrag += 1; lrcPanel.classList.add('is-dragover');
  });
  lrcPanel.addEventListener('dragover', (event) => {
    if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  lrcPanel.addEventListener('dragleave', () => { lrcDrag = Math.max(0, lrcDrag - 1); if (!lrcDrag) lrcPanel.classList.remove('is-dragover'); });
  lrcPanel.addEventListener('drop', (event) => {
    if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
    event.preventDefault();
    lrcDrag = 0;
    lrcPanel.classList.remove('is-dragover');
    const file = event.dataTransfer?.files?.[0];
    if (file) pickLrcFile(file);
  });

  /* ================================================================ external */

  function ingestBase() {
    const overlay = store.boot?.app?.overlayUrl || `${location.origin}/overlay`;
    return overlay.replace(/\/overlay\/?$/, '');
  }

  function curlSnippets() {
    const url = `${ingestBase()}/api/ingest`;
    const bashBody = '{"title":"晴天","artist":"周杰伦","album":"叶惠美","durationMs":269000,"positionMs":0,"status":"playing","activate":true}';
    const bash = `curl -X POST "${url}" \\\n  -H "Content-Type: application/json" \\\n  -d '${bashBody}'`;
    const ps = `$body = @{\n  title         = '晴天'\n  artist        = '周杰伦'\n  album         = '叶惠美'\n  durationMs    = 269000\n  positionMs    = 0\n  status        = 'playing'\n  activate      = $true\n} | ConvertTo-Json\n\nInvoke-RestMethod -Method Post -Uri '${url}' \`\n  -ContentType 'application/json' -Body $body`;
    const cmdBody = bashBody.replace(/"/g, '\\"');
    const cmd = `curl -X POST "${url}" ^\n  -H "Content-Type: application/json" ^\n  -d "${cmdBody}"`;
    return {
      bash: { label: 'Bash', code: bash },
      powershell: { label: 'PowerShell', code: ps },
      cmd: { label: 'CMD', code: cmd },
    };
  }

  const externalTabsRefs = new Map();
  ['bash', 'powershell', 'cmd'].forEach((key) => {
    const snippet = curlSnippets()[key];
    const tab = el('button', { class: cx('tab-btn', key === externalTab && 'is-active'), type: 'button', role: 'tab', 'aria-selected': key === externalTab ? 'true' : 'false' }, snippet.label);
    tab.addEventListener('click', () => {
      externalTab = key;
      paintExternalCode();
    });
    externalTabsRefs.set(key, tab);
    externalTabs.append(tab);
  });

  function paintExternalCode() {
    const snippets = curlSnippets();
    for (const [key, tab] of externalTabsRefs) {
      const active = key === externalTab;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    externalPre.firstElementChild.textContent = snippets[externalTab].code;
  }
  externalCopyBtn.addEventListener('click', () => {
    const snippets = curlSnippets();
    copyText(snippets[externalTab].code, { successMessage: `已复制 ${snippets[externalTab].label} 推流示例`, silent: true }).then((ok) => {
      if (ok) {
        externalCopyBtn.classList.add('is-copied');
        const label = externalCopyBtn.querySelector('.btn__label');
        if (label) { label.textContent = '已复制'; window.setTimeout(() => { if (label.isConnected) label.textContent = '复制'; externalCopyBtn.classList.remove('is-copied'); }, 1500); }
        toast(`已复制 ${snippets[externalTab].label} 推流示例`, 'success', { duration: 2400 });
      } else {
        toast('复制失败，请手动选中示例文本复制。', 'error');
      }
    });
  });

  function renderExternal(state) {
    const ext = state.sources?.external || {};
    const sig = JSON.stringify({ a: Boolean(ext.active), t: ext.lastIngestAt || null, title: ext.title || null, m: state.sourceMode, mode: state.nowPlaying?.status || '' });
    if (sig === lastExternalSig) return;
    lastExternalSig = sig;
    const active = Boolean(ext.active) && state.sourceMode === 'external';
    externalBadge.className = cx('chip chip--sm', active ? 'chip--lime' : 'chip--ghost');
    clear(externalBadge);
    append(externalBadge, [active ? el('i', { class: 'dot' }) : null, active ? '推流中' : (state.sourceMode === 'external' ? '等待推流' : '未激活')]);
    clear(externalStat);
    append(externalStat, [
      el('div', { class: 'external-stat__row' },
        el('span', {}, '推流状态'),
        el('b', { class: active ? 'text-lime' : '' }, active ? '正在接收' : (state.sourceMode === 'external' ? '等待第一条推流' : '未在外部推流模式')),
      ),
      el('div', { class: 'external-stat__row' },
        el('span', {}, '最近一次推流'),
        el('b', { class: 'mono' }, ext.lastIngestAt ? fmtRelative(ext.lastIngestAt) : '尚未收到'),
      ),
      el('div', { class: 'external-stat__row' },
        el('span', {}, '当前推流曲目'),
        el('b', { title: ext.title || '' }, ext.title || '—'),
      ),
      el('div', { class: 'external-stat__row' },
        el('span', {}, '接收地址'),
        el('b', { class: 'mono', title: `${ingestBase()}/api/ingest` }, 'POST /api/ingest'),
      ),
    ]);
  }

  /* ================================================================ state sync */

  function renderAll(state) {
    if (!state) return;
    syncMode(state);
    renderSmtc(state);
    renderLyricState(state);
    syncDemos(state);
    updateLrcUI();
    renderExternal(state);
    syncSearchActions();
    syncSearchControls();
    if (searchState.searched === false) renderSearchResults();
  }

  function onBootstrapSync() {
    buildProviderOptions();
    buildDemos();
    paintExternalCode();
    updateLrcUI();
    if (store.state) renderAll(store.state);
  }

  on('state', ({ state }) => {
    if (state) renderAll(state);
  });

  on('bootstrap', () => {
    onBootstrapSync();
  });

  /* ================================================================ lifecycle */

  function consumeNavIntent() {
    const intent = navIntent.sourcesQuery;
    if (intent) {
      navIntent.sourcesQuery = null;
      searchInput.value = intent.q || '';
      searchClearBtn.hidden = !searchInput.value;
      if (intent.q) {
        runSearch(intent.q, { force: true });
        window.setTimeout(() => {
          searchPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 60);
      }
    }
  }

  function activate() {
    onBootstrapSync();
    consumeNavIntent();
  }

  function deactivate() {
    clearTimeout(searchTimer);
    if (searchAbort) { try { searchAbort.abort(); } catch { /* ignore */ } }
    searchAbort = null;
    searchSeq += 1;
    if (searchState.loading) {
      searchState = { ...searchState, loading: false };
      syncSearchControls();
    }
  }

  buildProviderOptions();
  buildDemos();
  paintExternalCode();
  renderAll(store.state || { sourceMode: sourceMode(), nowPlaying: {}, lyrics: {}, sources: {} });
  updateLrcUI();

  return { root, activate, deactivate };
}

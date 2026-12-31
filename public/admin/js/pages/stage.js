/* 01 · Stage — live director console */

import {
  store, on, api, errorMessage, activeSkin, navigate, navIntent, applyState,
  extrapolatePosition, activeLineIndex, serverNow,
} from '../core.js';
import {
  el, icon, cx, btn, coverEl, fmtTime, fmtMsSigned, toast, withBusy, copyButton,
  setText, setClass, setHidden, clear, append, paintRange, slabel, hardenIframe,
} from '../ui.js';

export function createStageView() {
  const root = el('section', { class: 'view view--stage', 'aria-label': '舞台' });

  let active = false;
  let tickTimer = null;
  let demoEntries = [];
  let demoBuildSig = '';
  let lastTrackSig = '';
  let lastTagsSig = '';
  let lastEmptySig = '';
  let lastLyricSig = '';
  let lastMetaSig = '';
  let lastNpStatusSig = '';
  let lastPlayIcon = '';
  let seekOverrideMs = null;
  let seekTarget = null;
  let seekTimer = null;
  let seekInFlight = false;
  let lyricLineFill = null;
  let lyricLineNo = null;
  let lyricLinePct = null;

  /* ------------------------------------------------------------------ head */

  const copyOssBtn = copyButton(
    () => store.boot?.app?.overlayUrl || `${location.origin}/overlay`,
    {
      label: '复制 OBS 地址',
      iconName: 'copy',
      className: 'btn btn--primary',
      ariaLabel: '复制 OBS 浏览器源地址',
      successMessage: '已复制 OBS 浏览器源地址',
    },
  );

  function goSearchLyrics() {
    const track = store.state?.nowPlaying?.track;
    const lyrics = store.state?.lyrics;
    const bits = track
      ? [track.title, track.artist].filter(Boolean).join(' ')
      : [lyrics?.title, lyrics?.artist].filter(Boolean).join(' ');
    navIntent.sourcesQuery = bits ? { q: bits, auto: true } : null;
    navigate('#/sources');
  }

  const head = el('header', { class: 'page-head' },
    el('div', { class: 'page-head__main' },
      el('div', { class: 'eyebrow' }, 'Stage 01', el('span', { class: 'sep' }, '/'), el('span', { class: 'eyebrow__dim' }, 'Live Director')),
      el('h1', { class: 'page-title' },
        el('span', { class: 'page-title__cn' }, '舞台'),
        el('span', { class: 'page-title__en' }, 'Stage'),
      ),
      el('p', { class: 'page-lead' }, '把每一句歌词，送上舞台。实时预览、传输控制与歌词匹配状态，一屏尽在掌握。'),
    ),
    el('div', { class: 'page-head__actions' },
      copyOssBtn,
      el('a', { class: 'btn btn--ghost', href: '#/obs' }, icon('obs'), el('span', { class: 'btn__label' }, 'OBS 联动')),
      btn({ label: '搜索换词', icon: 'search', variant: 'ghost', onClick: goSearchLyrics }),
    ),
  );

  /* --------------------------------------------------------------- monitor */

  const iframe = el('iframe', {
    src: '/overlay?preview=1',
    title: '舞台实时预览（/overlay）',
    loading: 'eager',
    tabindex: '-1',
  });
  iframe.setAttribute('allowtransparency', 'true');
  hardenIframe(iframe);

  const room = el('div', { class: 'room', 'aria-hidden': 'true' },
    el('div', { class: 'room__bg' }),
    el('div', { class: 'room__beam room__beam--1' }),
    el('div', { class: 'room__beam room__beam--2' }),
    el('div', { class: 'room__beam room__beam--3' }),
    el('div', { class: 'room__beam room__beam--4' }),
    el('div', { class: 'room__floor' }),
    el('div', { class: 'room__horizon' }),
    el('div', { class: 'room__word' }, 'LIVE'),
    el('div', { class: 'room__stamp' },
      el('span', {}, 'LS / Stage 01'),
      el('i'),
      el('span', {}, 'On Air · 16:9'),
    ),
    el('div', { class: 'room__grain' }),
    el('div', { class: 'room__vignette' }),
    el('div', { class: 'room__tag' }, el('i', { class: 'dot' }), 'LyricStage Broadcast'),
  );

  const screen = el('div', { class: 'monitor__screen' }, room, iframe);

  const reloadBtn = el('button', { class: 'monitor__reload', type: 'button', title: '重载叠加预览', 'aria-label': '重载叠加预览' }, icon('refresh'));
  reloadBtn.addEventListener('click', () => {
    reloadBtn.classList.add('is-spinning');
    try {
      if (iframe.contentWindow) iframe.contentWindow.location.reload();
      else iframe.src = '/overlay?preview=1';
    } catch {
      iframe.src = '/overlay?preview=1';
    }
    window.setTimeout(() => reloadBtn.classList.remove('is-spinning'), 800);
  });

  const monitorSkinBtn = el('button', { class: 'monitor__skin', type: 'button', title: '当前皮肤 · 点击前往皮肤库' }, '—');
  monitorSkinBtn.addEventListener('click', () => navigate('#/skins'));

  /* ------------------------------------------------------------------ deck */

  const deckPlay = el('button', { class: 'deck-play', type: 'button', 'aria-label': '播放', onclick: onDeckPlay }, icon('play'));
  const deckPos = el('b', {}, '00:00');
  const deckDur = el('span', {}, '00:00');
  const deckTitle = el('span', { class: 'deck-title' }, '—');
  const deckArtist = el('span', { class: 'deck-artist' }, '');
  const deckSeek = el('input', {
    class: 'range deck-seek',
    type: 'range',
    min: '0',
    max: '1',
    step: '100',
    value: '0',
    'aria-label': '播放进度（仅点歌台模式可拖动）',
  });
  deckSeek.addEventListener('input', () => {
    const ms = Number(deckSeek.value);
    seekOverrideMs = ms;
    seekTarget = ms;
    clearTimeout(seekTimer);
    seekTimer = window.setTimeout(flushSeek, 180);
    tickPlayback();
    syncLyrics(store.state);
  });
  deckSeek.addEventListener('change', () => {
    requestSeek(Number(deckSeek.value), { immediate: true });
  });

  const deckStage = el('div', { class: 'deck-stage' },
    deckPlay,
    el('div', { class: 'deck-time', 'aria-hidden': 'true' }, deckPos, el('i', {}, '/'), deckDur),
    el('div', { class: 'deck-center' },
      el('div', { class: 'deck-titles' }, deckTitle, deckArtist),
      deckSeek,
    ),
  );

  const altPlayIconSlot = el('span', { class: 'inline-flex' }, icon('play'));
  const deckAltPlay = el('button', { class: 'btn btn--primary btn--sm deck-alt__play', type: 'button' },
    altPlayIconSlot, el('span', { class: 'btn__label' }, '播放演示'));
  deckAltPlay.addEventListener('click', (event) => playFirstDemo(event.currentTarget));

  const deckAltTitle = el('b', {}, '自动捕获正在接管舞台');
  const deckAltText = el('span', {}, '');
  const deckAlt = el('div', { class: 'deck-alt', hidden: true },
    deckAltPlay,
    el('div', { class: 'deck-alt__text' }, deckAltTitle, deckAltText),
    el('a', { class: 'deck-alt__link', href: '#/sources' }, '音源设置', icon('arrow-right')),
  );

  const monitor = el('section', { class: 'monitor panel', 'aria-label': '舞台实时预览' },
    el('div', { class: 'monitor__bar' },
      el('span', { class: 'monitor__onair' }, el('i', { class: 'dot' }), 'Program'),
      el('span', { class: 'monitor__divider', 'aria-hidden': 'true' }),
      el('span', { class: 'monitor__sub' }, '实时叠加预览'),
      el('div', { class: 'monitor__bar-right' },
        monitorSkinBtn,
        el('span', { class: 'monitor__divider', 'aria-hidden': 'true' }),
        el('span', { class: 'monitor__res' }, '16:9 · 1920 × 1080'),
        reloadBtn,
      ),
    ),
    el('div', { class: 'monitor__viewport' }, screen),
    el('div', { class: 'monitor__deck' }, deckStage, deckAlt),
  );

  /* ----------------------------------------------------------- now playing */

  const npStatusSlot = el('span', { class: 'inline-flex' });

  const npMain = el('div', { class: 'np-main' },
    el('div', { class: 'np-body' },
      el('div', { class: 'np-cover' }, el('div', { class: 'cover is-fallback' },
        el('div', { class: 'cover__fallback', 'aria-hidden': 'true' }, icon('music')),
      )),
      el('div', { class: 'np-meta' },
        el('div', { class: 'np-title' }, '—'),
        el('div', { class: 'np-artist' }),
        el('div', { class: 'np-tags' }),
      ),
    ),
    el('div', { class: 'np-progress' },
      el('div', { class: 'np-bar', 'aria-hidden': 'true' },
        el('div', { class: 'meter' }, el('i', { class: 'meter__fill', style: { transform: 'scaleX(0)' } })),
      ),
      el('div', { class: 'np-times', 'aria-hidden': 'true' },
        el('b', {}, '00:00'),
        el('span', { class: 'np-dur' }, '00:00'),
      ),
    ),
  );

  const npCoverSlot = npMain.querySelector('.np-cover');
  const npTitle = npMain.querySelector('.np-title');
  const npArtist = npMain.querySelector('.np-artist');
  const npTags = npMain.querySelector('.np-tags');
  const npProgressWrap = npMain.querySelector('.np-progress');
  const npFill = npMain.querySelector('.meter__fill');
  const npPosEl = npMain.querySelector('.np-times b');
  const npDurEl = npMain.querySelector('.np-times .np-dur');
  const npBar = npMain.querySelector('.np-bar');
  npBar.addEventListener('click', (event) => {
    if (store.state?.sourceMode !== 'stage') return;
    const np = store.state?.nowPlaying;
    const duration = durationOf(np);
    if (!np?.track || duration <= 0) return;
    const rect = npBar.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    requestSeek(ratio * duration, { immediate: true });
  });

  const npEmptyTitle = el('div', { class: 'np-empty__title' }, '等待一首歌');
  const npEmptyText = el('div', { class: 'np-empty__text' }, '开始播放后，舞台会自动亮起。');
  const npEmptyActions = el('div', { class: 'np-empty__actions' });
  const npEmpty = el('div', { class: 'np-empty' },
    el('div', { class: 'np-empty__cover', 'aria-hidden': 'true' }, icon('music')),
    el('div', { class: 'grow' }, npEmptyTitle, npEmptyText, npEmptyActions),
  );

  const npSourceText = el('span', { class: 'np-source__text' }, '—');

  const nowPlaying = el('section', { class: 'nowplaying panel', 'aria-label': '正在播放' },
    el('div', { class: 'panel-head' },
      slabel('01', 'Now Playing', '正在播放'),
      npStatusSlot,
    ),
    el('div', { class: 'np-body-wrap' }, npMain, npEmpty),
    el('div', { class: 'np-foot' },
      el('div', { class: 'np-source' }, el('span', { class: 'tag' }, 'Source'), npSourceText),
      el('a', { class: 'np-foot__link', href: '#/sources' }, '歌词与来源', icon('arrow-right')),
    ),
  );

  /* ---------------------------------------------------------------- lyrics */

  const lyricHeadChipSlot = el('span', { class: 'inline-flex' });
  const lyricView = el('div', { class: 'lyrics-view' });
  const lyricSyncChipSlot = el('span', { class: 'inline-flex' });
  const lyricMetaText = el('span', { class: 'lyrics-meta__text' }, '');
  const lyricRefreshBtn = el('button', {
    class: 'lyrics-foot-btn', type: 'button', title: '重新匹配歌词', 'aria-label': '重新匹配歌词',
    onclick: (event) => refreshLyrics(event.currentTarget),
  }, icon('refresh'));
  const lyricSearchBtn = el('button', {
    class: 'lyrics-foot-btn', type: 'button', title: '搜索歌词', 'aria-label': '搜索歌词',
    onclick: goSearchLyrics,
  }, icon('search'));

  const lyricsPanel = el('section', { class: 'lyrics-panel panel', 'aria-label': '实时歌词' },
    el('div', { class: 'panel-head' },
      slabel('02', 'Live Lyrics', '实时歌词'),
      lyricHeadChipSlot,
    ),
    el('div', { class: 'lyrics-panel__body' }, lyricView),
    el('div', { class: 'panel-foot' },
      el('div', { class: 'lyrics-meta' }, lyricSyncChipSlot, lyricMetaText),
      el('div', { class: 'lyrics-foot-actions' },
        el('button', { class: 'lyrics-foot-btn', type: 'button', title: '打开歌词搜索', 'aria-label': '打开歌词搜索', onclick: goSearchLyrics }, icon('search'), '换词'),
        lyricRefreshBtn,
      ),
    ),
  );

  /* -------------------------------------------------------------- demo reel */

  const demoGrid = el('div', { class: 'demo-grid' });
  const demoHint = el('span', { class: 'demo-head__hint' }, icon('clock'), '点歌台 · 虚拟时钟驱动，无需真实播放器');
  const demoSection = el('section', { class: 'demo-section', 'aria-label': '演示曲目' },
    el('div', { class: 'demo-head' },
      slabel('03', 'Demo Reel', '演示曲目'),
      demoHint,
    ),
    demoGrid,
  );

  const gridWrap = el('div', { class: 'stage-grid' },
    el('div', { class: 'stage-main' }, monitor),
    el('aside', { class: 'stage-side' }, nowPlaying, lyricsPanel),
  );

  append(root, [head, gridWrap, demoSection]);

  /* ================================================================ actions */

  function durationOf(np) {
    if (!np) return 0;
    if (Number.isFinite(np.track?.durationMs) && np.track.durationMs > 0) return np.track.durationMs;
    return Number.isFinite(np.durationMs) && np.durationMs > 0 ? np.durationMs : 0;
  }

  function stagePlayBody() {
    const st = store.state?.sources?.stage;
    if (st?.demoId) return { demo: st.demoId };
    if (st?.provider && st?.id) return { provider: st.provider, id: st.id };
    return {};
  }

  async function playDemoCard(demo, card) {
    if (card.classList.contains('is-loading')) return;
    const prevMode = store.state?.sourceMode || store.boot?.config?.sourceMode || 'auto';
    card.classList.add('is-loading');
    card.disabled = true;
    try {
      const res = await api('/api/stage/play', { method: 'POST', body: { demo: demo.id } });
      if (res?.state) applyState(res.state);
      if (prevMode !== 'stage') {
        toast(`已切到点歌台 · 正在播放《${res?.state?.nowPlaying?.track?.title || demo.title}》`, 'success', { duration: 3000 });
      }
    } catch (err) {
      toast(errorMessage(err, '播放失败，请稍后重试。'), 'error');
    } finally {
      card.classList.remove('is-loading');
      card.disabled = false;
      syncDemoCards(store.state);
    }
  }

  async function onDemoClick(demo, card) {
    const mode = store.state?.sourceMode;
    const st = store.state?.sources?.stage;
    const np = store.state?.nowPlaying;
    const isActive = mode === 'stage' && st?.demoId === demo.id;
    if (isActive && (np?.status === 'playing' || np?.status === 'paused')) {
      if (card.classList.contains('is-loading')) return;
      card.classList.add('is-loading');
      card.disabled = true;
      try {
        const res = await api('/api/stage/toggle', { method: 'POST', body: {} });
        if (res?.state) applyState(res.state);
      } catch (err) {
        toast(errorMessage(err, '播放控制失败'), 'error');
      } finally {
        card.classList.remove('is-loading');
        card.disabled = false;
        syncDemoCards(store.state);
      }
      return;
    }
    await playDemoCard(demo, card);
  }

  async function playFirstDemo(button) {
    const demo = store.boot?.demos?.[0];
    const prevMode = store.state?.sourceMode || 'auto';
    await withBusy(button, async () => {
      try {
        const res = await api('/api/stage/play', { method: 'POST', body: demo ? { demo: demo.id } : {} });
        if (res?.state) applyState(res.state);
        if (prevMode !== 'stage') {
          toast(`已切到点歌台 · 正在播放《${res?.state?.nowPlaying?.track?.title || demo?.title || '演示曲目'}》`, 'success', { duration: 3200 });
        }
      } catch (err) {
        toast(errorMessage(err, '播放失败，请稍后重试。'), 'error');
      }
    });
  }

  async function onDeckPlay() {
    if (deckPlay.classList.contains('is-loading')) return;
    const np = store.state?.nowPlaying;
    if (!np) return;
    deckPlay.classList.add('is-loading');
    deckPlay.disabled = true;
    try {
      let res;
      if (np.status === 'playing' || np.status === 'paused') {
        res = await api('/api/stage/toggle', { method: 'POST', body: {} });
      } else {
        res = await api('/api/stage/play', { method: 'POST', body: stagePlayBody() });
      }
      if (res?.state) applyState(res.state);
    } catch (err) {
      toast(errorMessage(err, '播放控制失败，请稍后重试。'), 'error');
    } finally {
      deckPlay.classList.remove('is-loading');
      deckPlay.disabled = false;
    }
  }

  function requestSeek(ms, { immediate = false } = {}) {
    const np = store.state?.nowPlaying;
    if (!np || store.state?.sourceMode !== 'stage') return;
    const duration = durationOf(np);
    const clamped = Math.max(0, Math.min(duration > 0 ? duration : ms, ms));
    seekOverrideMs = clamped;
    seekTarget = clamped;
    clearTimeout(seekTimer);
    if (immediate) flushSeek();
    else seekTimer = window.setTimeout(flushSeek, 160);
    tickPlayback();
    syncLyrics(store.state);
  }

  async function flushSeek() {
    if (seekInFlight || seekTarget == null) return;
    if (store.state?.sourceMode !== 'stage') { seekTarget = null; seekOverrideMs = null; return; }
    seekInFlight = true;
    const target = seekTarget;
    seekTarget = null;
    try {
      const res = await api('/api/stage/seek', { method: 'POST', body: { positionMs: Math.round(target) } });
      if (res?.state) applyState(res.state);
    } catch (err) {
      toast(errorMessage(err, '调整播放进度失败'), 'error');
    } finally {
      seekInFlight = false;
      if (seekTarget != null) {
        flushSeek();
      } else {
        seekOverrideMs = null;
      }
    }
  }

  async function refreshLyrics(button) {
    const run = async () => {
      try {
        const res = await api('/api/lyrics/refresh', { method: 'POST', body: { force: true } });
        if (res?.state) applyState(res.state);
        const ly = res?.state?.lyrics;
        if (!res?.state?.nowPlaying?.track) {
          toast('当前没有正在播放的曲目，无法匹配歌词。', 'info');
        } else if (ly?.status === 'ready') {
          toast('歌词已重新匹配', 'success', { duration: 2600 });
        } else if (ly?.status === 'missing') {
          toast('已重新匹配，但仍未找到歌词。可以试试手动搜索或上传 LRC。', 'info', { duration: 4500 });
        } else if (ly?.status === 'error') {
          toast(ly.error || '歌词匹配失败，请稍后重试。', 'error');
        } else if (ly?.status === 'loading') {
          toast('正在重新匹配歌词…', 'info', { duration: 2200 });
        }
      } catch (err) {
        toast(errorMessage(err, '重新匹配歌词失败'), 'error');
      }
    };
    if (button) await withBusy(button, run); else await run();
  }

  /* ============================================================== renderers */

  function buildDemos(demos) {
    const list = Array.isArray(demos) ? demos : [];
    const sig = JSON.stringify(list.map((d) => [d.id, d.title, d.artist, d.coverUrl, d.durationMs]));
    if (sig === demoBuildSig) return;
    demoBuildSig = sig;
    clear(demoGrid);
    demoEntries = [];
    if (!list.length) {
      demoGrid.append(el('div', { class: 'empty empty--sm', style: { gridColumn: '1 / -1' } },
        el('div', { class: 'empty__icon' }, icon('music')),
        el('div', { class: 'empty__title' }, '还没有演示曲目'),
        el('div', { class: 'empty__text' }, '演示曲目由 bootstrap.demos 提供，添加后会自动出现在这里。'),
      ));
      return;
    }
    list.forEach((demo, index) => {
      const playSlot = el('span', { class: 'demo-card__play', 'aria-hidden': 'true' }, icon('play'));
      const eq = el('span', { class: 'demo-card__eq', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'), el('i'));
      let card;
      card = el('button', {
        class: 'demo-card',
        type: 'button',
        'data-demo-id': demo.id,
        'aria-label': `播放演示曲目《${demo.title}》`,
        'aria-pressed': 'false',
        onclick: () => onDemoClick(demo, card),
      },
        el('span', { class: 'demo-card__idx' }, `D${String(index + 1).padStart(2, '0')}`),
        el('span', { class: 'demo-card__cover' },
          coverEl({ url: demo.coverUrl, alt: `${demo.title} 封面`, size: 54, radius: 9, iconName: 'music' }),
        ),
        el('span', { class: 'demo-card__meta' },
          el('span', { class: 'demo-card__title' }, demo.title || '未命名曲目'),
          el('span', { class: 'demo-card__artist' }, demo.artist || '未知歌手'),
          demo.description ? el('span', { class: 'demo-card__desc' }, demo.description) : null,
        ),
        el('span', { class: 'demo-card__side' },
          el('span', { class: 'demo-card__dur' }, fmtTime(demo.durationMs)),
          eq,
          playSlot,
        ),
      );
      demoEntries.push({ id: demo.id, title: demo.title || '演示曲目', card, playSlot, iconName: 'play' });
      demoGrid.append(card);
    });
    syncDemoCards(store.state);
  }

  function syncDemoCards(state) {
    if (!state) return;
    const mode = state.sourceMode;
    const st = state.sources?.stage || {};
    const np = state.nowPlaying || {};
    for (const entry of demoEntries) {
      const isActive = mode === 'stage' && st.demoId === entry.id;
      const isPlaying = isActive && np.status === 'playing';
      entry.card.classList.toggle('is-active', isActive);
      entry.card.classList.toggle('is-playing', isPlaying);
      entry.card.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      const wantIcon = isPlaying ? 'pause' : 'play';
      if (entry.iconName !== wantIcon) {
        entry.iconName = wantIcon;
        clear(entry.playSlot);
        append(entry.playSlot, icon(wantIcon));
      }
      const label = isActive
        ? (isPlaying ? `暂停演示曲目《${entry.title}》` : `继续播放演示曲目《${entry.title}》`)
        : `播放演示曲目《${entry.title}》`;
      if (entry.card.getAttribute('aria-label') !== label) entry.card.setAttribute('aria-label', label);
    }
  }

  function updateSkinChip() {
    const skin = activeSkin();
    const name = skin?.name || skin?.id || '未选择皮肤';
    setText(monitorSkinBtn, name);
    monitorSkinBtn.title = `当前皮肤：${name}${skin?.version ? ` v${skin.version}` : ''} · 点击前往皮肤库`;
  }

  function sourceTextFor(state) {
    const mode = state.sourceMode || 'auto';
    const track = state.nowPlaying?.track;
    const st = state.sources?.stage || {};
    if (mode === 'auto') {
      if (!track) return 'SMTC · 等待会话';
      const fallback = state.nowPlaying?.positionSource === 'window' || state.sources?.smtc?.fallbackActive === true;
      return fallback ? `窗口兜底 · ${track.appName || '播放器'}` : `SMTC · ${track.appName || '系统媒体'}`;
    }
    if (mode === 'stage') {
      if (st.demoId) return '点歌台 · 演示曲目';
      if (st.provider) return '点歌台 · 搜索试听';
      return '点歌台 · 虚拟播放器';
    }
    return track ? '外部推流 · /api/ingest' : '外部推流 · 等待推送';
  }

  function sourceChip(state) {
    const mode = state.sourceMode || 'auto';
    const track = state.nowPlaying?.track;
    if (mode === 'auto') {
      const fallback = state.nowPlaying?.positionSource === 'window' || state.sources?.smtc?.fallbackActive === true;
      if (fallback && track) {
        return el('span', {
          class: 'chip chip--sm chip--amber',
          title: '检测到播放器窗口但未开启 SMTC：通过窗口标题识别曲目，进度为估算。在网易云「设置 → 系统 → 开启 SMTC」并重启客户端后进度才会精确。',
        }, icon('window'), `窗口兜底 · ${track.appName || '播放器'}`);
      }
      return el('span', { class: 'chip chip--sm', title: '系统媒体会话（SMTC）自动捕获' },
        icon('radio'), track?.appName ? `SMTC · ${track.appName}` : 'SMTC 自动捕获');
    }
    if (mode === 'stage') {
      const st = state.sources?.stage || {};
      return el('span', { class: 'chip chip--sm', title: '点歌台 / 演示播放器' },
        icon('stage'), st.demoId ? '点歌台 · 演示' : (st.provider ? '点歌台 · 试听' : '点歌台'));
    }
    return el('span', { class: 'chip chip--sm', title: '外部推流 /api/ingest' }, icon('bolt'), '外部推流');
  }

  function lyricChip(state) {
    const ly = state.lyrics || {};
    const name = ly.providerName || ly.provider || '';
    switch (ly.status) {
      case 'ready': {
        if (ly.instrumental) return el('span', { class: 'chip chip--sm chip--lime', title: '纯音乐' }, icon('music'), '纯音乐');
        const text = `${ly.locked ? '已锁定' : '已匹配'}${name ? ` · ${name}` : ''}`;
        return el('span', { class: 'chip chip--sm chip--lime', title: ly.locked ? '当前曲目歌词已手动锁定' : '歌词自动匹配成功' },
          icon(ly.locked ? 'lock' : 'check'), text);
      }
      case 'loading':
        return el('span', { class: 'chip chip--sm chip--amber' }, icon('refresh', 'spin'), '歌词匹配中…');
      case 'missing':
        return el('span', { class: 'chip chip--sm chip--amber', title: '没有找到匹配的歌词' }, icon('search'), '未找到歌词');
      case 'error':
        return el('span', { class: 'chip chip--sm chip--coral', title: ly.error || '歌词匹配出错' }, icon('alert'), '歌词匹配失败');
      default:
        return el('span', { class: 'chip chip--sm chip--ghost' }, icon('music'), '尚无歌词');
    }
  }

  function emptyCopy(mode, state) {
    const smtc = state?.sources?.smtc;
    if (mode === 'stage') {
      return {
        title: '舞台正在等一首歌',
        text: '从下方演示曲目里点一首，或去音源页搜索歌曲试听。',
        primary: { label: '播放演示', icon: 'play', onClick: (e) => playFirstDemo(e.currentTarget) },
        secondary: { label: '搜索歌曲', icon: 'search', onClick: goSearchLyrics },
      };
    }
    if (mode === 'external') {
      return {
        title: '等待外部推流',
        text: '向 POST /api/ingest 推送曲目与歌词后，舞台会立即亮起。',
        primary: { label: '播放演示', icon: 'play', onClick: (e) => playFirstDemo(e.currentTarget) },
        secondary: { label: '查看推流示例', icon: 'bolt', onClick: () => navigate('#/sources') },
      };
    }
    const smtcDown = smtc && smtc.available === false;
    return {
      title: '等待自动捕获一首歌',
      text: smtcDown
        ? '尚未发现可用的系统媒体会话。仍可打开播放器试试，或切换到点歌台 / 外部推流。'
        : '在网易云音乐、QQ 音乐等播放器中开始播放，舞台会自动识别曲目并同步歌词。',
      primary: { label: '播放演示', icon: 'play', onClick: (e) => playFirstDemo(e.currentTarget) },
      secondary: { label: '音源设置', icon: 'sources', onClick: () => navigate('#/sources') },
    };
  }

  function updateNowPlaying(state) {
    const np = state.nowPlaying || {};
    const track = np.track || null;
    const mode = state.sourceMode || 'auto';
    const lyrics = state.lyrics || {};
    const duration = durationOf(np);
    const hasTrack = Boolean(track);
    const isStage = mode === 'stage';

    const trackSig = track ? `${track.key || ''}|${track.title || ''}|${track.artist || ''}|${track.album || ''}|${track.albumArt || ''}` : 'none';
    if (trackSig !== lastTrackSig) {
      lastTrackSig = trackSig;
      clear(npCoverSlot);
      if (track) {
        npCoverSlot.append(coverEl({
          url: track.albumArt || '', alt: `${track.title || '曲目'} 封面`, size: 78, radius: 12, iconName: 'music',
        }));
        setText(npTitle, track.title || '未知曲目');
        clear(npArtist);
        append(npArtist, [
          el('span', {}, track.artist || '未知歌手'),
          track.album ? el('i', {}, '·') : null,
          track.album ? el('span', { class: 'np-album', title: track.album }, track.album) : null,
        ]);
      }
    }

    setHidden(npMain, !hasTrack);
    setHidden(npEmpty, hasTrack);

    if (!hasTrack) {
      const smtc = state.sources?.smtc;
      const emptySig = `${mode}|${smtc?.available}|${smtc?.status}|${state.sources?.stage?.playing}`;
      if (emptySig !== lastEmptySig) {
        lastEmptySig = emptySig;
        const copy = emptyCopy(mode, state);
        setText(npEmptyTitle, copy.title);
        setText(npEmptyText, copy.text);
        clear(npEmptyActions);
        append(npEmptyActions, [
          btn({ label: copy.primary.label, icon: copy.primary.icon, variant: 'primary', size: 'sm', onClick: copy.primary.onClick }),
          btn({ label: copy.secondary.label, icon: copy.secondary.icon, variant: 'ghost', size: 'sm', onClick: copy.secondary.onClick }),
        ]);
      }
    } else {
      lastEmptySig = '';
      const tagsSig = `${mode}|${track?.appName || ''}|${state.sources?.stage?.demoId || ''}|${state.sources?.stage?.provider || ''}|${lyrics.status}|${lyrics.provider || ''}|${lyrics.providerName || ''}|${lyrics.locked}|${lyrics.instrumental}|${lyrics.offsetMs}|${np.status}|${np.positionSource || ''}|${state.sources?.smtc?.fallbackActive === true}`;
      if (tagsSig !== lastTagsSig) {
        lastTagsSig = tagsSig;
        clear(npTags);
        append(npTags, [sourceChip(state), lyricChip(state)]);
        const offset = Number.isFinite(lyrics.offsetMs) ? lyrics.offsetMs : (store.boot?.config?.lyricOffsetMs || 0);
        if (offset !== 0) {
          append(npTags, el('span', { class: 'chip chip--sm chip--mono chip--ghost', title: '歌词同步偏移（正值 = 歌词延后）' }, fmtMsSigned(offset)));
        }
      }
    }

    const statusSig = `${hasTrack}|${np.status}`;
    if (statusSig !== lastNpStatusSig) {
      lastNpStatusSig = statusSig;
      clear(npStatusSlot);
      let label = '待播放';
      let variant = 'chip--ghost';
      let dot = 'dot--muted';
      if (hasTrack) {
        if (np.status === 'playing') { label = '播放中'; variant = 'chip--lime'; dot = ''; }
        else if (np.status === 'paused') { label = '已暂停'; variant = 'chip--amber'; dot = 'dot--amber'; }
        else { label = '已停止'; variant = 'chip--ghost'; dot = 'dot--muted'; }
      }
      npStatusSlot.append(el('span', { class: cx('chip chip--sm', variant) }, el('i', { class: cx('dot', dot) }), label));
    }

    npProgressWrap.classList.toggle('is-seekable', isStage && hasTrack && duration > 0);
    setText(npSourceText, sourceTextFor(state));

    // Deck mode + alt copy
    setHidden(deckStage, !isStage);
    setHidden(deckAlt, isStage);
    if (!isStage) {
      if (mode === 'external') {
        setText(deckAltTitle, '外部推流等待信号');
        setText(deckAltText, '通过 POST /api/ingest 推送曲目与进度，歌词与舞台会立即响应。');
      } else {
        setText(deckAltTitle, '自动捕获正在接管舞台');
        const fallback = state.nowPlaying?.positionSource === 'window' || state.sources?.smtc?.fallbackActive === true;
        setText(deckAltText, fallback
          ? '当前通过窗口标题兜底识别曲目，进度为估算；在网易云「设置 → 系统 → 开启 SMTC」并重启客户端后进度才会精确。'
          : '在播放器里切歌、暂停或拖动进度，舞台会实时跟随。想临时试听，可以点「播放演示」。');
      }
    }

    // Deck controls
    const max = duration > 0 ? duration : 1;
    if (Number(deckSeek.max) !== max) deckSeek.max = String(max);
    deckSeek.disabled = !(isStage && hasTrack && duration > 0);
    setText(deckTitle, track?.title || (isStage ? '等待点歌' : '—'));
    setText(deckArtist, track?.artist ? `— ${track.artist}` : '');

    const wantIcon = isStage && hasTrack && np.status === 'playing' ? 'pause' : 'play';
    if (wantIcon !== lastPlayIcon) {
      lastPlayIcon = wantIcon;
      clear(deckPlay);
      append(deckPlay, icon(wantIcon));
    }
    deckPlay.setAttribute('aria-label', wantIcon === 'pause' ? '暂停播放' : (isStage ? '播放' : '播放演示'));
    deckPlay.title = wantIcon === 'pause' ? '暂停（点歌台）' : '播放（点歌台）';
    deckPlay.disabled = false;

    tickPlayback();
  }

  function updateLyricMeta(state) {
    const lyrics = state.lyrics || {};
    const hasTrack = Boolean(state.nowPlaying?.track);
    const metaSig = `${hasTrack}|${lyrics.status}|${lyrics.provider}|${lyrics.providerName}|${lyrics.locked}|${lyrics.synced}|${lyrics.instrumental}|${lyrics.offsetMs}|${lyrics.error || ''}|${(lyrics.attempts || []).map((a) => `${a.provider}:${a.ok}`).join(',')}`;
    if (metaSig === lastMetaSig) return;
    lastMetaSig = metaSig;

    clear(lyricHeadChipSlot);
    clear(lyricSyncChipSlot);

    let headText = '待匹配';
    let headClass = 'chip--ghost';
    let syncText = '未加载';
    let syncClass = 'chip--ghost';
    let metaText = '';

    switch (lyrics.status) {
      case 'ready': {
        headText = lyrics.providerName || lyrics.provider || '歌词已就绪';
        headClass = 'chip--lime';
        if (lyrics.instrumental) { syncText = '纯音乐'; syncClass = 'chip--lime'; metaText = lyrics.providerName || '纯音乐，请欣赏'; }
        else if (lyrics.synced) {
          syncText = '已同步';
          syncClass = 'chip--lime';
          metaText = [lyrics.providerName || lyrics.provider || '歌词源', lyrics.locked ? '已手动锁定' : '自动匹配'].filter(Boolean).join(' · ');
        } else {
          syncText = '无时间轴';
          syncClass = 'chip--amber';
          metaText = [lyrics.providerName || lyrics.provider || '歌词源', '纯文本歌词'].filter(Boolean).join(' · ');
        }
        if (Number.isFinite(lyrics.offsetMs) && lyrics.offsetMs !== 0) metaText += ` · 偏移 ${fmtMsSigned(lyrics.offsetMs)}`;
        if (lyrics.locked) metaText += ' · 已锁定';
        break;
      }
      case 'loading':
        headText = '匹配中'; headClass = 'chip--amber';
        syncText = '匹配中'; syncClass = 'chip--amber';
        metaText = hasTrack ? '正在查询可用歌词来源…' : '等待播放歌曲';
        break;
      case 'missing':
        headText = '未找到'; headClass = 'chip--amber';
        syncText = '未找到'; syncClass = 'chip--amber';
        metaText = '没有匹配到这首歌的歌词';
        break;
      case 'error':
        headText = '匹配失败'; headClass = 'chip--coral';
        syncText = '出错'; syncClass = 'chip--coral';
        metaText = lyrics.error || '歌词来源暂时不可用';
        break;
      default:
        headText = '待匹配'; headClass = 'chip--ghost';
        syncText = '未加载'; syncClass = 'chip--ghost';
        metaText = hasTrack ? '播放开始后自动匹配歌词' : '还没有正在播放的曲目';
    }

    append(lyricHeadChipSlot, el('span', { class: cx('chip chip--sm', headClass) }, headText));
    append(lyricSyncChipSlot, el('span', { class: cx('chip chip--sm', syncClass) }, syncText));
    setText(lyricMetaText, metaText);
    lyricMetaText.title = metaText;
    lyricRefreshBtn.disabled = !hasTrack || lyrics.status === 'loading';
    lyricRefreshBtn.style.opacity = lyricRefreshBtn.disabled ? '0.4' : '';
  }

  function lyricDisplay(state) {
    const np = state.nowPlaying || {};
    const track = np.track || null;
    const lyric = state.lyrics || {};
    const mode = state.sourceMode || 'auto';
    const hasTrack = Boolean(track);

    if (!hasTrack) {
      const smtc = state.sources?.smtc;
      return {
        kind: 'empty',
        sig: `empty|${mode}|${smtc?.available}|${smtc?.status}`,
        title: mode === 'external' ? '等待外部推流' : (mode === 'stage' ? '等待点歌' : '等待播放歌曲'),
        text: mode === 'external'
          ? '推流内容到达后，歌词会在这里逐句亮起。'
          : (mode === 'stage' ? '点一首演示曲目或搜索试听，歌词会自动匹配。' : '识别到播放中的曲目后，歌词会在这里逐句亮起。'),
        iconName: mode === 'external' ? 'bolt' : 'music',
      };
    }

    if (lyric.status === 'loading') {
      return { kind: 'loading', sig: `loading|${lyric.title || ''}`, title: '正在匹配歌词…', text: '已向可用歌词源发起查询，稍等片刻。' };
    }
    if (lyric.status === 'error') {
      return {
        kind: 'error',
        sig: `error|${lyric.error || ''}`,
        title: '歌词匹配出了点问题',
        text: lyric.error || '请检查网络连接，或稍后重试。',
        actions: [{ label: '重新匹配', icon: 'refresh', variant: 'outline', onClick: refreshLyrics }],
      };
    }
    if (lyric.status === 'missing') {
      return {
        kind: 'missing',
        sig: 'missing',
        title: '没有找到同步歌词',
        text: '可以手动搜索歌词并锁定来源，或上传本地 .lrc 文件。',
        iconName: 'search',
        actions: [
          { label: '搜索歌词', icon: 'search', variant: 'primary', onClick: goSearchLyrics },
          { label: '重新匹配', icon: 'refresh', variant: 'ghost', onClick: refreshLyrics },
        ],
      };
    }
    if (lyric.status !== 'ready') {
      return {
        kind: 'empty',
        sig: `idle|${mode}|${lyric.status}`,
        title: '歌词尚未开始',
        text: '播放开始后会自动匹配歌词；也可以去音源页手动搜索。',
        iconName: 'music',
        actions: [{ label: '搜索歌词', icon: 'search', variant: 'ghost', onClick: goSearchLyrics }],
      };
    }

    const lines = Array.isArray(lyric.lines) ? lyric.lines : [];
    const offset = Number.isFinite(lyric.offsetMs) ? lyric.offsetMs : (store.boot?.config?.lyricOffsetMs || 0);

    if (lyric.instrumental || lines.length === 0) {
      return {
        kind: 'instrumental',
        sig: `instrumental|${lyric.providerName || ''}`,
        title: '纯音乐，请欣赏',
        text: `${lyric.providerName || lyric.provider || '歌词源'} · 这首歌没有需要滚动的歌词。`,
        iconName: 'music',
      };
    }

    if (lyric.synced) {
      const pos = positionFor(state);
      const effective = pos - offset;
      const idx = activeLineIndex(lines, effective);
      const current = idx >= 0 ? lines[idx] : null;
      const next = idx + 1 < lines.length ? lines[idx + 1] : null;
      const prev = idx > 0 ? lines[idx - 1] : null;
      const currentText = idx < 0 ? '♪ 前奏' : (current?.text || '♪');
      const trans = idx < 0 ? '' : (current?.translation || '');
      const nextText = idx < 0 ? (lines[0]?.text || '') : (next?.text || '');
      return {
        kind: 'ready',
        synced: true,
        lines,
        idx,
        lineCount: lines.length,
        offset,
        currentText,
        trans,
        nextText,
        prevText: prev?.text || '',
        sig: `ready|${idx}|${currentText}|${trans}|${nextText}|${lines.length}|${offset}|${lyric.locked}|${lyric.providerName || ''}`,
      };
    }

    // Plain (unsynced) lyrics: show the opening lines as a static excerpt.
    const first = lines[0];
    const second = lines[1];
    return {
      kind: 'ready',
      synced: false,
      lines,
      idx: 0,
      lineCount: lines.length,
      offset,
      currentText: first?.text || '♪',
      trans: first?.translation || '',
      nextText: second?.text || '',
      prevText: '',
      sig: `plain|${first?.text || ''}|${second?.text || ''}|${lines.length}|${lyric.providerName || ''}`,
    };
  }

  function renderLyricView(display) {
    lyricLineFill = null;
    lyricLineNo = null;
    lyricLinePct = null;
    clear(lyricView);

    if (display.kind === 'loading') {
      lyricView.append(
        el('div', { class: 'lyrics-state is-loading' },
          el('div', { class: 'lyrics-state__icon' }, icon('refresh', 'spin')),
          el('div', {},
            el('div', { class: 'lyrics-state__title' }, display.title),
            el('div', { class: 'lyrics-state__text' }, display.text),
          ),
        ),
        el('div', { class: 'lyrics-skel', style: { marginTop: '8px' } },
          el('div', { class: 'skeleton skeleton--text', style: { width: '82%' } }),
          el('div', { class: 'skeleton skeleton--text', style: { width: '58%' } }),
          el('div', { class: 'skeleton skeleton--text', style: { width: '70%' } }),
        ),
      );
      return;
    }

    if (display.kind !== 'ready') {
      const wrap = el('div', { class: cx('lyrics-state', display.kind === 'error' && 'is-error') },
        el('div', { class: 'lyrics-state__icon' }, icon(display.iconName || (display.kind === 'error' ? 'alert' : 'music'))),
        el('div', { class: 'grow' },
          el('div', { class: 'lyrics-state__title' }, display.title),
          el('div', { class: 'lyrics-state__text' }, display.text),
          display.actions?.length ? el('div', { class: 'lyrics-state__actions' },
            display.actions.map((action) => btn({
              label: action.label,
              icon: action.icon,
              variant: action.variant || 'outline',
              size: 'sm',
              onClick: (event) => action.onClick(event.currentTarget),
            })),
          ) : null,
        ),
      );
      lyricView.append(wrap);
      return;
    }

    const current = el('div', { class: 'lyrics-current is-changing' }, display.currentText);
    const prev = display.prevText ? el('div', { class: 'lyrics-prev' }, display.prevText) : null;
    const trans = display.trans ? el('div', { class: 'lyrics-trans' }, display.trans) : null;
    let next = null;
    if (display.nextText) {
      next = el('div', { class: 'lyrics-next' },
        el('span', { class: 'lyrics-next__tag' }, 'Next'),
        el('span', { class: 'lyrics-next__text' }, display.nextText),
      );
    } else if (display.synced && display.idx >= display.lineCount - 1) {
      next = el('div', { class: 'lyrics-next' },
        el('span', { class: 'lyrics-next__tag' }, 'End'),
        el('span', { class: 'lyrics-next__text' }, '已是最后一句'),
      );
    }

    let player = null;
    if (display.synced) {
      lyricLineFill = el('i', { class: 'meter__fill', style: { transform: 'scaleX(0)' } });
      lyricLineNo = el('span', { class: 'lyrics-player__times' }, 'Line');
      lyricLinePct = el('span', { class: 'lyrics-player__times' }, '0%');
      player = el('div', { class: 'lyrics-player' },
        lyricLineNo,
        el('div', { class: 'meter lyrics-player__bar', 'aria-hidden': 'true' }, lyricLineFill),
        lyricLinePct,
      );
    }

    lyricView.append(el('div', { class: 'lyrics-view' }, prev, current, trans, next, player));
  }

  function syncLyrics(state) {
    if (!state) return;
    const display = lyricDisplay(state);
    if (display.sig !== lastLyricSig) {
      lastLyricSig = display.sig;
      renderLyricView(display);
    }
    tickLyricProgress(display);
  }

  function tickLyricProgress(display) {
    if (!lyricLineFill || !display || display.kind !== 'ready' || !display.synced) return;
    const state = store.state;
    if (!state) return;
    const lines = display.lines || [];
    const duration = durationOf(state.nowPlaying);
    const effective = positionFor(state) - display.offset;
    let startMs;
    let endMs;
    if (display.idx < 0) {
      startMs = 0;
      endMs = Number(lines[0]?.timeMs) || 0;
    } else {
      startMs = Number(lines[display.idx]?.timeMs) || 0;
      endMs = display.idx + 1 < lines.length ? (Number(lines[display.idx + 1]?.timeMs) || startMs) : (duration > startMs ? duration : startMs + 6000);
    }
    const span = Math.max(1, endMs - startMs);
    const ratio = Math.min(1, Math.max(0, (effective - startMs) / span));
    lyricLineFill.style.transform = `scaleX(${ratio})`;
    setText(lyricLinePct, `${Math.round(ratio * 100)}%`);
    if (lyricLineNo) {
      setText(lyricLineNo, display.idx < 0
        ? `Intro · 00/${String(display.lineCount).padStart(2, '0')}`
        : `Line ${String(display.idx + 1).padStart(2, '0')} / ${String(display.lineCount).padStart(2, '0')}`);
    }
  }

  function positionFor(state) {
    if (seekOverrideMs != null) return seekOverrideMs;
    return extrapolatePosition(state.nowPlaying, serverNow());
  }

  function tickPlayback() {
    const state = store.state;
    if (!state) return;
    const np = state.nowPlaying || {};
    const track = np.track;
    const duration = durationOf(np);
    const pos = positionFor(state);
    const ratio = duration > 0 ? Math.min(1, Math.max(0, pos / duration)) : 0;
    npFill.style.transform = `scaleX(${ratio})`;
    setText(npPosEl, fmtTime(pos));
    setText(npDurEl, fmtTime(duration));
    setText(deckPos, fmtTime(pos));
    setText(deckDur, fmtTime(duration));
    const target = Math.round(pos);
    if (Number(deckSeek.value) !== target) deckSeek.value = String(target);
    paintRange(deckSeek);
  }

  function syncLyricsNow() {
    if (!store.state) return;
    syncLyrics(store.state);
  }

  function updateAll(state) {
    if (!state) return;
    updateNowPlaying(state);
    updateLyricMeta(state);
    syncLyrics(state);
    syncDemoCards(state);
  }

  /* ============================================================== lifecycle */

  on('state', ({ state }) => {
    if (!state) return;
    updateAll(state);
    if (active) {
      tickPlayback();
      syncLyrics(state);
    }
  });

  on('skin', () => updateSkinChip());

  on('bootstrap', () => {
    updateSkinChip();
    buildDemos(store.boot?.demos || []);
    if (store.state) updateAll(store.state);
  });

  let tickCount = 0;
  function tick() {
    if (!active) return;
    tickCount += 1;
    tickPlayback();
    syncLyricsNow();
    if (tickCount % 40 === 0) {
      // keep secondary time-sensitive copy fresh without re-rendering anything
      if (store.state) updateLyricMeta(store.state);
    }
  }

  function activate() {
    active = true;
    updateSkinChip();
    buildDemos(store.boot?.demos || []);
    if (store.state) updateAll(store.state);
    if (!tickTimer) tickTimer = window.setInterval(tick, 100);
  }

  function deactivate() {
    active = false;
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  // Initial paint (view is created after bootstrap is available)
  updateSkinChip();
  buildDemos(store.boot?.demos || []);
  if (store.state) updateAll(store.state);
  else {
    // default empty state before first state message
    updateLyricMeta({ lyrics: {}, nowPlaying: {} });
    syncLyrics({ nowPlaying: {}, lyrics: {}, sourceMode: store.boot?.config?.sourceMode || 'auto', sources: {} });
  }

  return { root, activate, deactivate };
}

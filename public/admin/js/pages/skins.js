/* 03 · Skins — wardrobe, import / export, format guide */

import {
  store, on, api, errorMessage, activeSkinId, refreshBootstrap, navigate,
} from '../core.js';
import {
  el, icon, cx, btn, toast, withBusy, confirmDialog, readFileBase64, slabel, clear, append, setText,
} from '../ui.js';

const FALLBACK_LYRICS = [
  ['把夜色折成', '一封信'],
  ['故事的小黄花', '从那年就飘着'],
  ['Turn it up', 'Neon Pulse'],
  ['留白，是给歌词', '呼吸的地方'],
];

function paletteFor(skin) {
  const known = ['aurora', 'cinema', 'neon', 'paper'];
  return known.includes(skin.id) ? skin.id : 'custom';
}

function skinFallback(skin, index) {
  const lines = FALLBACK_LYRICS[index % FALLBACK_LYRICS.length];
  return el('div', { class: cx('skin-fallback', `skin-fallback--${paletteFor(skin)}`), 'aria-hidden': 'true' },
    el('div', { class: 'skin-fallback__top' },
      el('span', {}, 'LyricStage'),
      el('span', {}, `Skin / ${String(index + 1).padStart(2, '0')}`),
    ),
    el('div', { class: 'skin-fallback__lyric' }, lines[0], el('br'), lines[1]),
    el('div', { class: 'skin-fallback__en' }, skin.subtitle || skin.name || ''),
    el('div', { class: 'skin-fallback__foot' },
      el('span', {}, skin.name || skin.id),
      el('span', {}, '1920 × 1080'),
    ),
  );
}

export function createSkinsView() {
  const root = el('section', { class: 'view view--skins', 'aria-label': '皮肤' });

  let importing = false;
  let dragDepth = 0;
  let cards = new Map();
  let lastDocs = '';

  /* ------------------------------------------------------------------ head */

  const importInput = el('input', {
    type: 'file', accept: '.lskin,.zip,application/zip', class: 'sr-only', tabindex: '-1', 'aria-hidden': 'true',
  });
  importInput.addEventListener('change', () => {
    const file = importInput.files?.[0];
    if (file) importSkin(file);
    importInput.value = '';
  });

  const importBtn = el('button', { class: 'btn btn--primary', type: 'button' }, icon('upload'), el('span', { class: 'btn__label' }, '导入 .lskin'));
  importBtn.addEventListener('click', () => { if (!importing) importInput.click(); });

  const exampleLink = el('a', { class: 'btn btn--ghost', href: '/examples/lyricstage-radio.lskin', download: 'lyricstage-radio.lskin' },
    icon('download'), el('span', { class: 'btn__label' }, '下载示例皮肤包'));

  const head = el('header', { class: 'page-head' },
    el('div', { class: 'page-head__main' },
      el('div', { class: 'eyebrow' }, 'Wardrobe 03', el('span', { class: 'sep' }, '/'), el('span', { class: 'eyebrow__dim' }, 'Skin Library')),
      el('h1', { class: 'page-title' },
        el('span', { class: 'page-title__cn' }, '皮肤'),
        el('span', { class: 'page-title__en' }, 'Skins'),
      ),
      el('p', { class: 'page-lead' }, '给舞台换一身衣服。内置风格随开随用，也可以导入 .lskin，把喜欢的外观带到每一场直播。'),
    ),
    el('div', { class: 'page-head__actions' }, exampleLink, importBtn, importInput),
  );

  /* ---------------------------------------------------------- current look */

  const exportThumbSlot = el('div', { class: 'export-strip__thumb' });
  const exportName = el('div', { class: 'export-strip__name' }, '—');
  const exportMeta = el('div', { class: 'export-strip__meta' }, '—');
  const exportBtn = el('button', { class: 'btn btn--primary', type: 'button' }, icon('download'), el('span', { class: 'btn__label' }, '导出当前外观 .lskin'));
  exportBtn.addEventListener('click', () => {
    const active = store.boot?.skins?.find((s) => s.id === activeSkinId());
    if (active) exportSkin(active.id, exportBtn);
  });

  const exportStrip = el('section', { class: 'panel export-strip', 'aria-label': '导出当前外观' },
    el('div', { class: 'export-strip__current' },
      exportThumbSlot,
      el('div', { class: 'export-strip__current-meta' },
        el('div', { class: 'export-strip__kicker' }, 'Current Look', el('i'), el('span', {}, '当前外观')),
        exportName,
        exportMeta,
      ),
    ),
    el('div', { class: 'export-strip__copy' },
      el('div', { class: 'export-strip__title' }, '把此刻的外观，装进一个文件。'),
      el('p', {}, '当前皮肤的参数与自定义 CSS 会一起打包进 .lskin（preset.json）。在另一台电脑导入，即可复现同样的舞台。'),
    ),
    el('div', { class: 'export-strip__action' },
      exportBtn,
      el('span', { class: 'export-strip__hint' }, icon('shield'), '包含当前参数与 CSS'),
    ),
  );

  /* ----------------------------------------------------------------- gallery */

  const galleryCount = el('span', { class: 'chip chip--sm chip--ghost chip--mono' }, '0 SKINS');
  const galleryGrid = el('div', { class: 'skin-gallery' });
  const galleryHead = el('div', { class: 'section-head' },
    slabel('01', 'Skin Library', '皮肤库'),
    el('div', { class: 'section-head__right' },
      el('span', { class: 'section-head__hint' }, icon('info'), '应用后立即换肤；用户皮肤可删除，内置皮肤不可删除。'),
      galleryCount,
    ),
  );

  /* ------------------------------------------------------------------- guide */

  const guideLinks = [];

  function makeGuideLink(label, iconName = 'external') {
    const a = el('a', { class: 'btn btn--sm btn--ghost', href: '/docs/SKIN_FORMAT.md', target: '_blank', rel: 'noopener' }, icon(iconName), el('span', { class: 'btn__label' }, label));
    guideLinks.push(a);
    return a;
  }

  const treeText = [
    'my-skin.lskin          # 本质是一个 zip 压缩包',
    '├─ skin.json           # 清单：id / name / subtitle / params …',
    '├─ stage.html          # 舞台 DOM 片段（不含 html、head）',
    '├─ style.css           # 皮肤样式（可引用本地字体与素材）',
    '├─ preview.png         # 可选：皮肤库封面（16:9 更佳）',
    '├─ preset.json         # 可选：导出时附带的当前参数与 CSS',
    '└─ skin.js             # 可选脚本（仅导入可信来源）',
  ].join('\n');

  const packText = [
    '# macOS / Linux — 在皮肤目录内打包',
    'zip -r ../my-skin.lskin . -x ".*"',
    '',
    '# Windows PowerShell — 打包后重命名',
    'Compress-Archive -Path .\\my-skin\\* -DestinationPath .\\my-skin.zip',
    'Rename-Item .\\my-skin.zip my-skin.lskin',
    '',
    '# 然后在控制台点击「导入 .lskin」选择该文件',
  ].join('\n');

  const guide = el('section', { class: 'skin-guide', 'aria-label': '皮肤包格式说明' },
    el('div', { class: 'section-head' },
      slabel('02', 'Skin Format', '皮肤包格式'),
      el('div', { class: 'section-head__right' }, makeGuideLink('阅读 SKIN_FORMAT 文档')),
    ),
    el('div', { class: 'skin-guide__grid' },
      el('article', { class: 'guide-card panel' },
        el('div', { class: 'guide-card__title' }, el('span', {}, '01'), '.lskin 文件结构'),
        el('div', { class: 'codeblock guide-code' },
          el('div', { class: 'codeblock__bar' }, el('span', { class: 'codeblock__title' }, el('span', { class: 'codeblock__bar-dots' }, el('i'), el('i'), el('i')), 'my-skin.lskin')),
          el('pre', {}, el('code', {}, treeText)),
        ),
        el('p', { class: 'guide-card__note' }, '导出的 .lskin 会把当前 settings 写入 preset.json；导入时自动应用合法参数与自定义 CSS，并设为激活皮肤。'),
      ),
      el('article', { class: 'guide-card panel' },
        el('div', { class: 'guide-card__title' }, el('span', {}, '02'), '参数类型与数据绑定'),
        el('div', { class: 'guide-chips' },
          ['color', 'range', 'select', 'toggle', 'text', 'font', 'textarea'].map((t) => el('span', { class: 'chip chip--sm chip--ghost chip--mono' }, t)),
        ),
        el('ul', { class: 'guide-list' },
          el('li', {}, el('b', {}, '文本与图片'), el('code', {}, 'data-lyric="title | artist | current | translation | next | albumArt | lines"')),
          el('li', {}, el('b', {}, '参数变量'), el('code', {}, '--<key>'), ' 与 ', el('code', {}, 'data-param-<key>')),
          el('li', {}, el('b', {}, '运行时变量'), el('code', {}, '--ls-progress'), '、', el('code', {}, '--ls-line-progress'), '、', el('code', {}, '--ls-position-ms')),
          el('li', {}, el('b', {}, 'JS API'), el('code', {}, 'window.LyricStage.onState / onFrame / getView / ready')),
        ),
        el('p', { class: 'guide-card__note' }, '歌词列表由 data-lyric="lines" 自动生成 .ls-line[data-state]；完整 DOM 约定见 SKIN_FORMAT。'),
      ),
      el('article', { class: 'guide-card panel' },
        el('div', { class: 'guide-card__title' }, el('span', {}, '03'), '打包与导入'),
        el('div', { class: 'codeblock guide-code' },
          el('div', { class: 'codeblock__bar' }, el('span', { class: 'codeblock__title' }, el('span', { class: 'codeblock__bar-dots' }, el('i'), el('i'), el('i')), 'package .lskin')),
          el('pre', {}, el('code', {}, packText)),
        ),
        el('p', { class: 'guide-card__note' }, '也可以直接把 .lskin 拖进本页面导入。导入成功后自动激活并刷新皮肤库；同名用户皮肤会被覆盖。'),
        el('div', { class: 'notice notice--warn guide-warn' }, icon('shield'),
          el('div', {}, el('b', {}, '只导入可信来源。'), '皮肤可以包含 skin.js 与自定义样式，导入即代表允许它们在叠加页运行。'),
        ),
      ),
    ),
  );

  /* ------------------------------------------------------------------ layout */

  const dropOverlay = el('div', { class: 'drop-overlay', hidden: true, 'aria-hidden': 'true' },
    el('div', { class: 'drop-overlay__card' },
      el('div', { class: 'drop-overlay__icon' }, icon('upload-cloud')),
      el('div', { class: 'drop-overlay__title' }, '松开以导入 .lskin'),
      el('div', { class: 'drop-overlay__text' }, '导入成功后会自动激活并刷新皮肤库'),
    ),
  );

  const gallerySection = el('section', { class: 'skin-gallery-section', 'aria-label': '皮肤库' }, galleryHead, galleryGrid);
  append(root, [head, exportStrip, gallerySection, guide, dropOverlay]);

  /* ================================================================ rendering */

  function updateDocs() {
    const docs = store.boot?.docs || {};
    const skinDoc = docs.skinFormat || '/docs/SKIN_FORMAT.md';
    if (skinDoc !== lastDocs) {
      lastDocs = skinDoc;
      for (const a of guideLinks) a.href = skinDoc;
    }
    const ex = store.boot?.examples?.skinUrl || '/examples/lyricstage-radio.lskin';
    if (exampleLink.getAttribute('href') !== ex) exampleLink.href = ex;
  }

  function renderExportStrip() {
    const list = store.boot?.skins || [];
    const active = list.find((s) => s.id === activeSkinId());
    clear(exportThumbSlot);
    if (!active) {
      exportName.textContent = '尚未选择皮肤';
      exportMeta.textContent = '去皮肤库挑一套喜欢的风格';
      exportBtn.disabled = true;
      return;
    }
    const index = Math.max(0, list.findIndex((s) => s.id === active.id));
    append(exportThumbSlot, skinFallback(active, index));
    setText(exportName, active.name || active.id);
    clear(exportMeta);
    append(exportMeta, [
      active.subtitle || null,
      active.version ? `v${active.version}` : null,
      `${(active.params || []).length} 项参数`,
      (active.settings?.customCss ? '含自定义 CSS' : null),
    ].filter(Boolean).map((t, i) => el('span', {}, i ? `· ${t}` : t)));
    exportBtn.disabled = false;
    exportBtn.title = `导出《${active.name || active.id}》当前外观为 .lskin`;
  }

  function setApplyButton(applyBtn, skin, active) {
    clear(applyBtn);
    applyBtn.className = cx('btn btn--sm', active ? 'btn--ghost' : 'btn--primary', 'skin-card__apply');
    applyBtn.disabled = active;
    applyBtn.setAttribute('aria-label', active ? `《${skin.name}》正在使用中` : `应用皮肤《${skin.name}》`);
    append(applyBtn, [icon(active ? 'check' : 'arrow-right'), el('span', { class: 'btn__label' }, active ? '使用中' : '应用这套皮肤')]);
  }

  function buildCard(skin, index, active) {
    const card = el('article', {
      class: cx('skin-card', active && 'is-active'),
      'data-skin-id': skin.id,
      'aria-label': `皮肤 ${skin.name || skin.id}`,
    });

    const preview = el('div', { class: 'skin-card__preview' });
    preview.append(skinFallback(skin, index));
    if (skin.previewUrl) {
      const img = el('img', { class: 'skin-card__img', alt: `${skin.name || skin.id} 预览图`, loading: 'lazy' });
      img.addEventListener('load', () => {
        if (img.naturalWidth > 0) { img.classList.add('is-loaded'); preview.classList.add('has-image'); }
      });
      img.addEventListener('error', () => { img.remove(); });
      img.src = skin.previewUrl;
      preview.append(img);
    }

    const activeBadge = el('span', { class: 'skin-card__active', hidden: !active }, icon('check'), '使用中');
    const sourceBadge = el('span', { class: cx('skin-card__source', skin.source === 'user' && 'is-user') },
      skin.source === 'user' ? '用户导入' : '内置皮肤');
    preview.append(
      el('div', { class: 'skin-card__badges' }, sourceBadge, activeBadge),
      el('div', { class: 'skin-card__scrim', 'aria-hidden': 'true' }),
    );

    const paramsCount = (skin.params || []).length;
    const caps = Array.isArray(skin.capabilities) ? skin.capabilities.slice(0, 3) : [];

    const titleRow = el('div', { class: 'skin-card__title-row' },
      el('h3', { class: 'skin-card__name' }, skin.name || skin.id),
      el('span', { class: 'chip chip--sm chip--mono chip--ghost' }, `v${skin.version || '—'}`),
    );

    const subBits = [skin.subtitle, skin.author ? `by ${skin.author}` : null].filter(Boolean);
    const subRow = el('div', { class: 'skin-card__sub' }, subBits.join(' · '));
    const desc = el('p', { class: 'skin-card__desc', title: skin.description || '' }, skin.description || skin.subtitle || '这套皮肤没有附加描述。');

    const metaRow = el('div', { class: 'skin-card__meta' },
      el('span', { class: 'skin-card__meta-item' }, icon('appearance'), `${paramsCount} 项参数`),
      ...caps.map((c) => el('span', { class: 'chip chip--sm chip--ghost chip--mono' }, String(c))),
    );

    const applyBtn = el('button', { class: 'btn btn--sm', type: 'button' });
    setApplyButton(applyBtn, skin, active);
    applyBtn.addEventListener('click', () => {
      if (activeSkinId() === skin.id) return;
      applySkin(skin, applyBtn);
    });

    const exportCardBtn = btn({
      icon: 'download', variant: 'ghost', size: 'sm', className: 'btn--icon-only', title: `导出《${skin.name || skin.id}》为 .lskin`,
      ariaLabel: `导出皮肤 ${skin.name || skin.id}`, onClick: (event) => exportSkin(skin.id, event.currentTarget),
    });

    const actionRow = el('div', { class: 'skin-card__actions' },
      applyBtn,
      el('div', { class: 'skin-card__tools' },
        exportCardBtn,
        skin.source === 'user' ? btn({
          icon: 'trash', variant: 'ghost', size: 'sm', className: 'btn--icon-only skin-card__delete',
          title: `删除用户皮肤《${skin.name || skin.id}》`, ariaLabel: `删除皮肤 ${skin.name || skin.id}`,
          onClick: (event) => deleteSkin(skin, event.currentTarget),
        }) : null,
      ),
    );

    const body = el('div', { class: 'skin-card__body' }, titleRow, subRow, desc, metaRow, actionRow);
    card.append(preview, body);
    return { card, activeBadge, applyBtn };
  }

  function renderGallery() {
    const list = store.boot?.skins || [];
    const activeId = activeSkinId();
    clear(galleryGrid);
    cards = new Map();
    setText(galleryCount, `${list.length} ${list.length === 1 ? 'SKIN' : 'SKINS'}`);

    if (!list.length) {
      append(galleryGrid, el('div', { class: 'empty', style: { gridColumn: '1 / -1' } },
        el('div', { class: 'empty__icon' }, icon('skins')),
        el('div', { class: 'empty__title' }, '皮肤库还是空的'),
        el('div', { class: 'empty__text' }, '请确认 skins/ 目录下有可用的皮肤，或导入一个 .lskin 皮肤包重新开始。'),
        el('div', { class: 'empty__actions' },
          btn({ label: '重新读取皮肤库', icon: 'refresh', variant: 'primary', size: 'sm', onClick: async (event) => {
            await withBusy(event.currentTarget, async () => {
              try { await refreshBootstrap(); toast('皮肤库已重新读取', 'success'); }
              catch (err) { toast(errorMessage(err, '重新读取失败'), 'error'); }
            });
          } }),
        ),
      ));
      return;
    }

    list.forEach((skin, index) => {
      const refs = buildCard(skin, index, skin.id === activeId);
      cards.set(skin.id, refs);
      galleryGrid.append(refs.card);
    });
  }

  function paintActive() {
    const activeId = activeSkinId();
    const list = store.boot?.skins || [];
    let activeKnown = false;
    for (const [id, refs] of cards) {
      const active = id === activeId;
      if (active) activeKnown = true;
      refs.card.classList.toggle('is-active', active);
      refs.activeBadge.hidden = !active;
      const skin = list.find((s) => s.id === id);
      if (skin) setApplyButton(refs.applyBtn, skin, active);
    }
    renderExportStrip();
    if (activeId && !activeKnown) {
      // A skin was activated/imported elsewhere — refresh the library.
      refreshBootstrap({ silent: true }).catch(() => {});
    }
  }

  function renderAll() {
    updateDocs();
    renderExportStrip();
    renderGallery();
  }

  /* ================================================================= actions */

  function applyActiveLocal(id) {
    if (!store.boot) return;
    store.boot.config.activeSkin = id;
    for (const s of store.boot.skins || []) s.active = s.id === id;
  }

  async function applySkin(skin, button) {
    if (button?.classList.contains('is-loading')) return;
    await withBusy(button, async () => {
      try {
        const res = await api('/api/skin', { method: 'POST', body: { id: skin.id } });
        const activeId = res?.activeSkin || skin.id;
        applyActiveLocal(activeId);
        // Refresh metadata (settings etc.) then re-render; keep going even if refresh fails.
        await refreshBootstrap().catch(() => {});
        paintActive();
        toast(`已应用《${skin.name || skin.id}》${res?.skin?.version ? ` v${res.skin.version}` : ''} · 舞台与 OBS 已同步`, 'success', { duration: 3200 });
      } catch (err) {
        toast(errorMessage(err, '切换皮肤失败，请稍后重试。'), 'error');
      }
    });
    paintActive();
  }

  async function exportSkin(id, button) {
    const target = store.boot?.skins?.find((s) => s.id === id);
    await withBusy(button, async () => {
      try {
        const res = await api(`/api/skins/${encodeURIComponent(id)}/export`, { raw: true, timeout: 90000 });
        const blob = await res.blob();
        if (!blob.size) throw new Error('导出的皮肤包为空');
        const cd = res.headers.get('content-disposition') || '';
        let filename = `${id}.lskin`;
        const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(cd);
        const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(cd);
        if (star) {
          try { filename = decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { /* keep default */ }
        } else if (plain) {
          filename = plain[1].trim().replace(/^"|"$/g, '');
        }
        if (!/\.lskin$/i.test(filename)) filename += '.lskin';
        const url = URL.createObjectURL(blob);
        const a = el('a', { href: url, download: filename, style: { display: 'none' } });
        document.body.append(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 6000);
        toast(`已导出《${target?.name || id}》· ${filename}`, 'success', { duration: 3600 });
      } catch (err) {
        toast(errorMessage(err, '导出皮肤失败，请稍后重试。'), 'error');
      }
    });
  }

  async function deleteSkin(skin, button) {
    const isActive = activeSkinId() === skin.id;
    const ok = await confirmDialog({
      title: `删除《${skin.name || skin.id}》？`,
      message: '这个用户皮肤会从本机移除，操作不可撤销。内置皮肤和其它皮肤不受影响。',
      detail: isActive ? '它正是当前使用中的皮肤，删除后会自动切换到其他可用皮肤，舞台与 OBS 画面也会随之更新。' : '如果之后还需要它，请先导出一份 .lskin 备份。',
      eyebrow: 'Delete User Skin',
      confirmLabel: '删除皮肤',
      cancelLabel: '保留',
      danger: true,
      iconName: 'trash',
    });
    if (!ok) return;
    await withBusy(button, async () => {
      try {
        const res = await api(`/api/skins/${encodeURIComponent(skin.id)}`, { method: 'DELETE' });
        if (res?.activeSkin) applyActiveLocal(res.activeSkin);
        await refreshBootstrap().catch(() => {});
        paintActive();
        const activeName = store.boot?.skins?.find((s) => s.id === activeSkinId())?.name || activeSkinId();
        toast(`已删除用户皮肤《${skin.name || skin.id}》${isActive ? ` · 当前外观切换为《${activeName}》` : ''}`, 'success', { duration: 3800 });
      } catch (err) {
        toast(errorMessage(err, '删除皮肤失败，请稍后重试。'), 'error');
      }
    });
    paintActive();
  }

  async function importSkin(file) {
    if (importing) return;
    if (!file) return;
    if (!/\.(lskin|zip)$/i.test(file.name || '')) {
      toast('请选择 .lskin 皮肤包（zip 压缩格式）。', 'error');
      return;
    }
    if (file.size > 40 * 1024 * 1024) {
      toast('皮肤包过大（上限 40 MB），请检查文件后重试。', 'error');
      return;
    }
    importing = true;
    importBtn.classList.add('is-loading');
    importBtn.disabled = true;
    importBtn.setAttribute('aria-busy', 'true');
    try {
      const base64 = await readFileBase64(file);
      const res = await api('/api/skins/import', {
        method: 'POST', body: { filename: file.name, dataBase64: base64 }, timeout: 90000,
      });
      const name = res?.skin?.name || file.name.replace(/\.(lskin|zip)$/i, '');
      if (res?.activeSkin) applyActiveLocal(res.activeSkin);
      await refreshBootstrap().catch(() => {});
      paintActive();
      toast(res?.replaced
        ? `已导入并替换《${name}》，同时设为当前外观`
        : `已导入并激活《${name}》，皮肤库已刷新`, 'success', { duration: 4200 });
    } catch (err) {
      toast(errorMessage(err, '导入皮肤包失败，请确认文件是有效的 .lskin。'), 'error');
    } finally {
      importing = false;
      importBtn.classList.remove('is-loading');
      importBtn.disabled = false;
      importBtn.removeAttribute('aria-busy');
      importInput.value = '';
      hideDrop();
      paintActive();
    }
  }

  /* ------------------------------------------------------------ drag & drop */

  function hasFiles(event) {
    return Array.from(event.dataTransfer?.types || []).includes('Files');
  }
  function showDrop() {
    dropOverlay.hidden = false;
  }
  function hideDrop() {
    dragDepth = 0;
    dropOverlay.hidden = true;
  }
  root.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    showDrop();
  });
  root.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  root.addEventListener('dragleave', (event) => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) hideDrop();
  });
  root.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    hideDrop();
    const file = event.dataTransfer?.files?.[0];
    if (file) importSkin(file);
  });

  /* ================================================================== events */

  on('bootstrap', () => {
    renderAll();
  });

  on('skin', ({ skinId }) => {
    if (!skinId) return;
    if (cards.has(skinId) || skinId === activeSkinId()) {
      paintActive();
    } else {
      refreshBootstrap({ silent: true }).catch(() => {});
    }
  });

  /* =============================================================== lifecycle */

  function activate() {
    // keep the gallery fresh when coming back from other pages
    renderAll();
  }

  function deactivate() {
    hideDrop();
  }

  renderAll();

  return { root, activate, deactivate };
}

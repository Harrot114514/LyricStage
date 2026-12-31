'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseLrc,
  parsePlainLyrics,
  decodeHtmlEntities,
  stripEnhancedTags,
  isInstrumentalMarker,
  isPlaceholderMarker,
  parseTimedEntries,
  parseOffsetValue,
  ALIGN_TOLERANCE_MS,
  TIMESTAMP_PROBE_RE,
} = require('../src/lrc');

function times(result) {
  return result.lines.map((line) => line.timeMs);
}

function texts(result) {
  return result.lines.map((line) => line.text);
}

// ───────────────────────────── 基础时间戳格式 ─────────────────────────────

test('parseLrc：支持 [mm:ss.xx] / [mm:ss.xxx] / [mm:ss] / [mm:ss:xx]', () => {
  const result = parseLrc(
    [
      '[00:01.50]两毫秒两位',
      '[00:01.234]三毫秒三位',
      '[00:01.2]一位小数按百毫秒',
      '[00:02]无小数',
      '[00:03:05]冒号分隔小数',
      '[01:02.34]一分钟',
      '[123:45.67]三位分钟',
    ].join('\n'),
  );
  assert.equal(result.synced, true);
  assert.equal(result.instrumental, false);
  assert.deepEqual(times(result), [1200, 1234, 1500, 2000, 3050, 62340, 7425670]);
  assert.deepEqual(texts(result), ['一位小数按百毫秒', '三毫秒三位', '两毫秒两位', '无小数', '冒号分隔小数', '一分钟', '三位分钟']);
  for (const line of result.lines) {
    assert.deepEqual(Object.keys(line).sort(), ['romaji', 'text', 'timeMs', 'translation']);
    assert.equal(line.translation, '');
    assert.equal(line.romaji, '');
    assert.equal(typeof line.timeMs, 'number');
  }
});

test('parseLrc：同一行多个时间戳 → 展开为多行，按时间稳定排序', () => {
  const result = parseLrc(['[00:10.00][00:20.00][00:05.00]副歌', '[00:01.00]开头'].join('\n'));
  assert.deepEqual(times(result), [1000, 5000, 10000, 20000]);
  assert.deepEqual(texts(result), ['开头', '副歌', '副歌', '副歌']);
});

test('parseLrc：同一时间保留出现顺序（重复行不合并）', () => {
  const result = parseLrc(['[00:02.00]第一行', '[00:01.00]A', '[00:02.00]第二行', '[00:02.00]第一行'].join('\n'));
  assert.deepEqual(times(result), [1000, 2000, 2000, 2000]);
  assert.deepEqual(texts(result), ['A', '第一行', '第二行', '第一行']);

  // 多时间戳行与普通行撞在同一时刻：仍按出现顺序（多时间戳行的时间戳顺序不改变“出现顺序”）
  const tie = parseLrc(['[00:02.00][00:01.00]X', '[00:01.00]Y', '[00:02.00]Z'].join('\n'));
  assert.deepEqual(times(tie), [1000, 1000, 2000, 2000]);
  assert.deepEqual(texts(tie), ['X', 'Y', 'X', 'Z']);
});

test('parseLrc：空行、纯空白、只有时间戳的行被忽略', () => {
  const result = parseLrc(['', '   ', '[00:00.00]', '[00:01.00]A', '[00:02.00]   ', '', '[00:03.00]B', ''].join('\n'));
  assert.equal(result.synced, true);
  assert.deepEqual(times(result), [1000, 3000]);
  assert.deepEqual(texts(result), ['A', 'B']);
});

// ───────────────────────────── 元数据 / offset ─────────────────────────────

test('parseLrc：[ti:][ar:][al:][by:][offset:] 进入 meta，offset 不平移行时间', () => {
  const result = parseLrc(
    [
      '[ti:晴天]',
      '[ar:周杰伦]',
      '[al:叶惠美]',
      '[by: 制作者 ]',
      '[offset:+500]',
      '[00:10.00]故事的小黄花',
      '[00:20.00]从出生那年就飘着',
    ].join('\n'),
  );
  assert.deepEqual(result.meta, { title: '晴天', artist: '周杰伦', album: '叶惠美', by: '制作者', offsetMs: 500 });
  // 行时间保持原样（由播放器/上层统一处理 offset）
  assert.deepEqual(times(result), [10000, 20000]);
  assert.equal(result.synced, true);
});

test('parseLrc：负 offset、毫秒/秒写法、非法 offset；重复元数据后写覆盖前写', () => {
  assert.equal(parseLrc('[offset:-350]\n[00:01.00]A').meta.offsetMs, -350);
  assert.equal(parseLrc('[offset:+1.5s]\n[00:01.00]A').meta.offsetMs, 1500);
  assert.equal(parseLrc('[offset:300ms]\n[00:01.00]A').meta.offsetMs, 300);
  assert.equal(parseLrc('[offset:abc]\n[00:01.00]A').meta.offsetMs, 0);
  assert.equal(parseLrc('[offset:]\n[00:01.00]A').meta.offsetMs, 0);
  const twice = parseLrc('[ti:旧标题]\n[ti:新标题]\n[ar:甲]\n[00:01.00]A');
  assert.equal(twice.meta.title, '新标题');
  assert.equal(twice.meta.artist, '甲');
  assert.equal(parseOffsetValue('-250'), -250);
  assert.equal(parseOffsetValue('+250'), 250);
  assert.equal(parseOffsetValue('1秒'), 1000);
});

test('parseLrc：未知 [xxx:yyy] 标签不作为元数据消费；无时间戳时作为纯文本保留', () => {
  const synced = parseLrc('[Verse 1: Jay]\n[00:01.00]A');
  assert.deepEqual(texts(synced), ['A']);
  // [Chorus: Jay] 不是已知元数据键 → 非元数据行；但同一文件还有带时间轴歌词时，无时间戳行被忽略
  const mixed = parseLrc('[Chorus: Jay]\n[00:01.00]A');
  assert.deepEqual(texts(mixed), ['A']);

  const plain = parseLrc('[Chorus: Jay]\n第一句\n第二句');
  assert.equal(plain.synced, false);
  assert.deepEqual(texts(plain), ['[Chorus: Jay]', '第一句', '第二句']);
});

test('parseLrc：已知但非 ti/ar/al/by/offset 的元数据（length/re/ve/au/tool/id 等）被忽略', () => {
  const result = parseLrc(
    ['[length:04:29]', '[re:QQMusic]', '[ve:1]', '[au:某人]', '[tool:test]', '[id:186016]', '[hash:abc]', '[qq:123]', '[ti:标题]', '[00:01.00]歌词'].join('\n'),
  );
  assert.deepEqual(texts(result), ['歌词']);
  assert.deepEqual(result.meta, { title: '标题', artist: '', album: '', by: '', offsetMs: 0 });
});

test('parseLrc：制作信息行保留为普通歌词行（不当作元数据/纯音乐）', () => {
  const lrc = [
    '[00:00.00]作词 : 周杰伦',
    '[00:01.00]作曲：周杰伦',
    '[00:02.00]编曲 : 周杰伦',
    '[00:03.00]制作人 : 周杰伦',
    '[00:04.00]吉他 : 蔡科俊Again',
    '[00:05.00]故事的小黄花',
  ].join('\n');
  const result = parseLrc(lrc);
  assert.equal(result.instrumental, false);
  assert.equal(result.lines.length, 6);
  assert.equal(result.lines[0].text, '作词 : 周杰伦');
  assert.equal(result.lines[3].text, '制作人 : 周杰伦');
  assert.equal(result.lines[5].text, '故事的小黄花');
});

// ───────────────────────────── 实体 / BOM / 换行 / 增强标签 ─────────────────────────────

test('HTML 实体解码：&#58; &#x3A; &amp; &quot; &#39; &lt; &gt; &nbsp;，不二次解码', () => {
  assert.equal(decodeHtmlEntities('作词&#58; 周杰伦'), '作词: 周杰伦');
  assert.equal(decodeHtmlEntities('A&#x3A;B'), 'A:B');
  assert.equal(decodeHtmlEntities('Tom &amp; Jerry'), 'Tom & Jerry');
  assert.equal(decodeHtmlEntities('&quot;Hi&quot; &#39;there&#39;'), '"Hi" \'there\'');
  assert.equal(decodeHtmlEntities('&lt;tag&gt;'), '<tag>');
  assert.equal(decodeHtmlEntities('a&nbsp;b'), 'a b');
  assert.equal(decodeHtmlEntities('&amp;#58;'), '&#58;');
  assert.equal(decodeHtmlEntities('&unknown; &#xZZ; &#0;'), '&unknown; &#xZZ; &#0;');
  assert.equal(decodeHtmlEntities(''), '');
  assert.equal(decodeHtmlEntities('plain'), 'plain');

  const result = parseLrc('[ti:A&amp;B]\n[00:01.00]作词&#58; 周杰伦 &amp; 方文山');
  assert.equal(result.meta.title, 'A&B');
  assert.equal(result.lines[0].text, '作词: 周杰伦 & 方文山');
});

test('BOM、CRLF、CR、BOM 在每行开头、Buffer 输入', () => {
  const text = '\uFEFF[ti:标题]\r\n[00:01.00]第一行\r\n\uFEFF[00:02.00]第二行\r\n[00:03.00]第三行';
  const result = parseLrc(text);
  assert.equal(result.meta.title, '标题');
  assert.deepEqual(texts(result), ['第一行', '第二行', '第三行']);
  assert.deepEqual(times(result), [1000, 2000, 3000]);

  const fromBuffer = parseLrc(Buffer.from('[00:01.00]缓冲\n[00:02.00]输入', 'utf8'));
  assert.deepEqual(texts(fromBuffer), ['缓冲', '输入']);

  const bareCr = parseLrc('[00:01.00]A\r[00:02.00]B');
  assert.deepEqual(texts(bareCr), ['A', 'B']);
});

test('剥离 <mm:ss.xx> 增强标签（含 <mm:ss.xxx>），并去掉正文内残留的 [mm:ss.xx]', () => {
  assert.equal(stripEnhancedTags('Hello <00:01.00>world <00:02.50>'), 'Hello world ');
  const result = parseLrc(
    [
      '[00:01.00]<00:01.00>Hello <00:01.50>world<00:02.00>',
      '[00:03.00]<00:03.000>三毫秒增强<00:03.500>标签',
      '[00:04.00]正文里[00:04.50]的时间戳不新增行',
      '[00:05.00]<00:05.25>带 <3 和 <unknown> 的文本',
    ].join('\n'),
  );
  assert.deepEqual(texts(result), ['Hello world', '三毫秒增强标签', '正文里的时间戳不新增行', '带 <3 和 <unknown> 的文本']);
  assert.deepEqual(times(result), [1000, 3000, 4000, 5000]);
});

// ───────────────────────────── 翻译 / 罗马音对齐 ─────────────────────────────

test('翻译对齐：±150ms 内匹配，优先最近；超出容差不使用；无时间戳的翻译被忽略', () => {
  assert.equal(ALIGN_TOLERANCE_MS, 150);
  const result = parseLrc(
    ['[00:01.00]A', '[00:02.00]B', '[00:03.00]C', '[00:04.00]D', '[00:04.00]E', '[00:05.00]F', '[00:06.00]G'].join('\n'),
    {
      translationText: [
        '[00:00.900]a-100',
        '[00:02.200]b-200-越界',
        '[00:03.140]c-140',
        '[00:03.900]d-early',
        '[00:04.100]d-late',
        '[00:05.150]f-150-边界',
        '[00:06.151]g-151-越界',
        '这是一行没有时间戳的翻译',
        '[00:01.00]',
      ].join('\n'),
    },
  );
  assert.deepEqual(result.lines.map((line) => line.translation), ['a-100', '', 'c-140', 'd-early', 'd-early', 'f-150-边界', '']);
});

test('翻译对齐：乱序翻译、一行多时间戳、HTML 实体、增强标签、重复时间戳', () => {
  const result = parseLrc(['[00:01.00]A', '[00:02.00]B', '[00:02.00]C'].join('\n'), {
    translationText: [
      '[00:02.10][00:01.00]Tom &amp; Jerry&#58; <00:01.00>ok<00:01.50>',
      '[00:02.00]<00:02.00>Second',
    ].join('\n'),
  });
  assert.deepEqual(result.lines.map((line) => line.translation), ['Tom & Jerry: ok', 'Second', 'Second']);
  // 翻译文本先按时间排序：00:01.00 的条目（第二个时间戳）与主行 1.00 精确匹配（diff 0 优先于 2.10）
  assert.deepEqual(parseTimedEntries('[00:02.00]x\n[00:01.00]y\n\n[00:01.00]').map((e) => [e.timeMs, e.text]), [[1000, 'y'], [2000, 'x']]);
});

test('翻译 / 罗马音各自独立对齐；缺失时为空串', () => {
  const result = parseLrc(['[00:01.00]君の名は', '[00:02.00]第二句'].join('\n'), {
    translationText: '[00:01.00]你的名字',
    romajiText: '[00:01.05]kimi no na wa\n[00:02.00]dai ni ku',
  });
  assert.deepEqual(result.lines, [
    { timeMs: 1000, text: '君の名は', translation: '你的名字', romaji: 'kimi no na wa' },
    { timeMs: 2000, text: '第二句', translation: '', romaji: 'dai ni ku' },
  ]);
});

test('翻译对齐：同一时间戳多条翻译取差值相同则取出现更早的一条；允许重复使用同一条翻译', () => {
  const result = parseLrc('[00:01.00]A\n[00:01.00]B\n[00:03.00]C', {
    translationText: '[00:01.00]T1\n[00:01.00]T2\n[00:02.90]C-early\n[00:03.10]C-late',
  });
  // 主行 1.00 与翻译 1.00 diff=0 → T1（更早）；C 与 2.90 / 3.10 都是 100ms → 取更早的 C-early
  assert.deepEqual(result.lines.map((line) => line.translation), ['T1', 'T1', 'C-early']);
});

// ───────────────────────────── 纯音乐 / 占位 ─────────────────────────────

test('纯音乐：常见标记行 → instrumental:true, lines:[]', () => {
  assert.equal(isInstrumentalMarker('纯音乐，请欣赏'), true);
  assert.equal(isInstrumentalMarker('Instrumental'), true);
  assert.equal(isInstrumentalMarker('Instrumental Music'), true);
  assert.equal(isInstrumentalMarker('纯音乐'), true);
  assert.equal(isInstrumentalMarker('此歌曲为没有填词的纯音乐，请您欣赏'), true);
  assert.equal(isInstrumentalMarker('钢琴曲：致爱丽丝'), false);
  assert.equal(isInstrumentalMarker('这是一句普通歌词'), false);

  for (const marker of ['纯音乐，请欣赏', '纯音乐', 'Instrumental', 'Instrumental Music', '此歌曲为没有填词的纯音乐，请您欣赏']) {
    const a = parseLrc(`[00:00.00]${marker}`);
    assert.equal(a.instrumental, true, marker);
    assert.deepEqual(a.lines, [], marker);
    assert.equal(a.synced, true, marker);
  }
});

test('纯音乐 + 制作信息 / 多个纯音乐标记行 → instrumental:true, lines:[]', () => {
  const mixed = parseLrc(['[00:00.00]纯音乐，请欣赏', '[00:01.00]作曲 : 某人', '[00:02.00]编曲 : 某人'].join('\n'));
  assert.equal(mixed.instrumental, true);
  assert.deepEqual(mixed.lines, []);
  assert.equal(mixed.synced, true);

  const repeated = parseLrc('[00:00.00]纯音乐，请欣赏\n[00:10.00]纯音乐，请欣赏');
  assert.equal(repeated.instrumental, true);
  assert.deepEqual(repeated.lines, []);

  // 只有制作信息、没有纯音乐标记 → 仍是普通行
  const creditsOnly = parseLrc('[00:00.00]作曲 : 某人\n[00:01.00]编曲 : 某人');
  assert.equal(creditsOnly.instrumental, false);
  assert.equal(creditsOnly.lines.length, 2);
});

test('占位提示（暂无歌词等）→ lines:[], instrumental:false，方便上层继续回退', () => {
  assert.equal(isPlaceholderMarker('暂无歌词'), true);
  for (const marker of ['暂无歌词', '歌词暂未收录', 'No lyrics', '歌词加载失败']) {
    const r = parseLrc(`[00:00.00]${marker}`);
    assert.deepEqual(r.lines, [], marker);
    assert.equal(r.instrumental, false, marker);
    assert.equal(r.synced, false, marker);
  }
  // 正常歌词里出现「暂无歌词」但还有别的行时，不当作占位
  const mixed = parseLrc('[00:00.00]暂无歌词\n[00:01.00]真正的歌词');
  assert.equal(mixed.lines.length, 2);
  assert.equal(mixed.instrumental, false);
});

// ───────────────────────────── 退回纯文本 / parsePlainLyrics ─────────────────────────────

test('parseLrc：没有任何带时间轴的行时退回纯文本（保留已解析元数据）', () => {
  const result = parseLrc(['[ti:标题]', '[ar:歌手]', '', '第一句', '第二句', '第一句'].join('\n'));
  assert.equal(result.synced, false);
  assert.equal(result.instrumental, false);
  assert.deepEqual(result.meta, { title: '标题', artist: '歌手', album: '', by: '', offsetMs: 0 });
  assert.deepEqual(result.lines, [
    { timeMs: 0, text: '第一句', translation: '', romaji: '' },
    { timeMs: 0, text: '第二句', translation: '', romaji: '' },
    { timeMs: 0, text: '第一句', translation: '', romaji: '' },
  ]);
});

test('parseLrc：有带时间轴歌词时忽略无时间戳行与无时间戳翻译', () => {
  const result = parseLrc('作词 : 某人\n[00:01.00]真正歌词\n无时间戳的一行', { translationText: '没有时间戳的翻译\n[00:01.00]真实翻译' });
  assert.deepEqual(texts(result), ['真正歌词']);
  assert.equal(result.lines[0].translation, '真实翻译');
  assert.equal(result.synced, true);
});

test('parseLrc：空输入/异常输入/仅元数据', () => {
  for (const input of [null, undefined, '', '   \n\n  ', {}, [], { toString: () => '[00:01.00]x' }]) {
    const r = parseLrc(input);
    assert.deepEqual(r.lines, []);
    assert.equal(r.synced, false);
    assert.equal(r.instrumental, false);
    assert.deepEqual(r.meta, { title: '', artist: '', album: '', by: '', offsetMs: 0 });
  }
  const metaOnly = parseLrc('[ti:只有标题]\n[ar:歌手]');
  assert.deepEqual(metaOnly.lines, []);
  assert.equal(metaOnly.synced, false);
  assert.equal(metaOnly.meta.title, '只有标题');

  // 非法的 options / 翻译文本不应抛错
  assert.doesNotThrow(() => parseLrc('[00:01.00]A', null));
  const weird = parseLrc('[00:01.00]A', { translationText: 123, romajiText: {} });
  assert.equal(weird.lines[0].translation, '');
  assert.equal(weird.lines[0].romaji, '');
});

test('parseLrc：畸形输入健壮（不抛错）', () => {
  const result = parseLrc(['[00:xx.yy]坏时间戳', '[00:01.0000]四位小数', '[[[00:02.00]]]', '[00:03.00]正常', '[999:99.999]极大时间', '[00:04.00][00:05.00]多时间', '纯文本'].join('\n'));
  assert.equal(result.synced, true);
  assert.deepEqual(times(result), [3000, 4000, 5000, 999 * 60000 + 99000 + 999]);
  // 文本里残留的未识别时间戳标签会被剥离
  assert.deepEqual(texts(result), ['正常', '多时间', '多时间', '极大时间']);
  assert.equal(TIMESTAMP_PROBE_RE.test('[00:01.00]x'), true);
  assert.equal(TIMESTAMP_PROBE_RE.test('[00:xx.yy]x'), false);
});

test('parsePlainLyrics：逐行解析、去空行、解码实体、剥离时间戳标签、读取元数据', () => {
  const result = parsePlainLyrics('\uFEFF[ti:标题]\r\n[ar:歌手]\r\n\r\n第一句 &amp; 第二句\r\n[00:01.00]带时间戳也当纯文本\r\n[Chorus]\r\n[Verse 1: Jay]\r\n纯音乐，请欣赏');
  // 纯音乐标记与普通行混合 → 不是纯音乐，全部作为普通行
  assert.equal(result.synced, false);
  assert.equal(result.instrumental, false);
  assert.deepEqual(result.meta, { title: '标题', artist: '歌手', album: '', by: '', offsetMs: 0 });
  assert.deepEqual(texts(result), ['第一句 & 第二句', '带时间戳也当纯文本', '[Chorus]', '[Verse 1: Jay]', '纯音乐，请欣赏']);
  for (const line of result.lines) {
    assert.equal(line.timeMs, 0);
    assert.equal(line.translation, '');
    assert.equal(line.romaji, '');
  }
});

test('parsePlainLyrics：纯音乐 / 占位 / 空 / 异常输入', () => {
  const inst = parsePlainLyrics('纯音乐，请欣赏');
  assert.equal(inst.instrumental, true);
  assert.deepEqual(inst.lines, []);
  assert.equal(inst.synced, false);

  const instEn = parsePlainLyrics('Instrumental');
  assert.equal(instEn.instrumental, true);
  assert.deepEqual(instEn.lines, []);

  const instCredit = parsePlainLyrics('纯音乐，请欣赏\n作曲 : 某人');
  assert.equal(instCredit.instrumental, true);
  assert.deepEqual(instCredit.lines, []);

  const placeholder = parsePlainLyrics('暂无歌词');
  assert.equal(placeholder.instrumental, false);
  assert.deepEqual(placeholder.lines, []);

  for (const input of [null, undefined, '', '  \n ', {}, 42]) {
    const r = parsePlainLyrics(input);
    assert.equal(r.synced, false);
    assert.equal(r.instrumental, false);
    assert.deepEqual(r.meta, { title: '', artist: '', album: '', by: '', offsetMs: 0 });
  }
  assert.deepEqual(parsePlainLyrics('  唯有一行  ').lines, [{ timeMs: 0, text: '唯有一行', translation: '', romaji: '' }]);
});

// ───────────────────────────── 真实形态样例 ─────────────────────────────

test('真实形态：网易云「晴天」风格 LRC（含制作信息、毫秒三位、翻译空行）', () => {
  const lrc = [
    '[00:00.000] 作词 : 周杰伦',
    '[00:01.000] 作曲 : 周杰伦',
    '[00:02.000] 编曲 : 周杰伦',
    '[00:28.900]故事的小黄花',
    '[00:32.380]从出生那年就飘着',
    '[00:35.870]童年的荡秋千',
    '[04:22.430]但故事的最后你好像还是说了拜',
  ].join('\n');
  const tlyric = [
    '[00:00.950]',
    '[00:28.950]The little yellow flower',
    '[00:32.380]Drifting since the day I was born',
    '[00:40.000]',
  ].join('\n');
  const result = parseLrc(lrc, { translationText: tlyric });
  assert.equal(result.lines.length, 7);
  assert.equal(result.lines[0].text, '作词 : 周杰伦');
  assert.equal(result.lines[1].timeMs, 1000);
  assert.equal(result.lines[3].timeMs, 28900);
  assert.equal(result.lines[3].text, '故事的小黄花');
  // 翻译 28.950 与 28.900 差 50ms → 命中；32.380 精确命中
  assert.equal(result.lines[3].translation, 'The little yellow flower');
  assert.equal(result.lines[4].translation, 'Drifting since the day I was born');
  assert.equal(result.lines[6].translation, '');
  assert.equal(result.meta.title, '');
});

test('真实形态：QQ 音乐风格（[offset:0]、空 by、行首 [mm:ss.xx] 与首行标题）', () => {
  const result = parseLrc(
    [
      '[ti:晴天]',
      '[ar:周杰伦]',
      '[al:叶惠美]',
      '[by:]',
      '[offset:0]',
      '[00:00.00]晴天 - 周杰伦 (Jay Chou)',
      '[00:02.25]词：周杰伦',
      '[00:29.26]故事的小黄花',
    ].join('\n'),
  );
  assert.deepEqual(result.meta, { title: '晴天', artist: '周杰伦', album: '叶惠美', by: '', offsetMs: 0 });
  assert.deepEqual(times(result), [0, 2250, 29260]);
  assert.equal(result.lines[0].text, '晴天 - 周杰伦 (Jay Chou)');
  assert.equal(result.lines[1].text, '词：周杰伦');
});

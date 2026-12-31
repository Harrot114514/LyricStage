# LyricStage 歌词引擎与来源说明（lyrics-engine）

> 对应契约：[docs/CONTRACT.md](./CONTRACT.md) §2、§3.2、§7。
> 负责模块：`src/lrc.js`、`src/providers/**`、`src/lyrics-service.js`、`test/lrc.test.js`、`test/lyrics-service.test.js`。
> 全部使用 Node 内置 `fetch`（Node ≥ 20，当前 Node 24），没有新增任何 npm 依赖。

---

## 1. 概览

```
LRC 文本 ──► parseLrc / parsePlainLyrics ──► { lines, synced, instrumental, meta }
                                                │
网易云 / LRCLIB /（可选）QQ ──► providers ──► LyricsService ──► normalized bundle
                                                │
playlist track ──► resolve(track) ──► 搜索候选 → 打分 → 逐个 fetch → 两阶段回退
```

- **默认可用来源**：`netease`（网易云音乐）、`lrclib`（LRCLIB，通用回退）。
- **实验性来源**：`qq`（QQ 音乐）已实现但**默认不注册**，需设置 `LYRICSTAGE_ENABLE_QQ=1`；原因是搜索接口实测会间歇性 HTTP 500（见 §6.3）。
- **未纳入**：`kugou`、`kuwo`（接口实测不稳定/需签名，见 §6.4）；`listProviders()` 不会返回它们。

打开控制台「音源」页或 `GET /api/bootstrap` 时，`providers` 字段来自 `LyricsService.listProviders()`：

```json
[
  { "id": "netease", "name": "网易云音乐", "available": true },
  { "id": "lrclib", "name": "LRCLIB", "available": true }
]
```

`available:false` 表示该来源正处于**熔断冷却期**（连续 3 次瞬时失败后冷却 60s，自动恢复）。设置 `LYRICSTAGE_DISABLE_PROVIDERS` 可在启动时直接不注册某来源。

---

## 2. 文件与导出

| 文件 | 内容 |
|---|---|
| `src/lrc.js` | `parseLrc`、`parsePlainLyrics` 及若干解析辅助（`decodeHtmlEntities`、`stripEnhancedTags`、`isInstrumentalMarker`、`isPlaceholderMarker`、`parseTimedEntries`、`parseOffsetValue` 等） |
| `src/lyrics-service.js` | `LyricsService` 类、匹配评分函数、缓存/并发/熔断实现 |
| `src/providers/http.js` | `requestJson`（8s 超时 + AbortController + 中文错误）、`createLyricsError`、URL/时长/字符串工具 |
| `src/providers/netease.js` | 网易云搜索 / 歌词 / 详情 |
| `src/providers/lrclib.js` | LRCLIB 搜索 / 按 ID 获取 |
| `src/providers/qq.js` | QQ 音乐（可选）：搜索、详情、musicu 歌词 + legacy 兜底 |
| `src/providers/index.js` | 来源注册表（默认 netease、lrclib；`LYRICSTAGE_ENABLE_QQ=1` 时加 qq） |
| `test/lrc.test.js` | LRC 解析 27 项单测 |
| `test/lyrics-service.test.js` | 评分 / 回退 / 缓存 / 并发 / 超时 / 熔断 / QQ / 搜索排序等 60 项 mock 单测 + 5 项联网测试（默认跳过） |

### 2.1 加载方式

`src/server.js` 现有写法可直接使用：

```js
const { LyricsService } = require('./lyrics-service');
const lyricsService = new LyricsService({ cacheDir: paths.LYRIC_CACHE_DIR, logger });
```

同时兼容直接 require 与工厂函数（都是同一个类）：

```js
const LyricsService = require('./lyrics-service');          // 类本身
const { LyricsService, createLyricsService } = require('./lyrics-service');
const svc = createLyricsService({ cacheDir, logger });      // 等价于 new LyricsService(...)
```

### 2.2 `LyricsService` 构造参数

```js
new LyricsService({
  cacheDir,          // 磁盘缓存目录；缺省为 <项目>/data/cache/lyrics
  logger,            // 可选；主 logger（带 child）或 child 风格 logger 均可（自动 child('lyrics')）
  fetchImpl,         // 可选；测试注入的 fetch 兼容函数；缺省 globalThis.fetch
  env,               // 可选；默认 process.env（用于 LYRICSTAGE_* 环境变量）
  // 以下为可选调优项（一般不用传）：
  cacheTtlMs,        // 默认 7 天
  negativeTtlMs,     // 负缓存 TTL，默认 10 分钟
  searchCacheTtlMs,  // 搜索内存缓存，默认 3 分钟
  resolveCacheTtlMs, // 解析结果内存缓存，默认 5 分钟
  requestTimeoutMs,  // 每个上游请求超时，默认 8000ms（别名 timeoutMs）
  candidateLimit,    // 解析时每个来源的候选池大小，默认 100
  candidatesToFetch, // 每来源每轮最多 fetch 的候选数，默认 4
  failureThreshold,  // 熔断阈值，默认 3 次连续瞬时失败
  circuitCooldownMs, // 熔断冷却，默认 60000ms
  maxMemoryEntries,  // 内存表最大条数，默认 300（简单 FIFO 淘汰）
  now,               // 可选时钟函数（测试 TTL 用），默认 Date.now
});
```

### 2.3 方法一览（与契约一致）

```js
listProviders()
// -> [{ id, name, available }]（同步）

async search(providerId, query, { limit = 8 } = {})
// -> [{ provider, providerName, id, title, artist, album, durationMs, albumArt }]
// 与 resolve 共用匹配逻辑：内部拉候选池（网易云 100 / LRCLIB 20 / QQ 30）→ 按歌名/歌手/版本词重排 → 返回前 limit 条
// providerId 为空时默认 'netease'；limit 夹在 1..20；未知/禁用来源抛 PROVIDER_ERROR

async fetchById(providerId, id)
// -> normalized bundle；失败抛 Error，err.code = 'LYRIC_NOT_FOUND' | 'PROVIDER_ERROR'
// 可选第三参 { force: true } 用于强制刷新（额外能力，不影响契约签名）

async resolve(track, { providerHint, preferredProvider = 'auto' } = {})
// -> bundle + { matched: true, score, attempts } | null；任何来源错误都不会抛出
// 可选 { force: true } 额外能力
```

**normalized bundle**（`fetchById` 与 `resolve` 的结果）：

```js
{
  provider: 'netease', providerName: '网易云音乐', id: '186016',
  title: '晴天', artist: '周杰伦', album: '叶惠美',
  durationMs: 269000, albumArt: 'https://p2.music.126.net/...jpg',
  lines: [{ timeMs: 0, text: '作词 : 周杰伦', translation: '', romaji: '' }, ...],
  synced: true, instrumental: false,
  rawLrc: '[00:00.000] 作词 : 周杰伦\n...',
  fetchedAt: 1767_000_000_000,
  // 以下为附加字段（controller 当前忽略，不影响契约字段）：
  offsetMs: 0,                       // 来自 LRC [offset:]；行时间未平移
  meta: { title, artist, album, by, offsetMs },
}
```

- `fetchById` 的 `LYRIC_NOT_FOUND`：该 ID 没有可用歌词（含纯文本为空、仅占位提示）；`PROVIDER_ERROR`：网络/HTTP/风控/返回格式/无效 ID/未注册来源等。错误信息均为中文，可直接展示或写日志。
- `resolve` 成功时会**扁平化**返回 bundle + `matched:true`、`score`、`attempts`，直接可交给 `controller._applyLyric`。
- `attempts` 元素：`{ provider, providerName, ok, reason }`；成功项 `reason:null`；失败项 `reason` 为中文诊断，例如：
  - `搜索失败：网易云音乐搜索接口返回 HTTP 500（服务暂时不可用）`
  - `搜索失败：网易云音乐搜索接口返回超时（8000ms）`
  - `搜索失败：网易云音乐搜索接口返回错误（code=-460）（触发风控，请稍后再试或更换网络）`
  - `未找到候选歌曲`
  - `候选匹配度不足（最高分 41.2：晴天娃娃 - 江语晨，149s）`
  - `仅有降级候选（最高分 88：Cherry Wine (Live) - Hozier，240s）`
  - `候选歌词不可用：Young - Vacations，189s：网易云音乐没有该歌曲的歌词`
  - `仅找到未同步歌词（纯文本/纯音乐），未被采用`
  - `网易云音乐暂时不可用（近期连续失败，熔断冷却中）`

---

## 3. LRC 解析规则（`src/lrc.js`）

### 3.1 `parseLrc(lrcText, { translationText, romajiText } = {})`

返回：`{ lines: [{ timeMs, text, translation, romaji }], synced, instrumental, meta: { title, artist, album, by, offsetMs } }`。

| 规则 | 说明 |
|---|---|
| 时间戳 | 支持 `[mm:ss.xx]`、`[mm:ss.xxx]`、`[mm:ss]`、`[mm:ss:xx]`（小数位 1 位按百毫秒、2 位按十毫秒、3 位按毫秒；分钟 1–3 位） |
| 一行多时间戳 | 行首连续的时间戳（如 `[00:10.00][00:20.00]副歌`）展开成多行，同一文本多次出现 |
| 时间戳位置 | 只有**行首**（允许空白间隔）的时间戳决定歌词行时间；正文里的 `[mm:ss.xx]` 与 `<mm:ss.xx>` 增强标签被剥离，不会新增行 |
| 空行/纯空白 | 忽略 |
| 只有时间戳没有文字的行 | 丢弃（间奏时保持上一句，适合直播叠加）；如需空行提示请在皮肤层处理 |
| 重复时间行 | 全部保留，不合并、不去重；排序按 `timeMs` 升序，同一时间（及一行多时间戳展开后）保持出现顺序（稳定排序） |
| 无时间戳的非元数据行 | 若文件有带时间轴歌词则忽略；若完全没有带时间轴的行，则整份文本退回 `parsePlainLyrics` 并保留已解析的元数据 |
| 元数据 | `[ti:]`→title、`[ar:]`→artist、`[al:]`→album、`[by:]`→by、`[offset:]`→offsetMs；`[length:][re:][ve:][au:][tool:][encoding:][language:][id:][hash:][total:][sign:][qq:][kana:][lyricist:][composer:][arranger:][producer:][lyric:][music:]` 等已知标签被忽略（不进入歌词）；未知 `[xxx:yyy]`（如 `[Verse 1: ...]`）在纯文本退回时才保留 |
| `[offset:]` | 解析为毫秒整数到 `meta.offsetMs`（支持 `+500` / `-350` / `300ms` / `1.5s`），**不会平移任何行时间**；由上层/播放器统一应用 `effectivePosition = positionMs - offsetMs` |
| 制作信息行 | `作词 : 周杰伦`、`作曲：…`、`编曲 : …`、`制作人 : …` 等是**普通歌词行**，保留并参与当前句显示；不当作元数据/纯音乐 |
| HTML 实体 | 全部文本（歌词、翻译、罗马音、元数据）单次解码：`&#58;` / `&#x3A;`→`:`、`&amp;`→`&`、`&quot;`、`&#39;`/`&apos;`、`&lt;`、`&gt;`、`&nbsp;` 等；`&amp;#58;` 不会二次解码 |
| BOM / 换行 | 去 BOM（文件头与每行行首）、`\r\n` / `\r` 统一为 `\n`、`\u00a0`→空格、零宽字符清理；支持 `Buffer` 输入 |
| 纯音乐标记 | 当所有带时间轴行（允许混入制作信息行）都是纯音乐标记时 → `instrumental:true, lines:[]`；识别：`纯音乐`、`纯音乐，请欣赏`、`此歌曲为没有填词的纯音乐，请您欣赏`、`Instrumental`、`Instrumental Music`、`纯音乐版` 等 |
| 占位提示 | 全部为 `暂无歌词`、`歌词暂未收录`、`歌词加载失败`、`No lyrics` 等（允许混入制作信息）→ `lines:[], synced:false, instrumental:false`，便于 `resolve` 继续换源/换候选 |
| 翻译 / 罗马音对齐 | 各自按时间戳解析，与主行按最近时间匹配，容差 **±150ms（含边界）**；同一主行可复用同一条翻译；差值相同取出现更早的；无时间戳的翻译/罗马音文本不使用；空文本翻译行忽略；翻译/罗马音行同样剥离增强标签并解码实体 |
| 异常输入 | `null`/`undefined`/对象/数组/空串等返回空结果；畸形时间戳（`[00:xx.yy]`、四位小数等）不抛错，按无时间戳文本/忽略处理 |
| 空结果 | `{ lines: [], synced: false, instrumental: false, meta: { title:'', artist:'', album:'', by:'', offsetMs: 0 } }` |

> 说明：LRC 规范里 `[offset:]` 的“正负方向”各家播放器理解不完全一致；LyricStage 不猜测，只暴露原始数值，行时间保持文件字面值。`controller.js` 当前只使用配置里的 `lyricOffsetMs`；如需把 LRC 自带的 `[offset:]` 也叠加进去，可在 controller 中读取 `bundle.offsetMs` / `bundle.meta.offsetMs`（本服务已提供）。

### 3.2 `parsePlainLyrics(text)`

返回 `{ lines, synced:false, instrumental, meta }`。

- 逐行清理（去 BOM/首尾空白/增强时间戳标签、解码 HTML 实体、合并空白）；空行忽略；行顺序保留。
- 每行：`{ timeMs: 0, text, translation: '', romaji: '' }`（**纯文本没有时间轴，timeMs 统一为 0，`synced:false`**）。
- 已知 `[ti:][ar:][al:][by:][offset:]` 等标签进入 `meta` 并被消费；`[Chorus]`、`[Verse 1: Jay]` 等保留为文本行。
- 全部行都是纯音乐标记（允许混入制作信息）→ `instrumental:true, lines:[]`。
- 全部行都是占位提示 → `lines:[], instrumental:false`。
- 空/异常输入返回空结果与默认 `meta`。

---

## 4. 匹配与回退算法（`src/lyrics-service.js`）

### 4.1 标题归一化与相似度

1. `normalizeForMatch`：NFKC（全角→半角）、小写、NFD 去除变音符号、去引号、`&`→`and`、`×`→`x`、合并空白。
2. 标题键（`titleKeys`）：核心标题（去括号内容、去 `feat./ft./featuring` 后缀、去尾部 `- … Remix/Live/Acoustic/Remaster/…` 版本后缀、去标点）+ 完整标题 + 破折号分段（仅中文分段，如 `周杰伦-晴天` → `周杰伦`、`晴天`）。
3. 相似度：字符 bigram Dice 系数（中英文通用）。若一方是另一方的包含关系：
   - 多余部分「无害」（曲目歌手名、版本词、`official/audio/lyrics/版` 等修饰）→ 记 0.98（如 `晴天` vs `晴天 (原唱 周杰伦)`、`Shape of You` vs `Shape of You Ed Sheeran`、`晴天` vs `晴天 - Live`）；
   - 多余部分是实义字符 → 相似度**封顶 0.7**，视为不同歌（`Battle Cries` vs `Battle`、`Idea 10` vs `Idea 1`、`晴天` vs `晴天娃娃`、`Lemon` vs `Lemonade`、`A Thousand Years` vs `… Pt. 2`）。
4. 标题门槛：`titleSim ≥ 0.8`；低于此值的候选不进入任何一轮（避免短标题/相似歌名误配）。

**标题分** = `titleSim × 60`（最高 60）。

### 4.2 歌手匹配（`artistMatch`）

先归一化并去括号（`周杰伦 (Jay Chou)` → 同时保留整体与去括号形式），按 `, ， 、 / & ; + and feat. ft. featuring` 拆成多个歌手。

| 情形 | 分数 | state |
|---|---|---|
| 全串相等 / 歌手集合完全一致 | 25 | `match` |
| 有共同歌手（子集：如曲目 `周杰伦`，候选 `周杰伦 / 费玉清`） | 22 | `match` |
| 部分交集（多歌手各出现一部分） | 18 | `match` |
| 全串包含（如曲目 `周杰伦`，候选 `周杰伦小公举`；`周杰伦 (Jay Chou)` vs `Jay Chou`） | 21 | `match` |
| 模糊相似（bigram Dice / 字符 Jaccard 最大值 ≥ 0.45；如 `周杰伦` vs `周杰倫` ≈ 0.5） | 18 × sim | `partial` |
| 明显不符（相似度 < 0.45；如 `周杰伦` vs `RyaVocal`） | −12 | `mismatch` |
| 任一方缺歌手 / 占位值（`未知歌手`、`Unknown Artist`、`群星` 等） | 0 | `unknown` |

`未知歌手` 等占位值在 `resolve` 入口会被归一为空，按“未知”处理（neutral，不扣分）。
**`clean` 要求歌手 `match` 或 `unknown`；`partial` / `mismatch` 只能作为降级候选。**

### 4.3 时长

| 两侧时长差（毫秒） | 加分 | 说明 |
|---|---|---|
| ≤ 3000 | +15 | ±3s 内加分 |
| 3001–6000 | +5 | |
| 6001–10000 | 0 | |
| > 10000 | −20 | 同时标记 `durationConflict` → 不进入 clean |

任一侧缺失/为 0 → 0 分、不算冲突。候选时长来自搜索结果（网易云 `dt`、LRCLIB `duration` 秒×1000、QQ `interval` 秒×1000）。

### 4.4 版本词（`VERSION_PATTERNS`）

从**标题 + 专辑名**提取版本类别（曲目与候选各自提取），两侧不一致时扣分；除 `remaster` 外均标记 `versionConflict`（→ 不进入 clean）。

| 类别 | 权重（候选多出 / 曲目多出） | 识别示例 |
|---|---|---|
| `instrumental` | 45 / 30 | 纯音乐、伴奏、消音、KTV、Karaoke、Instrumental、钢琴版/钢琴曲、吉他版、乐器版、演奏版、纯享版、八音盒、古筝、二胡、小提琴、弦乐版、指弹、BGM、轻音乐、伴唱、无人声、Piano/Guitar Version、升调版伴… |
| `cover` | 35 / 25 | 原唱、翻唱、翻自、翻录、Cover、女声版、男声版、女生版、男生版、童声版、网友改编、改编、Reaction、深情版、史诗版、合唱版、对唱版、Duet、串烧、Medley、Mashup、重唱、Remake、英文版/中文版/国语版/粤语版/日语版/韩语版、English/Chinese/Japanese Version… |
| `live` | 12 / 10 | Live、现场、现场版、演唱会、音乐会、歌友会、巡演、In Concert |
| `acoustic` | 8 / 6 | Acoustic、不插电、Unplugged |
| `remix` | 25 / 15 | Remix、Mix、混音版、DJ、DJ版、Bootleg、Extended Mix |
| `sped` | 25 / 15 | Sped Up、Speed Up、Nightcore、Slowed、加速版、升调版、降调版、变速版、8D、环绕 |
| `edit` | 15 / 10 | 片段、试听版、铃声、高潮版、剪辑版、前奏、间奏、Short Version、Radio Edit、TV Size、Full Version |
| `demo` | 15 / 10 | Demo、小样、试唱、未发行 |
| `remaster` | 3 / 0 | Remaster(ed)、重制版、重录、典藏、无损、Hi-Res、母带版、高音质、修复版（**轻微扣分、不标记冲突**） |

> 例：`晴天 (Live)` 对录音室曲目 → 88 分（60+25+15−12）但 `clean:false`；`晴天 (钢琴版)` → 55 分且只能降级；`晴天 (原唱 周杰伦) / RyaVocal` → 26.8 分，连降级都不够；`晴天 (Remastered 2020) / 周杰伦` → 97 分且 clean。
> 曲目本身是 Live 时，Live 候选不扣分；反之录音室候选会被视为“缺失 Live 版本词”而只作降级。

### 4.5 总分与两阶段候选

```
rawScore = titleSim×60 + artistScore + durationScore − versionPenalty
score    = clamp(round(rawScore×10)/10, 0, 100)
clean    = titleSim ≥ 0.8 且 无版本冲突 且 歌手为 match/unknown 且 无时长冲突 且 score ≥ 60
downgrade= titleSim ≥ 0.8 且 score ≥ 50     （包含 clean）
```

**第一阶段（clean）**：按来源链顺序，只尝试各来源的 clean 候选（按 score 降序、同分按搜索原始顺序）。
- 拿到**同步歌词**（`synced:true && lines.length>0 && !instrumental`）→ 立即返回；
- 若拿到的是**纯文本**或**纯音乐**（`instrumental:true` 或 `synced:false`）→ 记为兜底，继续在其它 clean 候选/来源里找同步歌词；
- 所有来源的 clean 候选都尝试完后，若有兜底 → 直接返回兜底（**干净候选的纯文本/纯音乐优先于降级版本的同步歌词**，避免显示翻唱/伴奏的错误时间轴）。

**第二阶段（降级）**：仅当第一阶段既没有同步歌词、也没有任何兜底时，才在各来源（跳过本轮已熔断/出错的）按 score 降序尝试降级候选（翻唱、伴奏、Live、歌手明显不符、时长偏差大等）。同样是同步歌词优先、纯文本/纯音乐兜底；第二阶段每来源最多再 fetch 4 个候选。

补充：
- 每个来源每轮最多 fetch **4** 个候选（`candidatesToFetch`），全部失败后才会进入下一个 query / 下一轮；避免对上游刷请求。
- 候选来源为 `clean` 或 `downgrade` 的，才会进入 fetch；其余候选仅用于诊断（attempts 中给出最高分）。
- 某来源的**搜索**失败（网络/HTTP/风控/超时）会立即结束该来源本轮（不再尝试第二个 query），继续下一个来源。
- 某候选 fetch 遇到瞬时 `PROVIDER_ERROR`（超时/HTTP 5xx/解析失败等）会记录失败、结束该来源本轮（不再继续请求该来源），避免连续超时拖慢回退；`LYRIC_NOT_FOUND`（无歌词/占位）只跳过该候选继续下一个。
- 错误**不缓存**；失败的 resolve 不缓存（下次会重试）；成功结果内存缓存 5 分钟。

### 4.6 搜索 query 顺序

先 `title artist`（曲目有歌手时），再单独 `title`：
- 若第一条 query 的候选里有 clean 候选，则优先逐个 fetch 这些候选；
- 若第一条 query 没有 clean 候选，或 clean 候选全部 fetch 失败，则自动再搜一次 `title`，合并候选（按 id 去重）后继续；
- 若带歌手查询已能锁定的候选（常见情况）则不会发起第二次搜索。
- 来源查询格式：
  - 网易云：`s=晴天 周杰伦`，解析时 `limit=100`（一次拉满候选池）、`offset=0`；
  - LRCLIB：`track_name=晴天&artist_name=周杰伦`（标题 query 时只带 `track_name`）；
  - QQ（启用时）：`w=晴天 周杰伦`，解析时 `n=30`。

### 4.7 来源优先链

```
若 preferredProvider 非 auto 且已注册 → 先试它
若 providerHint 已注册                 → 接着试它
再按默认顺序：netease → lrclib →（若启用）qq → 其他已注册来源
去重
```

- `preferredProvider` 是**优先而不是独占**：例如设为 `lrclib` 时先试 LRCLIB，失败仍会回退到网易云；`auto` 表示按 hint + 默认顺序。
- `providerHint` 为 `spotify`、`qq`（未启用时）等未注册来源会被忽略。
- 兼容旧环境变量名 `LYRICSTAGE_DISABLED_PROVIDERS`（与 `LYRICSTAGE_DISABLE_PROVIDERS` 等价，逗号/空白分隔）。

### 4.8 默认顺序说明

契约写的是 `netease → lrclib → qq → kugou → kuwo`。当前 `kugou`、`kuwo` 未注册被自动跳过；`qq` 只有显式开启才注册。因此默认实际链路为 `netease → lrclib`；启用 QQ 后为 `netease → lrclib → qq`。

### 4.9 手动搜索排序（`search`，用于搜索框与手动锁定）

`search(providerId, query, { limit })` 与 `resolve` 共用同一套标题 / 歌手 / 版本词 / 时长规则，但输入是**自由文本**而不是曲目元数据：

1. **候选池**：网易云一次拉 100 条（`searchForQuery`，`limit=100`）；LRCLIB 用 `q=<query>` 拉最多 20 条；QQ 拉最多 30 条。不再直接返回上游 top N。
2. **查询解析**（`parseSearchQuery`）：把查询里的版本词（Live / 钢琴版 / 原唱 / 英文版 / Remix / 伴奏…）摘出来，剩下的 token 枚举成多种「歌名 / 歌手」解释：
   - `晴天 周杰伦` → `{title:'晴天', artist:'周杰伦'}`、`{title:'周杰伦', artist:'晴天'}`、整串作为歌名等；
   - `周杰伦 晴天`（歌手在前）同样覆盖；
   - `Shape of You Ed Sheeran` 等英文多词歌名通过枚举切分得到 `{title:'shape of you', artist:'ed sheeran'}`；
   - 版本词会追加回歌名：`晴天 周杰伦 Live` → `{title:'晴天 (live)', artist:'周杰伦'}`，使 Live 候选优先、录音室版因缺失 Live 词降分；`Lemon English Version` 同理偏向英文版；
   - 无实义 token 的查询（纯标点 / 纯版本词）不做评分，退回上游原始顺序。
3. **打分**：每个候选对全部解释调用 `scoreCandidate` 取最高分（同分时偏好 `clean`、歌手匹配度更高的解释）；查询时长恒为 0。因此：
   - 标题精确 + 歌手匹配 + 无版本冲突 → 60 + 25 = 85（clean）；
   - 歌手包含（如 `周杰伦小公举` 对 `周杰伦`）→ 60 + 21 = 81（clean）；
   - 同歌手 Live 版 → 60 + 25 − 12 = 73（降级）；歌手不符 → 60 − 12 = 48；带「原唱 / 女声版」的翻唱 → 60 − 12 − 35 = 13；钢琴版 + 原唱标注 ≈ 0。
4. **排序**：`score` 降序 → `clean` 优先 → `versionConflict` 少者优先 → 歌手匹配度（match > unknown > partial > mismatch）→ 内部热度 `pop`（仅网易云，0–100）降序 → 上游原始顺序。`pop` 只用于手动搜索同分兜底，不参与 `resolve`。
5. **截断与补全**：取前 `limit` 条（1..20），仅输出契约字段（`popularity` 等内部字段被剥离）。若前 `limit` 条中有缺少封面或时长的网易云候选，再批量请求一次歌曲详情补全（最多 8 首；失败则保持原值，不影响搜索）。
6. **LRCLIB 兜底**：若 `q` 全文搜索返回空，按查询的两种两段切分（`title=晴天, artist=周杰伦` 与 `title=周杰伦, artist=晴天`）依次走结构化 `track_name/artist_name` 查询，命中即用。

**实测行为（2026-12-31）**：

| 查询 | 排序结果（前几条） |
|---|---|
| `search('netease', '晴天 周杰伦', {limit:8})` | **1. 186016 晴天 / 周杰伦 / 叶惠美 / 269000ms**；2. 2160174878 晴天 / 周杰伦小公举；3. 185956 晴天(Live) / 周杰伦；4. 1400394251 晴天 (Live) / 周杰伦；5–8. 其它周杰伦 Live/现场版本。翻唱「原唱 周杰伦」、女声版、钢琴版、纯音乐版全部排在其后（limit=8 时不可见）。 |
| `search('netease', '周杰伦 晴天', {limit:3})` | 186016、2160174878、185956（原唱第一） |
| `search('netease', '晴天 周杰伦 Live', {limit:4})` | 185956、1400394251、2160718029、2137056531（Live 版优先；186016 降至其后） |
| `search('netease', 'Shape of You Ed Sheeran', {limit:5})` | 451703096 Shape of You / Ed Sheeran 第一，随后是其它 Ed Sheeran 版本/专辑 |
| `search('netease', 'Lemon 米津玄師', {limit:3})` | 536622304 Lemon / 米津玄師 第一 |
| `search('lrclib', '晴天 周杰伦', {limit:5})` | 7976416 晴天 / 周杰伦 第一，随后 34863997、31172261（周杰伦-晴天）等 |
| `search('lrclib', 'Shape of You Ed Sheeran', {limit:5})` | Shape of You / Ed Sheeran 第一 |

> ⚠️ **仅标题查询**：`search('netease', '晴天', {limit:8})` 的候选池取自网易云 100 条原始结果，而原唱 186016 在这种查询下最早出现在总第 281 位（实测 `offset=200` 列表的第 81 条，0-based index 80），不在池内；因此返回的是池内标题一致的其它版本（Lucky小爱、舟子、Jay 等，按 clean + 热度排序）。带歌手（任意顺序）即可把 186016 排到第一；`search('lrclib', '晴天')` 实测会把周杰伦原版排在前面（7976416、31856065、7920568、17787、17788）。这是网易云搜索排序的数据限制，不是匹配失败；UI 可提示“歌名 + 歌手”或切换 LRCLIB。

---

## 5. 缓存、并发、超时与熔断

### 5.1 磁盘缓存

- 位置：`cacheDir/<provider>-<id>.json`，例如：
  - `data/cache/lyrics/netease-186016.json`
  - `data/cache/lyrics/lrclib-7920568.json`
  - `data/cache/lyrics/qq-0039MnYb0qxYhV.json`（启用 QQ 时）
- 文件内容（正缓存）：
  ```json
  {
    "version": 1,
    "provider": "netease",
    "id": "186016",
    "bundle": { /* normalized bundle，含 lines/rawLrc/fetchedAt */ },
    "cachedAt": 1767180000000,
    "expiresAt": 1767784800000
  }
  ```
  TTL：`expiresAt - cachedAt = cacheTtlMs = 7 天`。`bundle.fetchedAt` 保留首次拉取时间；缓存命中时不会改变。
- 负缓存（`LYRIC_NOT_FOUND`）：
  ```json
  { "version": 1, "negative": true, "provider": "netease", "id": "9101",
    "code": "LYRIC_NOT_FOUND", "message": "网易云音乐没有该歌曲的歌词",
    "cachedAt": 1767180000000, "expiresAt": 1767180600000 }
  ```
  TTL 默认 10 分钟；命中时抛错的 `err.cached === true`。**`PROVIDER_ERROR`（网络/风控/超时）不写负缓存**，上游恢复后即可成功。
- 写入：先写同目录临时文件再 `rename` 原子替换；写失败只记 debug 日志、不影响返回。
- 读取：损坏/过期文件会被忽略并删除；读取前会等待进行中的 `clearCache` 删除任务，避免「刚清完又读到旧文件」。
- 跨实例生效：重启后新 `LyricsService` 可直接读磁盘缓存（单测覆盖）。

### 5.2 内存缓存

| 缓存 | Key | TTL | 说明 |
|---|---|---|---|
| fetch 正/负缓存 | `<provider>:<id>` | 7 天 / 10 分钟 | 返回深拷贝，调用方修改不影响缓存 |
| 公共搜索 | `pub\|<provider>\|<query>\|<limit>` | 3 分钟 | 缓存的是**重排后**的前 `limit` 条结果（深拷贝）；不同 `limit` 分开缓存；候选池本身不单独缓存 |
| 解析用搜索 | `track\|<provider>\|full/title\|<title>\|<artist>` | 3 分钟 | 复用搜索候选，减少上游请求 |
| 解析结果 | `resolve\|JSON([title, artist, album, durationMs, hint, preferred])` | 5 分钟 | 含 attempts；返回深拷贝 |

- 内存表上限 300 条（FIFO 淘汰）。
- 缓存中的 `bundle` 都是普通 JSON 数据；`cloneValue` 优先 `structuredClone`，回退 JSON。
- 搜索缓存只对成功结果写入；错误不缓存。

### 5.3 并发去重

- 同 key `fetchById` 并发：共享同一个进行中 Promise（`_inflightFetch`），只发一次上游请求；每个调用方拿到独立深拷贝。
- 同 key `resolve` 并发：共享进行中 Promise；同样的公共搜索/解析搜索也做 in-flight 合并（`_inflightResolve`、`_inflightSearch`）。
- `clearCache` / `force` 会清空相应 in-flight 表并自增 `_cacheEpoch`；清缓存前启动的旧请求即使晚到也不会把陈旧结果写回缓存。

### 5.4 清缓存（`clearCache`）

```js
await svc.clearCache('netease', '186016'); // 删除单条正/负缓存 + 清空内存搜索/解析缓存；返回删除的文件数
await svc.clearCache('netease');           // 删除该来源全部磁盘缓存文件（netease-*.json）
await svc.clearCache();                    // 删除全部磁盘缓存 + 全部内存缓存
```

- 函数本身不是 `async`：内存缓存与 in-flight 表**同步立即失效**；返回一个 `Promise<number>`（删除文件数）。
- `controller.refreshLyrics({force:true})` 里现有的 `this.lyricsService.clearCache?.(provider, id)` 未 `await` 也没问题：紧接着的 `resolve` 会等待 `_pendingClears` 完成磁盘删除再读盘，且内存已清空，因此一定重新请求。
- 清缓存也会清空 resolve/search 内存缓存，确保手动强制刷新时不会直接命中旧的解析结果。

### 5.5 请求超时

- 每个上游 HTTP 请求都通过 `AbortController` 限时，默认 **8000ms**（含响应体读取）；可用 `requestTimeoutMs` 调整。
- 超时错误：`<来源>请求超时（8000ms）`，归类 `PROVIDER_ERROR`、`transient:true`；不会写负缓存；`resolve` 会继续回退。
- 网易云歌词与详情并行；详情失败（含超时）只影响元数据补全（回退到 LRC 标签/空），不影响歌词本身。
- QQ 歌词 `musicu` 失败/为空时会再尝试 legacy 接口（顺序，不并行）；QQ 搜索对 HTTP 5xx/空响应重试一次（350ms 后）。

### 5.6 熔断

- 每个来源独立：`PROVIDER_ERROR` 且 `transient:true`（网络失败、超时、HTTP 非 2xx、空响应、非 JSON、上游业务错误码如 `-460`/`-462`、格式异常）计为失败；`LYRIC_NOT_FOUND`、无效 ID、未注册来源不计入。
- 连续失败达到 `failureThreshold`（默认 3）→ 该来源 `available:false` 冷却 `circuitCooldownMs`（默认 60s）。
- 冷却期内 `resolve` 不再请求该来源，attempts 记录 `…暂时不可用（近期连续失败，熔断冷却中）`；公共 `search` 抛 `PROVIDER_ERROR`（文案含“暂时不可用/熔断”）。
- 冷却结束自动恢复；某次成功请求会重置连续失败计数。
- 对网易云，搜索成功但歌词接口持续失败时，搜索成功会重置计数（不熔断，但每次 resolve 仍会在候选 fetch 失败后快速回退）；对 QQ，失败主要发生在搜索，能被熔断快速止损。

---

## 6. 来源适配器细节

### 6.1 网易云音乐（`netease`，默认启用）

| 用途 | 请求 |
|---|---|
| 搜索 | `GET https://music.163.com/api/cloudsearch/pc?s=<query>&type=1&limit=<n>&offset=0` |
| 歌词 | `GET https://music.163.com/api/song/lyric?id=<id>&lv=1&tv=1&rv=1`（`lrc` / `tlyric` / `romalrc`） |
| 详情 | `GET https://music.163.com/api/song/detail?ids=[<id>]`（补标题/歌手/专辑/封面/时长） |

- 请求头：桌面 Chrome UA、`Referer: https://music.163.com/`、`Accept: application/json`。无需 Cookie/登录。
- 搜索候选映射：`id`→歌曲数字 id（字符串）；`title`=`name`；`artist`=`ar[].name` 以 ` / ` 连接；`album`=`al.name`；`durationMs`=`dt`；`albumArt`=`al.picUrl`（统一升级 `https://`）；`popularity`=`pop`（内部字段，仅手动搜索同分兜底）。
- 歌词响应：
  - 正常：`lrc.lyric` 主歌词（可含 `[ti:][ar:]` 与制作信息）；`tlyric.lyric` 翻译；`romalrc.lyric` 罗马音；交给 `parseLrc`，翻译/罗马音按 ±150ms 对齐（网易云翻译时间戳可能比主歌词晚约 50ms；空翻译行被忽略）。
  - 纯音乐：`{ nolyric: true }`（无 `lrc`）→ bundle `instrumental:true, lines:[], synced:false, rawLrc:''`；或 `lrc` 内容为「纯音乐，请欣赏」→ `instrumental:true, synced:true, lines:[]`。
  - 无歌词：`uncollected:true` 或 `lrc.lyric` 为空 → `LYRIC_NOT_FOUND`（`网易云音乐暂未收录该歌曲歌词` / `网易云音乐没有该歌曲的歌词`）；若 `lrc` 只有「暂无歌词」等占位行 → `LYRIC_NOT_FOUND`（构建 bundle 时判定）。
  - 风控/错误：`code=-460/-462` → `PROVIDER_ERROR`（`…返回错误（code=-460）（触发风控，请稍后再试或更换网络）`）；HTTP 5xx/空响应/非 JSON 同理。
- **实测重点（2026-12）**：`cloudsearch/pc?s=晴天 周杰伦&type=1&limit=10` 的前 30 条被翻唱、`晴天 (原唱 周杰伦)` 标注、AI 生成歌曲、钢琴/吉他/女声/纯音乐版本占据，**原唱 186016 在 `limit=100` 时排在第 70 位**。因此解析时一次取 100 条候选，靠歌手 + 时长 + 版本词重排后，186016 以 100 分（标题 60 + 歌手 25 + 时长 15）排第一并被首个 fetch。
- 公共搜索（控制台搜索框 / 手动锁定）：`searchForQuery` 内部固定拉 `limit=100` 的候选池，交给 `LyricsService.search` 按 §4.9 的查询解析 + 匹配规则重排后返回前 `limit` 条。因此 `search('netease','晴天 周杰伦',{limit:8})` 的第 1 条是 **186016**，而不是上游原始第 1 条 `晴天 (原唱 周杰伦) / RyaVocal`。若前 `limit` 条里存在缺少封面或时长的候选，`enrich()` 会用 `/api/song/detail?ids=[a,b,...]` 批量补全一次（最多 8 首，失败忽略）。
- 解析用搜索（`searchTrack`）仍取 100 条候选直接交给 `resolve` 打分；公共搜索与解析搜索各自独立计数/缓存。
- 详情接口与搜索接口字段形态不同（详情是 `artists/album/duration`，搜索是 `ar/al/dt`），适配器都兼容；详情失败自动降级用 LRC 元数据补 title/artist/album（时长/封面为 null）。

### 6.2 LRCLIB（`lrclib`，默认启用）

- 公共搜索：`GET https://lrclib.net/api/search?q=<query>`（自由文本，最多 20 条）→ 交给 `LyricsService.search` 重排（`searchPoolSize=20`）；若 `q` 返回空，按查询的两种两段切分依次用结构化 `track_name/artist_name` 兜底（见 §4.9）。
- 解析用结构化搜索：`GET https://lrclib.net/api/search?track_name=<title>&artist_name=<artist>`（标题 query 时只带 `track_name`）；返回最多 20 条。
- 按 ID 获取：`GET https://lrclib.net/api/get/<id>`；404 → `LYRIC_NOT_FOUND`（`LRCLIB 未收录该歌词（ID …）`）；429 → `PROVIDER_ERROR`（`…返回 HTTP 429（请求过于频繁，被限流）`）。
- 记录映射：`id`（字符串）；`title=trackName`；`artist=artistName`；`album=albumName`；`durationMs=round(duration×1000)`；`albumArt=null`（LRCLIB 无封面）。
- 歌词选择：优先 `syncedLyrics`（若含时间戳）；否则用 `plainLyrics`；`syncedLyrics` 实际无时间戳时退回 `plainLyrics`；`instrumental:true` 且无歌词 → 纯音乐 bundle；两者都空且非 instrumental → `LYRIC_NOT_FOUND`。
- 请求头带可识别 UA：`LyricStage/1.0 (local desktop lyric overlay; https://github.com/lyricstage)`，按 LRCLIB 使用要求标识应用，不做批量爬取；搜索/解析结果有内存缓存与并发去重，磁盘缓存 7 天。
- 实测：`track_name=晴天&artist_name=周杰伦` 返回 20 条，首条 `7920568`（270s，含 syncedLyrics）；`/api/get/7920568` 正常。`q=晴天 周杰伦` 也能搜到周杰伦原版（首条 7976416）。

### 6.3 QQ 音乐（`qq`，可选，默认不注册）

```powershell
$env:LYRICSTAGE_ENABLE_QQ = '1'
npm start
# 或： $env:LYRICSTAGE_ENABLE_QQ='1'; node --test test/lyrics-service.test.js
```

启用后 `listProviders()` 多出 `{ id:'qq', name:'QQ音乐', available:true }`，并在自动链中排在 `netease → lrclib` 之后（`providerHint:'qq'` 时会被提到最前）。

| 用途 | 请求 |
|---|---|
| 搜索 | `GET https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=<q>&format=json&p=1&n=<n>&cr=1&new_json=1`（5xx/空响应自动重试 1 次，间隔 350ms） |
| 歌词 | `GET https://u.y.qq.com/cgi-bin/musicu.fcg?data=<GetPlayLyricInfo JSON>`（`lyric/trans/roma` 为 base64）；失败或为空时兜底 `GET https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=<mid>&format=json&nobase64=1&g_tk=5381` |
| 详情 | `GET https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=<mid>&format=json&platform=yqq&needNewCode=1` |
| 封面 | `https://y.qq.com/music/photo_new/T002R500x500M000<albumMid>.jpg?max_age=2592000` |

- `id` 使用歌曲 **mid**（如 `0039MnYb0qxYhV`），不是数字 songid；搜索候选的 `durationMs=interval×1000`，歌手用 ` / ` 连接。公共搜索走 `searchForQuery` 拉最多 30 条候选池，由 `LyricsService.search` 重排后返回前 `limit` 条。
- 搜索候选池上限 30 条。musicu 可带翻译与罗马音（`trans:1, roma:1`）；歌词为 base64，适配器解码后交给 `parseLrc`。
- **为什么默认不注册**：2026-12-31 连续探测 `client_search_cp`（晴天 周杰伦）约 4/10 次返回 HTTP 500 空响应；带一次重试后仍偶发失败。它不是“稳定可用”的自动来源，因此默认关闭，避免给默认回退链增加延迟与不确定性。开启后即使失败也会被捕获并回退（且有熔断），不会拖垮 `resolve`。
- 实测（开启后）：`fetchById('qq','0039MnYb0qxYhV')` 成功（约 0.44s，63 行，含首行「晴天 - 周杰伦 (Jay Chou)」与制作信息、封面 https）；`resolve({title:'晴天',artist:'周杰伦',durationMs:269000},{providerHint:'qq'})` 命中 QQ（约 4.4s，含一次搜索重试）；公共搜索返回 5 条。
- 单测（mock）覆盖：默认不注册、启用后搜索/详情/歌词、musicu 为空走 legacy、搜索 500 重试一次、作为最后一环命中。

### 6.4 未纳入的来源

| 来源 | 实测结论（2026-12-31） | 处理 |
|---|---|---|
| 酷狗 `kugou` | `mobilecdn.kugou.com/api/v3/search/song` 多次 `fetch failed`（网络不可达/接口不可用）；其他接口需签名 | **不实现、不注册**，`listProviders()` 不返回 |
| 酷我 `kuwo` | `www.kuwo.cn/api/www/...` 无 Cookie 返回 `{"success":false,"message":"The request is illegal!"}`；`search.kuwo.cn/r.s` 可取但结果含 KTV 伴奏/串烧/片段等噪声（原唱不在前列），`m.kuwo.cn/newh5/singles/songinfoandlrc` 可取但需额外清洗；稳定性不足 | **不实现、不注册**，`listProviders()` 不返回 |

`providerHint: 'kugou' | 'kuwo'` 会被忽略，自动走已注册来源。

---

## 7. 与 controller / server 的集成要点

- `src/server.js`：`new LyricsService({ cacheDir: paths.LYRIC_CACHE_DIR, logger })` 已对齐；`listProviders()` 用于 `/api/bootstrap.providers`。`logger` 传入主 logger 时，本服务内部用 `logger.child('lyrics')`，日志 scope 为 `lyrics`。
- `controller._resolveAndApply`：`resolve(track, { providerHint: track.providerHint || null, preferredProvider: this.config.preferredProvider || 'auto' })`；返回的 `result.attempts` 被并入状态 `lyrics.attempts`；`result.providerName/id/title/artist/album/albumArt/durationMs/lines/synced/instrumental/fetchedAt` 均按契约提供。
- `controller.searchLyrics` → `GET /api/lyrics/search?q=&provider=&limit=`：`controller` 直接调用 `lyricsService.search(providerId, q, {limit})`，**无需改动**即可获得重排后的候选（`provider` 缺省为 `netease`）。2026-12-31 用临时端口（4499，独立数据目录）启动新代码的 `src/server.js` 验证：`q=晴天 周杰伦&provider=netease&limit=8` → 第 1 条 `186016|晴天|周杰伦|叶惠美|269000`；`provider=lrclib` → 第 1 条 `7976416|晴天|周杰伦`；`POST /api/lyrics/select {provider:'netease',id:'186016'}` → `ready, locked:true, 61 行`；`POST /api/ingest {title:'Shape of You',artist:'Ed Sheeran',durationMs:233712}` → `ready, 451703096, 116 行, 91 行翻译`。**注意：已运行的 server 进程需重启才会加载新的 search 实现**（4318 进程在改动前启动，仍返回旧的 top8）。
- `controller.refreshLyrics({force:true})`：现有 `clearCache?.(...)` 未 `await` 的写法可用（见 §5.4）；已用真实 server 验证 force 刷新后仍能重新拉取并返回 186016。
- `controller.selectLyric` / `playStage({provider,id})`：`fetchById` 成功返回 bundle；`LYRIC_NOT_FOUND`/`PROVIDER_ERROR` 的 `err.message` 为中文，可直接作为 502 的说明；`fetchById('lrclib', 7920568)`、`fetchById('netease', '186016')` 均已通过真实 server 验证。
- `controller._parseLocalBundle` / `_parseIngestLyrics` / `_demoBundle`：直接调用 `parseLrc`/`parsePlainLyrics`。已用真实 server 验证：内置 demo 正常出词与翻译；外部推流纯文本（`lyrics:"第一句\n..."`）→ 3 行 `synced:false`；外部推流「纯音乐，请欣赏」→ `lines:0, instrumental:true`；外部推流无歌词时自动解析命中 `netease 186016` 且 `attempts` 正确。
- 附加字段 `offsetMs`/`meta` 不会被 `_normalizeBundle` 使用；`controller` 仍使用 `config.lyricOffsetMs` 作为 `lyrics.offsetMs`。若未来希望叠加 LRC 自带 `[offset:]`，可在 `_applyLyric` 中读取 `bundle.offsetMs`。
- 注意：`resolve` 的结果中 `lines` 是**已按时间排序**的；`parsePlainLyrics` 的 `lines[].timeMs` 均为 0 且 `synced:false`，`controller.normalizeLines` 会稳定排序保持原顺序。

---

## 8. 自测方式

### 8.1 单元测试（默认离线、必过）

```powershell
# 仅歌词引擎
node --test test/lrc.test.js test/lyrics-service.test.js

# 或 npm test（会跑全部测试，默认跳过联网用例）
npm test
```

预期：`lrc.test.js` 27 项全过；`lyrics-service.test.js` 60 项通过 + 5 项联网测试 skipped（`LYRICSTAGE_LIVE_TEST` 未开启时）。合计 92 项中 87 pass、5 skip、0 fail。全部 mock fetch，不依赖外网。

### 8.2 真实联网测试（可选）

```powershell
$env:LYRICSTAGE_LIVE_TEST = '1'
node --test test/lyrics-service.test.js
```

```bash
# Git Bash / WSL
LYRICSTAGE_LIVE_TEST=1 node --test test/lyrics-service.test.js
```

会真实访问网易云 / LRCLIB，覆盖：
1. `晴天 - 周杰伦` → 网易云 `186016`；
2. `Shape of You - Ed Sheeran`（`preferredProvider:'lrclib'`）→ LRCLIB 同步歌词；
3. `Cherry Wine - Hozier`（240000ms）→ 网易云仅有 Live 降级候选，自然回退 LRCLIB；
4. `Young - Vacations`（192000ms）→ 网易云候选无歌词，自动回退 LRCLIB；
5. `search('netease' / 'lrclib', '晴天 周杰伦')` 候选标准化且重排：网易云第 1 条 `186016 晴天 / 周杰伦 / 叶惠美 / 269000ms`（封面 https）；`周杰伦 晴天` 第 1 条同样 `186016`；LRCLIB 第 1 条 `晴天 / 周杰伦`。

开启后 `lyrics-service.test.js` 为 65 项全部通过（60 mock + 5 联网）。

> 联网用例对公共接口抖动做了容错：首选源未命中时会等待 1.2s 后 `force` 重试一次；若 LRCLIB 仍不可用（如 429/超时），用例改为校验回退路径——`attempts` 中 LRCLIB 记录失败、网易云记录成功，且返回的仍是同步歌词——不会把上游限流误判为引擎失败。`晴天 → 186016` 与 `search` 首条 186016 的断言保持严格。真实运行中曾观察到一次 LRCLIB 短暂异常导致 `preferredProvider:'lrclib'` 自动回退网易云，随后重试即恢复 LRCLIB 命中，属预期行为。

不想跑测试也可以直接调用服务：

```powershell
node -e "const {LyricsService}=require('./src/lyrics-service'); const s=new LyricsService({cacheDir:'data/cache/lyrics'}); s.resolve({title:'晴天',artist:'周杰伦',durationMs:269000},{providerHint:'netease'}).then(r=>console.log(r&&{provider:r.provider,id:r.id,score:r.score,lines:r.lines.length,attempts:r.attempts}));"

# 手动搜索排序（应输出 186016 晴天 / 周杰伦 排第一）
node -e "const {LyricsService}=require('./src/lyrics-service'); const s=new LyricsService({cacheDir:'data/cache/lyrics'}); s.search('netease','晴天 周杰伦',{limit:8}).then(l=>l.forEach((c,i)=>console.log(i+1,c.id,c.title,'/',c.artist,'/',c.album,c.durationMs)));"
```

### 8.3 curl 自测（直接看上游原始返回）

> Windows PowerShell 里 `curl` 是 `Invoke-WebRequest` 的别名，请用 `curl.exe`；以下命令在 Git Bash / WSL 直接可用。网易云需要浏览器 UA + Referer。
> 注意：curl 看到的是**上游原始顺序**（`晴天 周杰伦` 的原始 top 被翻唱占据，186016 在第 70 位）；`LyricsService.search` 会在内部拉 100 条后重排。要看重排后的结果请用 §8.2 的 Node 一行命令或 `GET /api/lyrics/search`。

```bash
# 网易云搜索（翻唱污染 + 原唱在 100 条候选里的位置）
curl -s 'https://music.163.com/api/cloudsearch/pc?s=%E6%99%B4%E5%A4%A9%20%E5%91%A8%E6%9D%B0%E4%BC%A6&type=1&limit=100&offset=0' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' \
  -H 'Referer: https://music.163.com/' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const l=j.result.songs;const i=l.findIndex(x=>x.id===186016);console.log('count',l.length,'186016 index',i, i>=0?JSON.stringify({name:l[i].name,artist:l[i].ar.map(a=>a.name),dt:l[i].dt,album:l[i].al.name}):'');})"

# 网易云歌词（186016）
curl -s 'https://music.163.com/api/song/lyric?id=186016&lv=1&tv=1&rv=1' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' \
  -H 'Referer: https://music.163.com/' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log('code',j.code,'lrc head:',JSON.stringify((j.lrc&&j.lrc.lyric||'').slice(0,80)),'| tlyric lines:',((j.tlyric&&j.tlyric.lyric)||'').split('\n').length);})"

# 网易云歌曲详情（补封面/时长）
curl -s 'https://music.163.com/api/song/detail?ids=%5B186016%5D' \
  -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' \
  -H 'Referer: https://music.163.com/' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const x=JSON.parse(s).songs[0];console.log(x.name,x.artists.map(a=>a.name),x.album.name,x.album.picUrl,x.duration);})"

# LRCLIB 结构化搜索
curl -s 'https://lrclib.net/api/search?track_name=%E6%99%B4%E5%A4%A9&artist_name=%E5%91%A8%E6%9D%B0%E4%BC%A6' \
  -H 'User-Agent: LyricStage/1.0 (local desktop lyric overlay; https://github.com/lyricstage)' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const l=JSON.parse(s);console.log('n',l.length);console.log(l.slice(0,3).map(x=>({id:x.id,track:x.trackName,artist:x.artistName,dur:x.duration,synced:!!x.syncedLyrics})));})"

# LRCLIB 按 ID（晴天 7920568）
curl -s 'https://lrclib.net/api/get/7920568' \
  -H 'User-Agent: LyricStage/1.0 (local desktop lyric overlay; https://github.com/lyricstage)' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const x=JSON.parse(s);console.log(x.trackName,x.artistName,x.duration,'synced:',!!x.syncedLyrics,'plain:',!!x.plainLyrics);})"
```

### 8.4 最小验证清单

```text
□ node --test test/lrc.test.js test/lyrics-service.test.js        （全绿：87 pass + 5 skip + 0 fail）
□ $env:LYRICSTAGE_LIVE_TEST='1'; node --test test/lyrics-service.test.js   （65 项全过）
□ node --check src/lrc.js src/lyrics-service.js src/providers/*.js
□ 启动服务：GET /api/bootstrap → providers=[netease, lrclib]
□ GET /api/lyrics/search?q=晴天 周杰伦&provider=netease&limit=8 → 第 1 条 186016（重启服务后）
□ POST /api/stage/play {"provider":"netease","id":"186016"} → ready、61 行
□ POST /api/ingest {"title":"晴天","artist":"周杰伦","durationMs":269000} → 1.5s 内 ready、attempts=[netease ok]
```

---

## 9. 真实联网验证记录（2026-12-31，本机环境）

| 曲目 / 输入 | 结果 | 关键证据 |
|---|---|---|
| `晴天 - 周杰伦`，269000ms，hint `netease` | **网易云 `186016`**，score **100**，`synced:true`，**61 行**；耗时约 0.7–1.0s | title/artist/album=`晴天/周杰伦/叶惠美`；`durationMs=269000`；封面 `https://p2.music.126.net/…jpg`；首行 `作词 : 周杰伦`，含 `故事的小黄花`；`attempts=[{netease, ok:true}]`；只请求 1 次搜索（limit=100）、只 fetch 186016；缓存文件 `netease-186016.json` |
| 同上搜索原文 | `cloudsearch/pc?s=晴天 周杰伦&limit=30` 无 186016；`limit=100` 时 **186016 位于第 70 位**；前 30 全是翻唱/`原唱 周杰伦`标注/AI 内容 | 因此解析需要候选池 100 + 重排 |
| `Shape of You - Ed Sheeran`，233712ms，默认顺序 | **网易云 `451703096`**，score 100，116 行，其中 **91 行带翻译** | 专辑同名；`attempts=[{netease, ok:true}]` |
| 同上，`preferredProvider:'lrclib'` | **LRCLIB `12900630`**，score 100，92 行同步歌词 | `attempts=[{lrclib, ok:true}]`；耗时约 2.0–2.7s |
| `Lemon - 米津玄師`，255000ms | **网易云 `536622304`**，score 100，46 行；**42 行翻译 + 42 行罗马音** | 例：`今でもあなたはわたしの光` / `时至今日 你仍是我的光芒` / `i ma de mo a na ta wa wa ta shi no hi ka ri` |
| `Cherry Wine - Hozier`，240000ms（英文歌自然回退） | **LRCLIB `5580473`**，score 100，30 行同步 | 网易云只返回 `Cherry Wine (Live) - Hozier` 等 Live 版（降级候选，最高 88 分；`attempts[0].reason = 仅有降级候选（最高分 88：Cherry Wine (Live) - Hozier，240s）`）；干净候选优先，故未采用 Live 版 |
| `Young - Vacations`，192000ms（候选无歌词回退） | **LRCLIB `7721532`**，score 100，28 行同步 | 网易云候选 `Young - Vacations`（189s）匹配成功但歌词接口无歌词 → `候选歌词不可用：Young - Vacations，189s：网易云音乐没有该歌曲的歌词`，自动换源 |
| `Sweet Tooth - Cavetown`，388000ms | **LRCLIB `7877182`**，score 100，46 行同步 | 网易云仅有时长不符的版本（最高 65 分，“仅有降级候选”），LRCLIB 干净候选胜出 |
| `Can I Call You Tonight? - Dayglow`，299000ms | **LRCLIB `7162318`**，score 100，54 行同步 | 网易云候选最高 65 分（279s 版本）→ 仅有降级候选 |
| `Sexy to Someone - Clairo`，157000ms | **LRCLIB `32744235`**，score 100，30 行同步 | 网易云候选最高 65 分（208s 版本）→ 仅有降级候选 |
| `Komm, süsser Tod - Arianne`，463000ms | **LRCLIB `3377394`**，score 100，63 行同步 | 网易云最高 85 分（Organ Version 等，均为降级候选） |
| `Idea 10 - Gibran Alcocer`，155000ms | **LRCLIB `35359352`**，`instrumental:true`，`lines:[]` | 网易云候选 `Idea 1`/`Idea 22` 被标题相似度门槛（0.7/0.6）排除；LRCLIB 标记纯音乐 |
| `The Last of Us - Gustavo Santaolalla`，183600ms | **网易云 `26509685`**，`instrumental:true`，`lines:[]`，score 100 | 纯音乐返回（nolyric 或纯音乐标记） |
| 真实 QQ（`LYRICSTAGE_ENABLE_QQ=1`，仅验证用） | `fetchById('qq','0039MnYb0qxYhV')` 成功：`晴天`，63 行，0.44s；`resolve` hint=qq 命中 QQ（4.4s）；公共搜索 5 条 | QQ 搜索仍偶发 500，故默认不注册 |
| 手动搜索 `search('netease', '晴天 周杰伦', {limit:8})` | **第 1 条 `186016` 晴天 / 周杰伦 / 叶惠美 / 269000ms**（约 0.7s）；第 2 条 `2160174878` 晴天 / 周杰伦小公举；第 3 条 `185956` 晴天(Live)；第 4 条 `1400394251` 晴天 (Live)；第 5–8 条其它周杰伦 Live/现场版本 | 上游原始顺序中 186016 在第 70 位、前面全是翻唱；重排后翻唱/原唱标注/女声版/钢琴版/纯音乐版均排在 8 名之外；返回字段仅契约字段，封面均 https |
| 手动搜索 `search('netease', '周杰伦 晴天', {limit:3})` | `186016`、`2160174878`、`185956` | 歌手在前同样命中原唱第一 |
| 手动搜索 `search('netease', '晴天 周杰伦 Live', {limit:4})` | `185956`、`1400394251`、`2160718029`、`2137056531` | 带 Live 版本词时 Live 版优先，录音室 186016 不在此前 4 条 |
| 手动搜索 `search('netease', '晴天', {limit:8})`（仅标题） | 第 1 条 `3465688742` 晴天 / Lucky小爱；随后 `3443412579` 晴天 / 舟子、`1412022124` / 空匪、`3440441479` / Jay… **186016 不在结果内** | 实测仅标题查询时 186016 最早在原始候选总第 281 位（offset=200 列表的第 81 条），不在 100 条候选池内；这是网易云排序限制。带歌手即可，或切 LRCLIB：`search('lrclib','晴天',{limit:5})` → 7976416 晴天/周杰伦 第一（随后 31856065、7920568、17787、17788） |
| 手动搜索 `search('netease', 'Shape of You Ed Sheeran', {limit:5})` | 第 1 条 `451703096` Shape of You / Ed Sheeran；其余为 Ed Sheeran 的专辑/精选版本 | 多词英文歌名解析正确 |
| 手动搜索 `search('netease', 'Lemon 米津玄師', {limit:3})` | 第 1 条 `536622304` Lemon / 米津玄師 | |
| 手动搜索 `search('lrclib', '晴天 周杰伦', {limit:5})` | `7976416` 晴天 / 周杰伦；`34863997` 晴天 / 周杰伦；`31172261` 周杰伦-晴天 / 周杰伦；`20974824`、`38317510` | q 全文 20 条候选重排；无封面（LRCLIB 不提供） |
| 手动搜索 `search('lrclib', 'Shape of You Ed Sheeran', {limit:5})` | 第 1 条 Shape of You / Ed Sheeran；第 2 条 `Ed Sheeran` / `Shape of You`（该库有字段互换的记录，仍属同曲，按原始顺序排后） | |
| 真实 server 集成（Lead 的 `src/server.js`，独立端口与临时数据目录） | `/api/bootstrap` → providers `[netease, lrclib]`；`/api/stage/play {provider:'netease', id:'186016'}` → `ready, 61 行`；`/api/lyrics/refresh {force:true}` → 仍 `ready, 186016`；`/api/ingest {title:'晴天',artist:'周杰伦',durationMs:269000}` → `ready, 186016, attempts=[netease ok]`；`/api/stage/play {demo:'starlight'}` → 17 行含翻译；`/api/stage/play {provider:'lrclib', id:'7920568'}` → ready 42 行；纯文本/纯音乐 ingest 正常 | 第一轮使用 4488 临时端口；`data/cache/lyrics` 写入 `netease-186016.json`、`lrclib-7920568.json` |
| 手动搜索排序接入 controller 后验证（新代码，临时端口 4499 + 临时数据目录） | `GET /api/lyrics/search?q=晴天 周杰伦&provider=netease&limit=8` → 第 1 条 `186016|晴天|周杰伦|叶惠美|269000`，第 2–8 条同上；`provider=lrclib&limit=3` → `7976416|晴天|周杰伦`、`34863997`、`31172261`；`POST /api/lyrics/select {provider:'netease',id:'186016'}` → `ready, locked:true, 61 行`；`POST /api/ingest {title:'Shape of You',artist:'Ed Sheeran',durationMs:233712}` → `ready, 451703096, 116 行, 91 行翻译` | 验证时 4318 上改动前启动的旧进程仍返回旧 top8；**需重启服务**加载新 search 实现，重启后即为此结果 |

---

## 10. 已知限制与排障

1. **网易云搜索排序污染严重**：热门中文歌的 `cloudsearch` 前列被翻唱、原唱标注、AI 生成、钢琴/伴奏版占据；原唱可能排到 70 名以后甚至 100 名以外。`resolve` 与 `search` 都会拉 100 条候选池后重排（`晴天 周杰伦` / `周杰伦 晴天` 均能把 186016 排到第一）。仍有两个边界：
   - **仅标题查询**（如只搜 `晴天`）：186016 不在前 100 候选池内（实测最早在第 281 位），`search` 只能返回池内的同名其它版本；请让用户补歌手（任意顺序）或切到 LRCLIB（仅标题也会把周杰伦原版排在前面）。
   - **原唱不在 100 条池内 / 无干净候选**：`resolve` 可能返回 null 或只命中降级候选（LRCLIB 可兜底）；可在首选来源切到 LRCLIB，或手动搜索选择。
   - 搜索结果中歌手仅「包含」原唱名的仿冒/山寨条目（如实测第 2 条 `周杰伦小公举`）会拿到 60+21=81 的 clean 分并排在原唱之后；原唱本身仍在第一位。若需要更严格，可在后续把 `artistMatch` 的包含关系从 clean 降为 partial（会改变现有 resolve 行为，本次未改）。
2. **接口非官方、可能变更/风控**：`music.163.com/api/*` 是网页端接口，无 SLA；频繁请求可能返回 `-460/-462`、HTTP 403/429/5xx 或要求登录。当前策略：8s 超时、每来源最多 4 候选/轮、3 次连续失败熔断 60s、失败不缓存。没有实现登录/签名/代理绕过；如被风控，等待冷却或切换网络/首选来源。
3. **LRCLIB 数据质量与限流**：LRCLIB 是社区众包库，同一首歌可能有多条记录（时长、标题括号、大小写不同）；无封面；`/api/search` 最多返回 20 条；`/api/get/:id` 可能 404；429 表示限流。公共接口请保持合理 UA 与频率（服务有 3–7 天缓存与去重，不要绕过服务批量调用）。
4. **版权/地区**：网易云部分歌曲无版权或仅在特定地区可播放，歌词可能为 `uncollected` / `nolyric`；纯音乐/伴奏本身没有歌词；歌词版权归原权利人，本工具仅用于个人直播/点歌展示，请遵守平台与版权要求。
5. **匹配不是语义识别**：基于标题字符相似度 + 歌手 + 时长 + 版本词；以下情况可能匹配不到或只能降级：
   - 曲目歌名与库中差异过大（译名、别名、拼写错误、罗马音 vs 中文名，如 `Lemon` vs `Lemon (English Version)` 会因语言版被降级）；
   - 曲目缺歌手信息（external 推流未填歌手、或填 `未知歌手`）时只看标题+时长，同名不同歌可能命中错误候选（clean 仍要求标题 sim ≥ 0.8 且不冲突；同标题无歌手无法进一步区分）；
   - 曲目时长缺失/错误：时长仅加减分，错误时长会让正确候选变成 `durationConflict` 降级候选；如果所有来源都没有 clean 候选，第二轮可能选到同名的其它版本（如翻唱/不同语言版）；尽量传入准确 `durationMs`（网易云/QQ/本地播放器元数据）；
   - 翻唱/原唱标注：带「原唱」「翻唱」「女声版」「钢琴版」「伴奏」「Instrumental」等会显著降权或排除；但未标注的翻唱（仅歌手不同、时长接近）会成为降级候选，只有在没有 clean 候选时才会被采用；**不会把 `晴天 (原唱 周杰伦) / RyaVocal` 当作原唱**；
   - 曲目本身就是翻唱/伴奏/Live 时，版本词会按“曲目 vs 候选”对称比较，优先匹配同版本标记的候选；但歌名完全没写版本、时长又接近的不同版本仍可能被当作 clean；
   - 繁简/别名：歌手或歌名仅有繁简差异时，歌名可借 bigram 部分匹配，歌手则降为 `partial`（不再 clean），可能被 LRCLIB 的干净候选抢走或进入第二轮。已内置常见英文/中文版本词，但不可能穷尽所有饭制标注。
6. **LRC 解析边界**：
   - 只识别 `[mm:ss(.xx|.xxx)]` / `[mm:ss]` / `[mm:ss:xx]`，不识别 `[hh:mm:ss]`（会被当正文/忽略行）；4 位小数等畸形时间戳不识别；
   - 一行内联时间戳不产生新行；只有行首时间戳生效；
   - 只保留带时间轴且有文字的行：纯时间戳空行丢弃、重复时间/重复行不合并；
   - 翻译/罗马音只按时间戳对齐（±150ms），**不按行号对齐**：无时间戳的翻译文本、或时间偏差 >150ms 的翻译不会被采用；翻译行含多时间戳时全部参与对齐；
   - `[offset:]` 只暴露到 `meta.offsetMs`/`bundle.offsetMs`，行时间不平移；controller 当前不消费 `bundle.offsetMs`（需要时自行叠加）；
   - 制作信息行按普通行显示；如果平台把长串制作信息放在开头（QQ 音乐，约 0–27s 都是 credits），叠加层会逐行显示这些信息（前端可按需过滤，本引擎按契约保留）；
   - `[00:00.00] 作词:...` 不会忽略（符合“不能忽略正常歌词；制作信息行保留”）；没有做“按时间筛掉 credits”的语义判断。
7. **纯音乐/占位判定是启发式**：只有全部行（可混入制作信息）都是标记才判定；正常歌词中间出现 `纯音乐，请欣赏` 不会被吞掉；`暂无歌词` 在与其他正常歌词混排时也会作为普通行保留。`instrumental` 的 `synced` 语义：带时间戳的纯音乐 LRC 返回 `synced:true, lines:[]`；`nolyric`/LRCLIB instrumental 无文本返回 `synced:false, lines:[]`；controller/skin 应以 `instrumental` 为准。
8. **QQ 音乐**：默认不启用；搜索接口间歇 500（实测约 4/10 次），即便有重试也可能失败；未做签名/登录；仅建议作为偏好源或调试用途。`kugou`/`kuwo` 未实现。
9. **缓存与刷新**：`clearCache(provider,id)` 只删磁盘文件 + 内存；如果外部直接修改歌词文件/平台数据变更，需要手动 `force` 刷新或等 TTL 过期；`fetchById` 的 `fetchedAt` 保留首次获取时间（缓存命中不更新）。负缓存 10 分钟内不会再次请求同一无歌词 ID（手动 `force` / `clearCache` 可立即重试）。`resolve` 成功结果缓存 5 分钟；失败不缓存。
10. **性能**：网易云解析/手动搜索一次会拉 100 条候选（约数百 KB JSON，约 0.5–1.5s）；手动搜索仅对缺封面/时长的前 `limit` 条额外发一次详情请求（最多 8 首）；LRCLIB 解析/搜索可能 1–3s；首次匹配通常 0.5–2s。并发去重与缓存可避免切歌抖动导致的重复请求；单来源最坏等待约 8s（超时），候选 fetch 失败会中止该来源本轮，避免连续超时。`search` 的候选池结果不单独缓存（每个 `query+limit` 缓存重排后的前 limit 条 3 分钟），不同 limit 首次调用会各拉一次候选池。
11. **网络代理/离线**：服务直接使用 Node 全局 fetch；如需代理，请在运行环境设置 `HTTPS_PROXY`/`NODE_USE_ENV_PROXY`（Node 24 支持）或系统代理；完全离线时 `resolve` 返回 null（attempts 里是网络失败原因），不影响本地 LRC / external/ingest 自带歌词 / 内置 demo。
12. **不涉及**：不下载音频、不解析加密格式（如 QRC/KRC）、不抓取评论、不登录账号、不读取 Cookie/Token；只请求上述公开接口的歌词/搜索/详情数据。

### 排障速查

| 现象 | 可能原因 / 处理 |
|---|---|
| `lyrics.status='missing'`，attempts 是 `未找到候选歌曲` | 歌名/歌手与库差异大、或网易云搜索风控；尝试 `preferredProvider:'lrclib'`、只填歌名、或手动搜索选择 |
| attempts 里网易云 `仅有降级候选（最高分 …）` | 原唱未在前 100 候选/无干净结果；LRCLIB 可能有干净结果（自动链会继续），或手动搜索锁定 |
| attempts 里 `候选歌词不可用：…：网易云音乐没有该歌曲的歌词` | 该候选无歌词；若无其它候选/来源则无解；可尝试切首选源 |
| attempts 里 `搜索失败：…HTTP 429/403` | 触发限流/风控；等待冷却（60s 自动恢复）或稍后重试；不要连续狂刷 |
| `网易云音乐…返回错误（code=-460）` | 风控；检查是否过于频繁/网络环境；冷却后重试 |
| 明明有歌词但 `instrumental:true` | 平台对纯音乐/无词歌曲返回 `纯音乐，请欣赏` / `nolyric`；若确认有歌词可换 LRCLIB 或手动搜索锁定其它候选 |
| 显示的是 Live/钢琴版/翻唱版本 | 曲目元数据本身带 Live/伴奏/翻唱标记，或没有 clean 候选时进入了第二轮降级候选；检查 `result.score` 与 `attempts`；提供准确曲目信息/手动搜索锁定 |
| 歌词整体早/晚 | 使用控制台歌词偏移（`lyricOffsetMs`）；LRC 自带的 `[offset:]` 目前只解析不应用 |
| 刷新无效/仍是旧歌词 | `force` 刷新会清缓存；如仍失败看 attempts 最新原因；确认没有手动 lock/override 覆盖 |

---

## 11. 环境变量

| 变量 | 说明 |
|---|---|
| `LYRICSTAGE_DISABLE_PROVIDERS=netease,lrclib` | 启动时不注册指定来源（逗号或空白分隔；也支持旧名 `LYRICSTAGE_DISABLED_PROVIDERS`） |
| `LYRICSTAGE_ENABLE_QQ=1` | 启用实验性 QQ 音乐来源（默认关闭；关闭时 `qq` 不出现在 `listProviders()` / bootstrap） |
| `LYRICSTAGE_LIVE_TEST=1` | 开启 `test/lyrics-service.test.js` 中的真实联网测试（默认跳过） |
| `LYRICSTAGE_DATA_DIR`（Lead 的 paths） | 数据目录；缓存位于 `<DATA_DIR>/cache/lyrics`（由 `server.js` 传入） |

---

## 12. 缓存文件格式（供排查/清理）

- 正缓存：`<cacheDir>/<provider>-<id>.json`
  ```json
  {
    "version": 1,
    "provider": "netease",
    "id": "186016",
    "bundle": {
      "provider": "netease", "providerName": "网易云音乐", "id": "186016",
      "title": "晴天", "artist": "周杰伦", "album": "叶惠美",
      "durationMs": 269000, "albumArt": "https://...",
      "lines": [{ "timeMs": 0, "text": "作词 : 周杰伦", "translation": "", "romaji": "" }],
      "synced": true, "instrumental": false, "rawLrc": "[00:00.000] ...",
      "fetchedAt": 1767180000000, "offsetMs": 0,
      "meta": { "title": "晴天", "artist": "周杰伦", "album": "叶惠美", "by": "", "offsetMs": 0 }
    },
    "cachedAt": 1767180000000,
    "expiresAt": 1767784800000
  }
  ```
- 负缓存：`<cacheDir>/<provider>-<id>.json`（`negative:true`, `code`, `message`, `cachedAt`, `expiresAt`；TTL 10 分钟）。
- `id` 做 `encodeURIComponent` 后作为文件名一部分（数字 ID 不变，如 `netease-186016.json`、`lrclib-7920568.json`；QQ 为 `qq-<mid>.json`）；磁盘上的 `*.tmp` 是写入中间态，清理时可直接删除。
- 手工清理：删除 `data/cache/lyrics/` 下对应文件，或在代码/接口里调用 `clearCache` / 控制台「强制刷新」。

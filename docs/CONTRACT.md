# LyricStage 内部契约（v1）

> 产品名：**LyricStage · 歌词舞台**。本文件是前后端 / 播放源 / 歌词引擎 / 舞台皮肤并行开发时的唯一接口约定。
> 所有新增代码请遵循本契约；如需调整字段，先通知 Lead。

## 1. 目录与职责

```
src/server.js            Express + WS 服务、全部 REST API、/overlay 页面组装（Lead）
src/controller.js        运行态状态机、播放源选择、歌词解析、阶段播放器、外部推流（Lead）
src/config.js            配置读写 data/config.json（Lead）
src/skins.js             皮肤发现/校验/导入导出/设置（Lead）
src/obs.js               OBS WebSocket 5 联动（Lead）
src/plugins.js           插件加载与插件源管理（Lead）
src/logger.js, paths.js  日志环形缓冲、路径（Lead）
src/demos.js             内置演示曲目（Lead）
src/sources/**           SMTC 原生桥与播放器适配（smtc-bridge）
src/lrc.js, src/providers/**, src/lyrics-service.js  歌词解析/搜索/匹配（lyrics-engine）
public/overlay-runtime.js, skins/**, examples/skins/**  皮肤运行时与内置皮肤（skin-artist）
public/admin/**          可视化控制台（ui-designer）
public/assets/, public/fonts/  全局字体与静态资源（Lead）
test/                    单元/集成/E2E 测试
```

不得越界覆盖别人拥有的文件；需要改动对方文件时先发消息。提交前运行相关测试。

## 2. 产品概念

- 用户运行 `npm start`，控制台：`http://127.0.0.1:4318/admin/`，OBS 浏览器源：`http://127.0.0.1:4318/overlay`。
- 三种播放源模式 `sourceMode`：
  - `auto`：自动捕获 Windows SMTC 会话（网易云音乐、QQ 音乐、酷狗、Spotify、foobar2000 等），默认模式。
  - `stage`：本地点歌台 / 演示播放器（虚拟时钟），可播放内置原创演示曲，也可搜索网易云歌曲并试播。
  - `external`：外部推流 API（`POST /api/ingest`），供脚本、浏览器扩展、Streamer.bot 等推送。
- 歌词来源：默认 `auto` 顺序为播放器提示优先（网易云歌曲 → 网易云歌词），再 `lrclib` 等通用回退；用户可在控制台改 `preferredProvider`。
- 所有时间：毫秒，Unix 时间戳为服务端 `Date.now()`。歌词偏移：`effectivePosition = positionMs - offsetMs`（正值表示歌词延后出现）。

## 3. 统一数据结构

### 3.1 `nowPlaying`

```js
{
  status: 'playing' | 'paused' | 'stopped',
  positionMs: 30500,
  durationMs: 269000,
  updatedAt: 1767_000_000_000,       // 采样到 positionMs 的服务端时间；播放中由客户端外推
  positionSource: 'smtc' | 'estimated' | 'stage' | 'external' | 'none',
  track: null | {
    key: 'smtc:cloudmusic.exe:晴天:周杰伦', // 稳定标识，用于歌词覆盖记忆
    title: '晴天', artist: '周杰伦', album: '叶惠美', albumArt: 'https://...',
    durationMs: 269000,
    appId: 'cloudmusic.exe', appName: '网易云音乐',
    providerHint: 'netease' | 'qq' | 'kugou' | 'kuwo' | 'spotify' | null
  }
}
```
客户端外推公式：`status==='playing' ? positionMs + max(0, serverNow - updatedAt) : positionMs`，并限制在 `[0, durationMs]`。

### 3.2 `lyrics`

```js
{
  status: 'idle' | 'loading' | 'ready' | 'missing' | 'error',
  provider: null | 'netease' | 'lrclib' | ...,
  providerName: null | '网易云音乐' | 'LRCLIB' | ...,
  id: null | '186016',
  title: null | string, artist: null | string, album: null | string,
  albumArt: null | string, durationMs: null | number,
  lines: [ { timeMs: 0, text: '...', translation: '...', romaji: '...' } ],
  synced: true, instrumental: false,
  offsetMs: 0,
  locked: false,        // 用户手动搜索/本地 LRC 覆盖
  matched: true,        // true=自动匹配/手动锁定；false=未匹配
  error: null | string,
  attempts: [ { provider: 'netease', providerName: '网易云音乐', ok: true, reason: null } ],
  fetchedAt: null | number
}
```

### 3.3 完整 `state`

```js
{
  revision: 12,
  sourceMode: 'auto',
  nowPlaying: {...},
  lyrics: {...},
  sources: {
    smtc: { available: true, status: 'running'|'unavailable'|'error'|'starting', message: '', sessions: [{
      appId, appName, providerHint, title, artist, album, albumArt, status, positionMs, durationMs,
      sourceAppId, timelineValid, positionSource, updatedAt
    }] },
    stage: { playing: false, demoId: null, provider: null, id: null, title: null },
    external: { active: false, lastIngestAt: null, title: null },
    plugins: [ { id, name, status: 'running'|'error'|'idle', error: null, title: null } ]
  }
}
```

### 3.4 `bootstrap`（`GET /api/bootstrap`）

```js
{
  app: { name: 'LyricStage', displayName: '歌词舞台', version, platform, startedAt,
         overlayPath: '/overlay', overlayUrl: 'http://127.0.0.1:4318/overlay',
         adminUrl: 'http://127.0.0.1:4318/admin/', port },
  config: {
    activeSkin: 'aurora', sourceMode: 'auto', preferredProvider: 'auto', lyricOffsetMs: 0,
    obs: { host: '127.0.0.1', port: 4455, scene: '', sourceName: 'LyricStage 歌词', passwordSet: true },
    defaults: { overlayWidth: 1920, overlayHeight: 1080 }
  },
  state: {...},
  skins: [{
    id, name, subtitle, version, author, description,
    source: 'builtin'|'user', previewUrl: '/skin-assets/aurora/preview.png' | null,
    capabilities: [...],
    params: [ { key, label, group, type, default, min?, max?, step?, unit?, cssUnit?, options?: [{label,value}], help? } ],
    defaults: { accent: '#b8ff5a', ... },
    settings: { params: { ...merged }, customCss: '' },
    active: true
  }],
  providers: [ { id: 'netease', name: '网易云音乐', available: true }, ... ],
  demos: [ { id, title, artist, album, description, coverUrl, durationMs } ],
  plugins: [ { id, name, version, description, status: 'running'|'error', error: null, path: 'plugins/...' } ],
  examples: { skinUrl: '/examples/lyricstage-radio.lskin', pluginUrl: '/examples/plugins/README.md' },
  docs: { skinFormat: '/docs/SKIN_FORMAT.md', pluginApi: '/docs/PLUGIN_API.md' }
}
```

### 3.5 皮肤设置与参数

每个皮肤 manifest 声明 `params`。`settings = { params, customCss }`。`params` 始终返回 **manifest 默认值 + 用户覆盖** 的完整合并结果；未知 key 丢弃，range 做 clamp。
`PATCH /api/skin/params` 时同时广播 WS `{type:'skin', skinId, settings, serverTime}`。切换激活皮肤也发同一消息。

## 4. REST API（所有响应 JSON 除导出/静态文件；错误 `{ "error": "中文说明" }`）

| Method | Path | Body | 成功响应 |
|---|---|---|---|
| GET | `/api/health` | – | `{ok:true, version, uptime, platform}` |
| GET | `/api/bootstrap` | – | `bootstrap` |
| GET | `/api/state` | – | `{ok:true, state}` |
| PUT | `/api/settings` | `{preferredProvider?}` | `{ok:true, config}` |
| POST | `/api/source/mode` | `{mode:'auto'|'stage'|'external'}` | `{ok:true, state}` |
| POST | `/api/stage/play` | `{demo?:'starlight'}` 或 `{provider, id}` 或 `{}` | `{ok:true, state}` |
| POST | `/api/stage/toggle` | `{}` | `{ok:true, state}` |
| POST | `/api/stage/seek` | `{positionMs}` | `{ok:true, state}` |
| GET | `/api/lyrics/search?q=&provider=&limit=8` | – | `{ok:true, provider, results:[{provider, providerName, id, title, artist, album, durationMs, albumArt}]}` |
| POST | `/api/lyrics/offset` | `{offsetMs}` | `{ok:true, state}` |
| POST | `/api/lyrics/refresh` | `{force?:true}` | `{ok:true, state}` |
| POST | `/api/lyrics/select` | `{provider, id}`（锁定到当前曲目） | `{ok:true, state}` |
| DELETE | `/api/lyrics/override` | – | `{ok:true, state}` |
| POST | `/api/lyrics/local` | `{lrc, filename?, applyTo?:'auto'|'current'|'stage'}` | `{ok:true, state}` |
| POST | `/api/skin` | `{id}` | `{ok:true, activeSkin, skin}` |
| PATCH | `/api/skin/params` | `{id?, params?, customCss?}` | `{ok:true, skinId, settings}` |
| POST | `/api/skin/params/reset` | `{id?}` | `{ok:true, skinId, settings}` |
| POST | `/api/skins/import` | `{filename?, dataBase64}` | `{ok:true, skin, activeSkin, replaced}` |
| GET | `/api/skins/:id/export` | – | `.lskin`（zip）下载 |
| DELETE | `/api/skins/:id` | – | `{ok:true, activeSkin}` |
| GET | `/api/obs/config` | – | `{ok:true, config:{host,port,scene,sourceName,passwordSet,overlayUrl}}` |
| PUT | `/api/obs/config` | `{host?, port?, password?, scene?, sourceName?}` | 同上（`password` 省略=保留，空串=清空） |
| POST | `/api/obs/test` | `{}` | `{ok:true, obsVersion, obsWebSocketVersion, currentScene, scenes:[name]}` |
| POST | `/api/obs/add-source` | `{scene?, sourceName?, width?, height?}` | `{ok:true, scene, sourceName, url}` |
| GET | `/api/logs?limit=200` | – | `{ok:true, logs:[{ts, level, scope, message, data?}]}` |
| POST | `/api/plugins/reload` | `{}` | `{ok:true, plugins:[...]}` |
| POST | `/api/ingest` | 见 §6 | `{ok:true, state}` |

语义补充：
- `/api/source/mode` 切到 `stage` 且还没有舞台曲目时，自动加载第一首演示并播放；切到 `auto` 立即使用 SMTC 会话。
- `/api/stage/play` 带 `{demo}` 或 `{provider,id}`：切到 `stage` 模式，从 0 播放；空 body：继续/播放当前舞台曲目（没有则演示）。
- `/api/stage/toggle`、`/api/stage/seek` 控制舞台虚拟播放器；若当前不在 `stage` 模式，仅更新舞台内部状态并返回（不会自动切模式）。
- `/api/lyrics/select`：没有当前曲目时返回 409；成功后 `lyrics.locked=true`，并写入 `config.lyricOverrides[track.key] = {provider,id}`（相同曲目再次播放自动复用）。`DELETE /api/lyrics/override` 清除并重新自动解析。
- `/api/lyrics/local`：`applyTo='auto'` 时有当前曲目则覆盖当前曲目（`locked=true`，仅本次运行有效）；没有当前曲目或显式 `applyTo='stage'` 则用 LRC 元数据/文件名作为曲目载入舞台并播放。
- 皮肤 ID 只能为 `[a-z0-9][a-z0-9-_]{1,39}`；内置不可删除/覆盖；用户同 id 导入视为覆盖。
- 导出 `.lskin` 时把当前 `settings` 作为 `preset.json` 放进压缩包；导入时若存在 `preset.json` 则应用其合法参数与 `customCss`，并自动设为激活皮肤。
- `/api/obs/add-source` 使用 `http://127.0.0.1:<port>/overlay` 作为 OBS 地址，`inputKind='browser_source'`，`sceneName` 取 body 或已保存 scene 或当前节目场景。失败返回 502/400 与中文错误。

## 5. WebSocket `/ws`

连接查询参数 `?role=overlay|admin|external`（默认 external）。

服务端推送：
```js
{ type:'hello', role, version, serverTime }
{ type:'state', state, serverTime }                  // 连接后立即一次；状态变化时广播
{ type:'skin', skinId, settings, serverTime }        // 激活皮肤/参数/CSS 变化时广播
```
客户端无需发送消息（保留 future use）。`/overlay` 初始 HTML 内联 `window.__LYRICSTAGE_BOOT__ = { skinId, skinName, params, customCss, state, serverTime, wsPath:'/ws?role=overlay' }`，运行时必须同时兼容初始内联数据与 WS 更新。

## 6. 外部推流 `POST /api/ingest`

```json
{
  "activate": true,
  "title": "晴天", "artist": "周杰伦", "album": "叶惠美", "albumArt": "https://...",
  "durationMs": 269000, "positionMs": 30500, "status": "playing",
  "providerHint": "netease",
  "lyrics": "可选：LRC 文本；或 { \"lrc\": \"...\", \"translation\": \"...\", \"romaji\": \"...\" }；或 { \"lines\": [{ \"timeMs\": 0, \"text\": \"...\", \"translation\": \"\" }] }"
}
```
- `title` 必填；`status` 默认 `playing`；`positionMs` 默认 0；`durationMs` 可省略（会从歌词补齐）。
- 未带 `lyrics` 时自动走歌词解析；带 lyrics 时不再请求网络。
- `activate !== false` 时切到 `external` 模式并显示；`activate:false` 只更新缓存（若当前已是 external 也会刷新）。
- 外部播放进度从服务端接收时刻起按 `updatedAt` 外推；播放器端在暂停/拖动/切歌时应再次推送。
- 返回的 `state.lyrics.offsetMs` 仍生效。

## 7. 歌词引擎接口（lyrics-engine）

`src/lrc.js`：
```js
parseLrc(lrcText, { translationText?, romajiText? } = {})
// -> { lines:[{timeMs,text,translation,romaji}], synced:boolean, instrumental:boolean,
//      meta:{title,artist,album,by,offsetMs} }
parsePlainLyrics(text) // -> { lines, synced:false, instrumental:false, meta }
```
要求：支持 `[mm:ss.xx]` / `[mm:ss.xxx]` / `[mm:ss]`、一行多时间戳、`[ti:][ar:][al:][by:][offset:]`、空行与重复行、翻译/罗马音按时间戳对齐（±150ms 内）；去掉行内增强标签 `<mm:ss.xx>`；纯音乐（如「纯音乐，请欣赏」）→ `instrumental:true, lines:[]`；无时间轴的纯文本用 `parsePlainLyrics`。时间戳排序、相同时间保留出现顺序。

`src/lyrics-service.js`：
```js
class LyricsService {
  constructor({ cacheDir, logger, fetchImpl? })
  listProviders() // [{id,name,available}]
  async search(providerId, query, {limit=8}={}) // -> candidates (见 §4)
  async fetchById(providerId, id)               // -> normalized lyric bundle；失败抛 Error(code='LYRIC_NOT_FOUND'|'PROVIDER_ERROR')
  async resolve(track, { providerHint, preferredProvider='auto' }) // -> normalized bundle + {matched:true, score, attempts} | null
}
```
normalized bundle：`{provider, providerName, id, title, artist, album, durationMs, albumArt, lines, synced, instrumental, rawLrc, fetchedAt}`。
`resolve` 不得因单个 provider 网络/风控失败而抛错，记录 `attempts` 并继续回退；全部无结果返回 `null`。匹配要考虑歌名相似度、歌手匹配、时长（±3s 加分）和版本/翻唱排除（如「原唱」「女声版」「钢琴版」仅作降级候选）。搜索 query 优先 `title artist`，可再试 `title`。磁盘缓存 `cacheDir/<provider>-<id>.json`（TTL 7 天），内存缓存。`providerHint` 对应的 provider 优先；无 hint 用 `netease → lrclib → qq → kugou → kuwo`。至少实现并联网验证 `netease`、`lrclib`；QQ/酷狗/酷我视接口稳定性加分。

## 8. 播放器 SMTC 接口（smtc-bridge）

`src/sources/smtc.js`：
```js
const { createSmtcSource } = require('./src/sources/smtc');
const smtc = createSmtcSource({ rootDir, logger });
smtc.on('update', snapshot => {});   // 会话变化或节流后的位置更新
await smtc.start();                  // 启动原生桥；失败不抛出（降级为 available:false）
smtc.getSnapshot();                  // {available, status, message, sessions:[...], updatedAt}
await smtc.stop();
```
- 原生桥 `native/SmtcBridge`：优先 .NET 自包含单文件 exe（用户机器不要求装 .NET），源码与构建脚本 `scripts/build-smtc.ps1` 一并提交；建议路径 `native/SmtcBridge/bin/SmtcBridge.exe`。支持 `--once` 方便诊断。输出 JSON Lines 或按行 JSON。
- 会话字段：`appId, appName, providerHint, title, artist, album, albumArt(可空，data URL 均可), status, positionMs, durationMs, timelineValid, sourceAppId, updatedAt`。应用映射至少：cloudmusic.exe→网易云（netease）、QQMusic.exe→QQ音乐（qq）、KuGou/KuGouMusic→酷狗（kugou）、kwmusic.exe→酷我（kuwo）、Spotify→Spotify、foobar2000.exe、MusicBee.exe、AIMP.exe、AppleMusic.exe、LXMusic.exe；未知应用显示进程名。网易云窗口进程可能因版本不同，用宽松匹配（包含 cloudmusic / 网易云）。
- **进度稳定器**：网易云部分版本 SMTC 的 position 恒为 0/不更新。检测到 `status=playing` 且 timeline 长时间停在 0 或倒退时，标 `timelineValid:false`，用本地时钟估算位置（切歌归零、暂停停止、恢复继续），`positionSource:'estimated'`；SMTC 进度恢复可用时自动切回 `positionSource:'smtc'`。歌曲时长缺失时 `durationMs=0`，由上层用歌词结果补齐；请提供 `smtc.setDuration(appId, trackKey, durationMs)` 可选方法或在契约中说明，Lead 可调用。
- 原生桥需能从 `D:\CloudMusic\cloudmusic.exe` 的真实网易云上读出会话；如果当前没有歌曲播放，至少 `--once` 返回合法 JSON。不要读网易云密码/token/内存；只读 Windows 公开 SMTC API 与窗口标题/进程名。
- 测试：`test/smtc.test.js` 用 mock 子进程 fixture 验证解析/选曲/时钟稳定器，不依赖真实播放器。

## 9. 皮肤运行时（skin-artist）

- `skins/<id>/skin.json` + `stage.html`（body 片段，无 `<html>/<head>`）+ `style.css`（+ 可选 `skin.js`、`preview.png`）。`/overlay` 由 Lead 组装，样式表顺序：全局字体 → `styles[]` → 用户 `customCss`；运行时脚本 `/overlay-runtime.js` 在 stage 片段之后、皮肤可选 `skin.js` 之前加载。
- 清单格式、参数类型、DOM 绑定、JS API 由 skin-artist 写入 `docs/SKIN_FORMAT.md`；必须与本节及 Lead 的 `/overlay` 注入约定一致。
- 初始注入：`window.__LYRICSTAGE_BOOT__ = { skinId, skinName, params, customCss, state, serverTime, wsPath }`。
- WS 消息：`state`（全量 state + serverTime）、`skin`（`skinId`, `settings:{params,customCss}`, serverTime）。`skinId` 变化→`location.reload()`；同 id→实时应用参数与 customCss，无需刷新。
- 运行时负责：连接 WS、时钟外推、当前/下一句/翻译/罗马音/封面/进度绑定、参数 → CSS 变量与 `data-param-*` 属性、customCss 注入、占位/加载/纯音乐/失联状态、可选的 `window.LyricStage` JS API（`onState` / `onFrame` / `getView` / `ready`）。
- 初始 `params` 应来自 boot；`skin` 消息更新后同步。CSS 变量：`--<key>`；toggle→`1|0`；range 若有 `cssUnit` 则拼接单位，否则原始数值；其他原值。根元素还提供：`data-param-<key>`、`data-status`、`data-playing`、`data-live`、`data-has-track`、`data-lyrics-status`、`data-has-lyrics`、`data-has-current`、`data-has-translation`、`data-has-next`、`data-synced`、`data-instrumental`、`data-source-mode`；CSS 变量 `--ls-progress`、`--ls-line-progress`、`--ls-position-ms`、`--ls-duration-ms`。
- 文本绑定 `data-lyric="title|artist|album|current|translation|romaji|next|nextTranslation|prev|prevTranslation|time|duration|progressPercent|sourceName|providerName"`；图片 `data-lyric="albumArt"`；列表 `data-lyric="lines"`（运行时生成 `.ls-line[data-state]`）。字段缺失时的占位规则见 SKIN_FORMAT。
- 5 套内置皮肤：`pure`（纯歌词 / 默认极简直播：标题、歌手、当前歌词、可选翻译、细进度线；舞台像素默认 2560×1440，各组件可按 X/Y 像素自由定位并可拖动）、`aurora`（极光玻璃）、`cinema`（电影字幕 / 全屏氛围）、`neon`（霓虹脉冲）、`paper`（纸上留白 · 浅色）。每套至少 12 个可调参数，覆盖色彩、字体、字号、间距、背景、显隐、动效等；素材全部本地，不依赖外网；其它皮肤设计基准 1920×1080，透明背景，安全区合理，OBS 中可直接叠加。
- 另交付 1 个示例 `.lskin`（建议 `examples/lyricstage-radio.lskin`，可导入控制台），用于证明皮肤包格式可扩展；由 skin-artist 生成并放到 `public/examples/lyricstage-radio.lskin`（或告知 Lead 放置位置）。
- 视觉质量是核心验收项：字体层次、留白、动效、可读性（直播场景中文字清晰、有足够对比/描边/阴影）必须到位；请用真实浏览器截图自检并迭代。

## 10. 控制台（ui-designer）

- 纯静态 `public/admin/index.html + styles.css + app.js`（可拆多文件），无构建步骤、不依赖外网 CDN。字体：`/assets/fonts.css`，可用族 `Manrope`、`Bricolage Grotesque`、`LyricStage Sans`、`LyricStage Serif`、`LXGW WenKai`。
- 视觉方向：高级、克制、有舞台感；深色墨黑底 + 奶油白文字 + 荧光青柠主色，适量暖橙；左侧导航 + 主内容；16:9 预览、实时参数面板、卡片/皮肤画廊。避免模板化 AI 紫色渐变与过度圆角；细节（间距、字体、动效、hover/focus、空状态、toast）必须打磨。桌面优先（1440×900 与 1920×1080 好看），1024 以下可用。
- 页面：`舞台`（预览 + 正在播放 + 传输控制 + 状态）、`外观`（参数表单 + 实时预览 + 自定义 CSS + 偏移）、`皮肤`（皮肤库、导入/导出、格式说明）、`音源`（模式、SMTC 诊断、点歌台/搜索/锁定/本地 LRC、歌词来源偏好）、`OBS 联动`（地址复制、连接配置、测试、一键添加）、`开发者`（API/WS/插件/日志）。
- 交互：读取 `/api/bootstrap`，WS `/ws?role=admin` 接收 `state` / `skin`；参数改动 PATCH 并防抖；视觉预览 iframe 指向 `/overlay`（16:9，透明叠加在控制台设计的直播场景背景上）；所有按钮给 loading/禁用/成功失败反馈；危险操作（删除皮肤）需确认；错误 toast 显示后端 `error`。空状态/未连接 OBS/SMTC 不可用必须有清晰引导。
- 完整 API 见 §4–§6；如接口不足，与 Lead 协商补充，不直接改后端。
- 用真实浏览器 + 真实后端做端到端自检；正式截图为 `screenshots/lite.png`（默认极简页）与 `screenshots/obs-real.png`（真实 OBS 输出），由 Lead 统一输出。

## 11. 验收门槛

- `npm start` 后：控制台可打开，演示曲目播放时 `/overlay` 实时显示同步歌词、翻译、进度；换皮肤/调参实时生效并持久化。
- 真实网易云：开启 SMTC 后自动识别曲目、自动匹配歌词；真实 OBS：WebSocket 一键添加浏览器源并显示歌词。
- `npm test` 全绿；`npm run test:e2e` 通过；README、SKIN_FORMAT、PLUGIN_API 完整可操作。
- 代码整洁，中文文案一致，无明显控制台错误；OBS 浏览器源透明、无滚动条、无鼠标。

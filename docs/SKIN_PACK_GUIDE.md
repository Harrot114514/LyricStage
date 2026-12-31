# 皮肤包制作与打包指南（.lskin）

> 面向想制作、分享或二次改造 LyricStage 皮肤的作者。
> 皮肤格式的字段级权威说明见 [SKIN_FORMAT.md](./SKIN_FORMAT.md)；本文以官方示例包 **「深夜电台 / Midnight Radio」** 为样本，讲清楚从源文件到可导入 `.lskin` 的完整流程、容易踩的坑，以及如何验证。

## 1. 先看成品

| 位置 | 内容 |
|---|---|
| `examples/skins/radio/` | 「深夜电台」完整源文件（可读、可改、可复制为新皮肤） |
| `public/examples/lyricstage-radio.lskin` | 由源文件打包出的 zip，可直接导入控制台 |
| `scripts/make-example-skin.mjs` | 打包脚本（校验 manifest → 生成 zip → 回读校验） |
| `scripts/preview-skin-*.mjs` | Lead 的皮肤预览抓图脚本（可选参考） |

导入方式二选一：

- 控制台 → **皮肤** → **导入皮肤包** → 选择 `lyricstage-radio.lskin`；
- 或调用接口：`POST /api/skins/import`，body 为 `{ "filename": "lyricstage-radio.lskin", "dataBase64": "<zip 的 base64>" }`。

导入成功后服务端会：把包内文件解压到用户皮肤目录 → 应用包内 `preset.json` 的参数与 `customCss` → 自动把该皮肤设为激活皮肤。再次导入同 `id` 会覆盖旧版本；**不能**占用内置 `pure / aurora / cinema / neon / paper` 的 id。

## 2. 一个 `.lskin` 里有什么

`.lskin` 就是一个普通 zip（不是专有二进制）。**根目录直接是皮肤文件**，不要再套一层文件夹（虽然后端兼容多包一层顶级目录，但控制台与示例包都以根目录为准）：

```
lyricstage-radio.lskin
├─ skin.json       清单：id、名称、入口文件、参数声明（必需）
├─ stage.html      body 片段：只写 <div>…</div>，不要 <html>/<head>/<body>
├─ style.css       皮肤样式（可拆成多个文件，在 styles 里按顺序声明）
├─ skin.js         可选脚本：在 overlay-runtime.js 之后加载
├─ preview.png     可选 16:9 预览图（建议 1280×720 或 1920×1080）
└─ preset.json     可选预设：{ "params": {…}, "customCss": "" }
```

`examples/skins/radio/` 就是以上 6 个文件；没有构建步骤，浏览器直接加载。皮肤可以附带自己的本地图片/音频等资源（用相对路径引用即可，`/overlay` 会注入 `<base href="/skin-assets/<id>/">`），但**不要引用外网资源**——OBS 浏览器源应离线可用。

`.lskin` 的限制（服务端 `src/skins.js` 强制执行）：导入包 ≤ 40 MB、解压后 ≤ 90 MB、文件数 ≤ 500；禁止携带 `.exe .bat .cmd .ps1 .vbs .dll .node .exe` 等可执行扩展名；zip 内路径必须相对且不能含 `..`。

## 3. skin.json 速查

```json
{
  "format": "lyricstage-skin",
  "formatVersion": 1,
  "id": "radio",
  "name": "深夜电台",
  "subtitle": "Midnight Radio · 示例皮肤包",
  "version": "1.0.0",
  "author": "LyricStage 示例工坊",
  "description": "一两句话介绍视觉方向与适用场景。",
  "stage": "stage.html",
  "styles": ["style.css"],
  "script": "skin.js",
  "preview": "preview.png",
  "capabilities": ["synced-lyrics", "translation", "album-art", "progress", "placeholders", "js-api"],
  "params": [ /* 见下 */ ]
}
```

| 字段 | 说明 |
|---|---|
| `format` / `formatVersion` | 固定 `"lyricstage-skin"` / `1`，缺一不可 |
| `id` | `[a-z0-9][a-z0-9-_]{1,39}`；内置 id 不可覆盖；示例用 `radio` |
| `name` | 显示名（≤60 字符） |
| `subtitle` / `version` / `author` | 副标题 ≤70、版本 ≤24、作者 ≤60 |
| `description` | ≤500 字符，出现在皮肤卡片上 |
| `stage` | 页面片段路径，默认 `stage.html` |
| `styles` | 样式文件数组，默认 `["style.css"]`；按数组顺序注入 |
| `script` | 可选皮肤脚本，在 `overlay-runtime.js` 之后加载 |
| `preview` | 可选预览图相对路径；**写了就必须真的放文件**，否则 `previewUrl` 为 `null` |
| `capabilities` | 自由字符串数组，仅展示/约定用（如 `synced-lyrics`、`translation`、`album-art`、`progress`、`placeholders`、`js-api`） |
| `params` | 可调参数数组，**至少 1 个、最多 40 个** |

### 3.1 参数（params）

每个参数形如：

```json
{
  "key": "lyricSize",
  "label": "歌词字号",
  "group": "排版",
  "type": "range",
  "default": 42,
  "min": 28,
  "max": 54,
  "step": 1,
  "unit": "px",
  "cssUnit": "px",
  "help": "显示在参数控件旁的一句说明。"
}
```

- `key` 必须匹配 `^[a-zA-Z][a-zA-Z0-9_]{0,39}$` —— **不能有连字符**，推荐 camelCase（如 `lyricSize`、`stationName`）或下划线。
- `type` 仅支持：`color`、`range`、`select`、`toggle`、`text`、`textarea`、`font`（`font` 与 `select` 同构，需 `options`）。
- `select` / `font`：必须提供 `options: [{ "label": "…", "value": "…" }]`；`default` 不在选项里会回退到第一个。
- `range`：`min < max`，`step` 默认 1，越界自动 clamp；`cssUnit` 非空时 CSS 变量值会拼上单位（如 `42px`、`-0.35deg`），但 `data-param-*` 始终是原始数值字符串。`unit` 只影响控制台后缀显示。
- `toggle`：`default` 为布尔值。
- `help` ≤160 字符；`label` ≤40 字符；`group` ≤24 字符（控制台按 group 分组显示，顺序按参数在数组中出现的位置）。

### 3.2 参数 → CSS 变量 / data 属性

运行时（`public/overlay-runtime.js`）会把每个参数同时写到根元素 `<html>`：

| 参数类型 | CSS 变量 `--<key>` / 小写别名 | `data-param-<key 全小写>` |
|---|---|---|
| `range` | 有 `cssUnit` 则 `数值+单位`，否则原始数值 | 原始数值字符串 |
| `toggle` | `"1"` / `"0"` | `"1"` / `"0"` |
| `color` / `select` / `text` 等 | 原始字符串 | 原始字符串 |

例：`lyricSize` → `--lyricSize: 42px; --lyricsize: 42px;`，`<html data-param-lyricsize="42">`；`showDial` → `--showDial: 1`，`<html data-param-showdial="1">`。

> **三个常见坑**
> 1. CSS 里写 `[data-param-showdial="0"] .radio .radio__tuner { display:none }` —— 属性名**全小写**，值对 toggle 是 `"0"`/`"1"`，不是 `"false"`。
> 2. 不要定义与参数 key 同名的内部变量再用它自己：`.demo { --accent: var(--accent, #fff) }` 会自引用失效。用别名：`.demo { --amber: var(--accent, #f0b45f) }`（radio 即如此）。
> 3. CSS 变量区分大小写：`var(--lyricSize)` 与 `var(--lyricsize)` 都能用（运行时同时写两份），但 `[data-param-lyricSize]` 这种写法请统一改成全小写属性名。

### 3.3 设计稿与缩放

- 运行时默认把 `#ls-stage` 设为 **1920×1080**，再按 `min(innerWidth/1920, innerHeight/1080)` 用 `transform: scale()` 居中。控制台 16:9 预览 iframe、OBS 任意 16:9 浏览器源都靠它等比缩放。（可选：皮肤参数提供 `stageWidth` / `stageHeight` 时，以该舞台像素为准——纯歌词 v1.2 默认 2560×1440，与 OBS 浏览器源宽高对齐。）
- 皮肤只需按 **1920×1080 px 绝对布局**写：最外层一个铺满 `#ls-stage` 的容器（`position:absolute; top:0; left:0; width:1920px; height:1080px` 或 `inset:0`），内部用 px / 百分比均可；**不要**用 `vw/vh`、媒体查询或自己再 `transform: scale()` 去适配真实视口，否则在缩放后的舞台里会错位。
- `/overlay` 已注入最小 reset（`html,body` 100% 高、透明、去滚动条）以及字体样式 `/assets/fonts.css`；可在本地使用的字体族：`LyricStage Serif`（Noto Serif SC 可变）、`LyricStage Sans`（Noto Sans SC 可变）、`LXGW WenKai`、`Manrope`、`Bricolage Grotesque`。
- 画布是透明的：不要给 `html/body` 铺满不透明底色；要压暗直播画面时用可选参数控制透明度（neon 的 `scrim`、paper 的 `backdrop` 都是默认 0）。

## 4. 运行时数据契约（写皮肤时最常用的部分）

### 4.1 根元素 `<html>` 上的状态

布尔一律 `"true"` / `"false"`：

`data-status`（`playing|paused|stopped`）、`data-playing`、`data-live`、`data-connected`、`data-has-track`、`data-lyrics-status`（`idle|loading|ready|missing|error`）、`data-has-lyrics`、`data-has-current`、`data-has-translation`、`data-has-next`、`data-has-prev`、`data-synced`、`data-instrumental`、`data-source-mode`、`data-has-art`、`data-has-source`、`data-has-provider`、`data-has-artist`、`data-has-album`、`data-placeholder`、`data-line-key`、`data-skin-id`、`data-skin-name`。

`data-placeholder` 取值：空字符串（正常）、`no-track`、`loading`、`missing`、`error`、`instrumental`、`unsynced`、`prelude`、`idle`。用它切换占位视觉最稳，例如：

```css
:root[data-placeholder="no-track"] .paper .paper__idle { display: block; }
```

额外 CSS 变量（根，继承到后代）：`--ls-progress`（0..1）、`--ls-line-progress`（0..1，当前句内进度）、`--ls-position-ms`、`--ls-duration-ms`、`--ls-art-url`（`url("…")` 或 `none`，可直接用于 `background-image`）、`--ls-art`（原始 URL 或空）、`--ls-stage-scale`。

### 4.2 `data-lyric` 绑定

文本：`title`、`artist`、`album`、`current`、`translation`、`romaji`、`next`、`nextTranslation`、`prev`、`prevTranslation`、`time`、`duration`、`progressPercent`、`sourceName`、`providerName`。
图片：`albumArt`（`<img data-lyric="albumArt">`，可多个，全部同步）；列表：`lines`（生成 `.ls-line[data-state]`，详见 SKIN_FORMAT）。

要点：

- **不要在绑定节点里手写占位文字**，运行时会按状态写入；文本为空时节点会加 `data-empty="true"`，可据此隐藏整行或做样式。无封面 / 加载失败时 `img` 会移除 `src` 并标 `data-empty="true"`，根 `data-has-art="false"`。
- 占位文案：无曲目时 `title="LyricStage"`、`artist="等待音乐"`、`current="等待音乐"`；歌词 `idle→"♪"`、`loading→"正在寻找歌词…"`、`missing/error→"暂未找到歌词"`、`instrumental→"纯音乐 · 请欣赏"`、前奏 `current="♪"` 且 `next` 为第一句；纯文本歌词（unsynced）会把所有行用 `\n` 连接写入 `current`（`translation` / `romaji` 用 ` · ` 连接），`current` 绑定节点会带 `data-multiline="true"`，记得加 `white-space: pre-line`（或按你的版式处理）。
- `time` / `duration` 为 `m:ss`（≥1 小时 `h:mm:ss`）；`progressPercent` 是 `"42%"` 这样的字符串。
- `sourceName` 取 `track.appName` → `track.appId` → 模式中文名；`providerName` 取歌词来源名。
- 切行时运行时会自动给 `current / translation / romaji / next / nextTranslation / prev / prevTranslation` 的绑定节点加 `.ls-enter`（先移除，强制 reflow，再加），可以直接写：
  ```css
  .radio [data-lyric="current"].ls-enter { animation: radio-line-in .42s both; }
  ```
  首次渲染也会触发一次。
- 运行时会在 `document` 上持续监听新出现的 `[data-lyric]` 节点（`skin.js` 后置插入也能绑定），但 `stage.html` 里写全更直观。

### 4.3 `window.LyricStage` JS API（在 `skin.js` 中使用）

`skin.js` 在 `overlay-runtime.js` 之后加载，直接使用 `window.LyricStage`：

```js
const api = window.LyricStage;
await api.ready;                    // Promise，运行时与 boot 参数已就绪
api.getView();                      // 当前 view（复用对象，字段见 SKIN_FORMAT）
api.getParams();                    // 当前完整参数
api.onState((view, state) => {});   // 注册时立即回调一次；状态/皮肤/连接变化时回调
api.onFrame((view, state) => {});   // 每个 rAF 调用（隐藏时 watchdog 降级）
api.on('line', (view, state) => {});// 事件：state / skin / line / connect / disconnect / ready / frame
api.off('line', fn);
```

`window` 上还会派发 `lyricstage:update`（`detail:{view,state,reason}`，播放中约 250ms 节流）、`lyricstage:line`（`detail:{lineKey,activeIndex,trackKey,placeholder}`）、`lyricstage:skin`（`detail:{skinId,params,customCss}`，同 id 实时调参时触发）、`lyricstage:ready`。切换皮肤 id 时运行时会 `location.reload()`；同 id 调参不会刷新页面，只更新 CSS 变量、`data-param-*` 与 `customCss`。

`view` 常用字段：`status / playing / placeholder / lyricsStatus / synced / instrumental / hasTrack / hasArt / positionMs / durationMs / progress / effectiveMs / activeIndex / lineProgress / current / translation / romaji / nextLine / nextTranslation / prevLine / prevTranslation / currentLine / nextLineData / title / artist / album / albumArt / time / duration / progressPercent / sourceName / providerName / lines / lineKey / trackKey / hasCurrent / hasTranslation / hasNext / hasPrev`。

## 5. 拆解「深夜电台」：示例包用到了什么

- **版式**：1920×1080 透明舞台底部一条 1680×216 的圆角「机身」，三栏网格：`212px` 小封面 / `1fr` 调频刻度 + 单行歌词 / `306px` 台名 + 时钟 + 电平表；底部 3px 进度线。底部间距、宽度、水平偏移、字号都是参数。
- **纯 CSS 数据绑定**：歌词、翻译、标题、歌手、时间、封面全部用 `data-lyric`；`--ls-progress` 直接驱动调频指针位置和底部进度条；`[data-param-showdial="0"]`、`[data-param-showmeter="0"]` 等控制显隐。
- **`skin.js` 的四件事**（完整源码见 `examples/skins/radio/skin.js`，注释逐段说明）：
  1. `api.getParams()` + `lyricstage:skin` 事件把 `stationName`（text 参数）写进台名节点。**为什么不用 CSS `content: var(--stationName)`？** 因为运行时写入的是裸字符串（如 `MIDNIGHT FM 98.6`），而 CSS `content` 需要带引号的 `<string>`；JS 写 `textContent` 最稳，也顺便让空值隐藏台名。皮肤需要在控制台实时调参时同步的 text 参数，都建议走这条路。
  2. `api.onState()` 订阅播放状态，驱动 `playing` 标志。
  3. `api.onFrame()` 每帧生成平滑的伪随机电平值，写入每个 `<i>` 的 `--vu`（CSS `transform: scaleY(var(--vu))`），并让 ON AIR 指示灯轻微闪烁；时钟也在这里按秒刷新（另有 500ms 定时器兜底，rAF 被挂起时时钟仍然走）。
  4. `api.on('line')` 在切行时给机身加 `.is-tune` 类，让调频指针轻颤一下。
- **降级**：没有运行时（比如把 `stage.html` 单独打开）时，脚本退化为读取 `<html data-playing>` + 本地 rAF；`prefers-reduced-motion` 下电平条改为静态图案、指针不颤。`skin.js` 里的逻辑都包在 `try` 或特性判断里，运行时缺字段也不会让整条字幕条报错。
- **参数**：12 个，覆盖色彩（4）、排版（2，含 text 参数）、布局（3）、内容显隐（3）；`preset.json` 与 manifest 默认值一致，导入即得到好看的默认外观。

## 6. 从零做一套自己的皮肤

1. 复制 `examples/skins/radio/` 到 `examples/skins/<my-id>/`（或直接新建目录）。
2. 改 `skin.json`：换 `id`（必须小写、不能与内置或已有用户皮肤冲突）、`name`、`description`、`params`；把 `preview` 先删掉或稍后补图。
3. 改 `stage.html`：最外层容器铺满 1920×1080；给可变文案挂 `data-lyric`；装饰元素保持静态。
4. 改 `style.css`：按 `--<key>` / `[data-param-<lowercase>]` 接参数；用 `--ls-progress` 等做动态；想好 `no-track / loading / missing / error / instrumental / unsynced / prelude` 的占位视觉。
5. 需要动态图形（电平、粒子、时钟、随参数改文案）时改 `skin.js`，按第 4.3 节使用 API；所有节点读取都做空值保护。
6. 自测（见第 7 节），生成 16:9 `preview.png`。
7. 写 `preset.json`（与默认值一致或另一套预设都行），打包、导入验证。

如果只想换个配色/字体，通常完全不用写 JS：改 manifest 的 `color` 参数默认值并在 CSS 中引用即可；需要二次创作时再动 HTML/CSS。

## 7. 自测清单

建议用真实服务（`npm start` 后用 `POST /api/stage/play {"demo":"starlight"}`、`POST /api/stage/seek`）配合 Playwright + Edge，在 1920×1080 下检查：

- [ ] 默认态：封面、标题、歌手、当前句、翻译、下一句、时间、进度都正确，无控制台错误。
- [ ] 长歌词：当前句换行 / 收尾正常，不把下一句或页脚挤出卡片/舞台；长曲名、长歌手名不破坏布局。
- [ ] 无翻译（`data-has-translation="false"`）、无下一句、无封面（`data-has-art="false"`）时不留空行/空框。
- [ ] 占位状态：无曲目（`no-track`）、`loading`、`missing`、`error`、`instrumental`、`prelude`、`unsynced`（纯文本）都能看懂且不破版。
- [ ] 播放 / 暂停 / 停止：指示、旋转、电平、ON AIR 等状态切换正确（可 `POST /api/stage/toggle`）。
- [ ] 深色底与浅色底叠加：文字有对比度；亮底上可读性不足时，用背景压暗参数解决并写进参数 `help`。
- [ ] 参数：每个参数从最小到最大、每个 select 选项、每个 toggle 都试一遍；切换后 `<html data-param-*>` / CSS 变量即时生效且不刷新。
- [ ] 透明背景：`/overlay` 不出现不透明满屏底色（除非用户主动调高背景压暗）；无滚动条；overlay 截图四角透明（如设计如此）。
- [ ] 不同视口：1920×1080、1280×720、控制台 16:9 iframe 均等比缩放；不依赖真实视口单位。
- [ ] 字体：离线断网后仍使用本地字体；不请求外网资源。
- [ ] 真实导入：控制台导入 `.lskin` → 自动激活 → 预设参数生效 → 导出 → 再导入，流程正常。
- [ ] 移动端/鼠标：OBS 里无鼠标交互需求；不依赖 hover 才显示内容。

开发过程中曾在 `screenshots/skins/` 留存大量自检图（`neon-*`、`paper-*`、`radio-*`、`real-*`、`params-*`）；为保持交付目录精简，这些 QA 图未随仓库分发，可按本指南流程在真实服务或隔离 harness 中重新生成。

## 8. 打包与验证

首选脚本（自动校验 + 固定打包顺序）：

```bash
# 默认：examples/skins/radio → public/examples/lyricstage-radio.lskin
node scripts/make-example-skin.mjs

# 自定义源目录 / 输出路径
node scripts/make-example-skin.mjs --src examples/skins/radio --out public/examples/lyricstage-radio.lskin
```

它会：

1. 读取并 `normalizeManifest()` 校验 `skin.json`（与后端导入同一套校验）；
2. 检查清单引用的 `stage`、`styles`、`script` 与 `preset.json` 是否存在；
3. 校验 `preset.json` 参数（非法值回退默认）、提示缺失的 `preview.png`；
4. 排除可执行文件与隐藏文件，按文件名排序写入 zip，**文件直接位于根目录**；
5. 回读 zip，确认 `skin.json` 在根目录且没有多余顶层目录，打印文件清单与 sha256。

也可以用系统 zip 手工打包，规则同上：在源目录内选中文件（不是选中文件夹）压缩，确保 `skin.json` 在 zip 根目录。打包后先自检：

```js
// 不用启动服务也能查清单
const { normalizeManifest } = require('./src/skins.js');
normalizeManifest(require('./examples/skins/radio/skin.json'), { dir: 'examples/skins/radio' });
```

再启动服务做真实导入/导出：

- `POST /api/skins/import`（base64）→ 返回 `{ok, skin, activeSkin, replaced}`；`skin.previewUrl` 非空说明预览图生效；
- `GET /api/skins/radio/export` → 下载 `.lskin`；导出包里的 `preset.json` 是**当前设置**（而不是源目录里的预设）；
- 控制台「皮肤」页导入/导出/删除均应正常。

> `preset.json` 只在导入时读取，不会复制进用户皮肤目录；之后控制台保存的 `skinSettings[id]` 才是该皮肤的当前设置。导出时服务端会用当前 settings 重新生成 `preset.json` 放进包内。

## 9. FAQ / 排错

**Q：颜色参数改了没反应？**
A：检查 CSS 是否用了 `var(--accent, …)` 的**同名内部变量**自引用；检查参数 key 大小写与 CSS 变量是否一致；用 DevTools 看 `<html>` 上 `--accent` 与 `data-param-accent` 是否更新。

**Q：toggle 参数在 CSS 里判断不生效？**
A：`[data-param-showdial="0"]`——属性名全小写，值是 `"0"`/`"1"`（不是 `false`）。根上的状态属性（`data-playing` 等）才是 `"true"`/`"false"`。

**Q：文字一直不出现 / 被清空？**
A：不要把占位文字写进带 `data-lyric` 的节点；运行时会管理其 `textContent`。要自定义空状态，用 `data-placeholder` 或 `[data-empty="true"]` 控制另一块静态元素显示。

**Q：`preview.png` 在控制台不显示？**
A：manifest 写了 `preview` 之后必须真的把文件放进皮肤目录并重新导入；`preview` 不写则 `previewUrl` 为 `null`，这是允许的。导入后再 `GET /api/bootstrap` 确认 `previewUrl`。

**Q：我用 `vw` 做了响应式，控制台 iframe 里挤在一起？**
A：删掉视口单位与媒体查询，按 1920×1080 设计稿写 px；运行时统一缩放 `#ls-stage`。

**Q：`text` 参数用 CSS `content` 不显示？**
A：CSS 自定义属性是 token 流，裸文本不是 `<string>`；请像 radio 的 `stationName` 一样用 `LyricStage.getParams()` + `lyricstage:skin` 事件写 `textContent`。

**Q：歌词太长把卡片撑出舞台？**
A：给当前句设置 `-webkit-line-clamp`（neon 3 行 / paper 2 行）并用 `text-wrap: balance`，同时确保容器 `overflow: hidden`、`overflow-wrap: anywhere`；参数范围要留出余量，并在 `help` 中说明长句处理方式。`lines` 列表模式则把滚动交给运行时（`data-follow`）。

**Q：导入提示 id 冲突？**
A：不能导入与内置皮肤同 id 的包（`pure/aurora/cinema/neon/paper`）；改 `skin.json` 里的 `id`，同时同步 `examples/skins/<id>` 目录名（源目录名不强制等于 id，但推荐一致）。

## 10. 参考文件

- 格式与运行时权威说明：`docs/SKIN_FORMAT.md`、`public/overlay-runtime.js`
- 示例源文件：`examples/skins/radio/{skin.json,stage.html,style.css,skin.js,preset.json,preview.png}`
- 内置皮肤参考：`skins/pure/`（纯歌词，默认极简直播，14 参数）、`skins/neon/`（赛博霓虹，25 参数）、`skins/paper/`（浅色纸卡，27 参数）、`skins/aurora/`、`skins/cinema/`
- 打包脚本：`scripts/make-example-skin.mjs`；服务端导入/导出/校验：`src/skins.js`
- 自检截图：按本指南流程重新生成（不随仓库分发）

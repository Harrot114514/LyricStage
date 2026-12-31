# LyricStage 皮肤格式规范（v1）

> 适用版本：`formatVersion: 1`；权威实现：`public/overlay-runtime.js`（运行时）与 `src/skins.js`（清单校验 / 导入导出）。
> 面向所有想制作、改造、打包 LyricStage 歌词舞台皮肤的人。**本文件与 `docs/CONTRACT.md` §9 一致**；打包、导入、踩坑与自测清单另见 [SKIN_PACK_GUIDE.md](./SKIN_PACK_GUIDE.md)。
>
> 官方完整示例：「深夜电台 / Midnight Radio」→ `examples/skins/radio/`、`public/examples/lyricstage-radio.lskin`。
> 内置皮肤：`skins/pure`（纯歌词，默认极简直播）、`skins/aurora`（极光夜航）、`skins/cinema`（胶片情书）、`skins/neon`（霓虹脉冲）、`skins/paper`（纸上留白）。 

---

## 目录

1. [皮肤是什么](#1-皮肤是什么)
2. [目录结构、清单字段与 `.lskin` 包](#2-目录结构清单字段与-lskin-包)
3. [参数（params）schema 与运行时映射](#3-参数params-schema-与运行时映射)
4. [舞台、画布与 1920×1080 缩放](#4-舞台画布与-19201080-缩放)
5. [DOM 绑定：`data-lyric`](#5-dom-绑定data-lyric)
6. [根状态属性、状态变量与占位规则](#6-根状态属性状态变量与占位规则)
7. [行列表 `data-lyric="lines"` 与 `data-follow`](#7-行列表-data-lyriclines-与-data-follow)
8. [切换动画 `.ls-enter`、`data-line-key` 与动态节点](#8-切换动画-ls-enterdata-line-key-与动态节点)
9. [JS API：`window.LyricStage` 与自定义事件](#9-js-apiwindowlyricstage-与自定义事件)
10. [运行时行为：时钟、WS、降级与错误处理](#10-运行时行为时钟ws降级与错误处理)
11. [完整最小示例（可直接复制）](#11-完整最小示例可直接复制)
12. [官方示例 radio 的拆解](#12-官方示例-radio-的拆解)
13. [打包、导入、导出与调试](#13-打包导入导出与调试)
14. [安全边界（务必阅读）](#14-安全边界务必阅读)
15. [已知边界与稳定性约定](#15-已知边界与稳定性约定)
16. [常见问题 FAQ](#16-常见问题-faq)

---

## 1. 皮肤是什么

一套 LyricStage 皮肤就是一个**纯静态网页片段 + 样式 + 可选脚本 + 清单**，由服务端组装进 `/overlay` 后运行在 OBS 浏览器源或控制台预览 iframe 中：

```
浏览器打开 /overlay
  └─ 服务端读取激活皮肤 → 组装 HTML：
       <head> 字体 / 皮肤 styles[] / <style id="ls-custom-css"> / boot 数据
       <body> <div id="ls-stage"> + stage.html 片段
              <script src="/overlay-runtime.js">
              <script src="<皮肤脚本>">（可选）
```

- **没有构建步骤**：浏览器直接加载 HTML / CSS / JS。
- 皮肤按 **1920×1080 设计稿**写绝对布局；运行时统一把 `#ls-stage` 等比缩放并居中（见 §4）。
- 透明画布：`html/body` 透明、无滚动条；OBS 里可直接叠加在游戏/摄像头画面之上。
- 歌曲、歌词、封面、进度、参数全部由运行时通过 `data-lyric` 绑定与 CSS 变量/根属性提供；皮肤不需要认识后端接口，也不需要自己连 WebSocket。
- 需要动态图形（电平表、粒子、时钟、随参数改文案等）时写可选的 `skin.js`，使用 `window.LyricStage`（见 §9）。

**文件名与路径都是相对的**：`skin.json` 里的 `stage`、`styles[]`、`script`、`preview` 均相对于皮肤目录；`/overlay` 会注入 `<base href="/skin-assets/<id>/">`，所以 `stage.html` 里的相对资源路径（`cover.png`、`bg.webp`）会从皮肤资源目录加载。接口与字体仍建议用绝对路径（`/api/...`、`/fonts/...`）。

---

## 2. 目录结构、清单字段与 `.lskin` 包

### 2.1 皮肤目录

```
skins/aurora/                 ← 内置皮肤目录（或 data/skins/<id>/ 用户皮肤）
├─ skin.json                 清单（必需）
├─ stage.html                body 片段（必需，路径可在清单中改名）
├─ style.css                 样式（必需，至少一个；可拆多个并在 styles 中声明）
├─ skin.js                   可选脚本，在 overlay-runtime.js 之后加载
├─ preview.png               可选 16:9 预览图（写了 preview 字段就必须真实存在）
└─ assets/...                可选：皮肤自带的图片/音效/字体等本地资源
```

内置皮肤位于 `skins/<id>/`（id 必须等于目录名，且 `pure / aurora / cinema / neon / paper` 为保留内置 id）。用户皮肤由控制台导入/删除，落盘在 `data/skins/<id>/`（数据目录可用 `LYRICSTAGE_DATA_DIR` 覆盖）。

### 2.2 `.lskin` 包规范

`.lskin` **就是一个普通 zip**（可以改后缀，也可以用任意 zip 工具打开）。约定：

- zip **根目录**直接放 `skin.json`、`stage.html`、`style.css` 等；不要多套一层文件夹。  
  （服务端导入时兼容"整个包多包了一层顶级目录"的情况，但导出与控制台/示例包都以根目录为准。）
- 可选文件：
  - `preset.json`：导入时应用的一套预设参数，形如 `{ "params": { ... }, "customCss": "" }`。**只在导入时读取**，不会复制进用户皮肤目录；之后以 `data/config.json` 的 `skinSettings[id]` 为准。缺省或非法时导入会回退到清单默认值/忽略非法值。
  - `preview.png`：预览图；清单 `preview` 字段指向它。导出时若存在会一并打包。
- 其余文件（图片、字体、音效等）按相对路径保留；`skin.json` 引用的 `stage` / `styles[]` / `script` 必须存在，否则导入失败。
- 服务端导入限制（`src/skins.js`）：
  - 压缩包 ≤ 40 MB；解压后 ≤ 90 MB；文件数 ≤ 500；
  - 拒绝可执行/脚本扩展名：`.exe .bat .cmd .com .ps1 .vbs .vbe .scr .msi .dll .node .jar .lnk .reg` 等；
  - zip 内路径必须相对，禁止 `..`、绝对路径、盘符、空字节；
  - `id` 必须是 `[a-z0-9][a-z0-9-_]{1,39}`；**不能与内置皮肤（`pure/aurora/cinema/neon/paper`）同 id**；用户皮肤同 id 再次导入视为覆盖；
  - 导入成功后自动应用 `preset.json`（如有）并把该皮肤设为激活皮肤；
  - 导出（`GET /api/skins/:id/export`）会把**当前设置**重新写成包内 `preset.json`（即使源目录里没有）。
- 导出文件名为 `<id>.lskin`。导入/导出接口见 §13。

### 2.3 `skin.json` 字段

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
  "params": [ /* 见 §3，至少 1 个、最多 40 个 */ ]
}
```

| 字段 | 必需 | 类型 / 约束 | 说明 |
|---|---|---|---|
| `format` | ✅ | 固定 `"lyricstage-skin"` | 不是该值会校验失败 |
| `formatVersion` | ✅ | 固定 `1`（数字） | 仅支持 v1 |
| `id` | ✅ | `^[a-z0-9][a-z0-9-_]{1,39}$` | 皮肤唯一标识；决定 `/skin-assets/<id>/` 与 `data-skin` |
| `name` | ✅ | ≤ 60 字符 | 显示名 |
| `subtitle` |  | ≤ 70 字符 | 副标题/气质标签 |
| `version` |  | ≤ 24 字符，默认 `1.0.0` | 皮肤版本 |
| `author` |  | ≤ 60 字符，默认"未署名" | 作者 |
| `description` |  | ≤ 500 字符 | 皮肤库卡片说明 |
| `stage` |  | 相对路径，默认 `stage.html` | HTML **body 片段**；不要包含 `<html>/<head>/<body>`，不要放 `<script>`（脚本用清单 `script` 字段声明，或写在片段里的内联脚本也可以） |
| `styles` |  | 字符串数组，默认 `["style.css"]`；至少一个 | 按数组顺序注入 `<link rel="stylesheet">` |
| `script` |  | 相对路径，可选 | 在 `overlay-runtime.js` 之后加载（经典脚本，非 module）；不写则无脚本 |
| `preview` |  | 相对路径，可选 | 写了就必须存在，否则预览图 URL 为 `null` |
| `capabilities` |  | 字符串数组，最多 20 项 | 自由标签，用于展示/约定：`synced-lyrics`、`translation`、`album-art`、`progress`、`placeholders`、`lines`、`js-api`、`example` 等 |
| `params` | ✅ | 1–40 个对象 | 参数声明，见 §3 |

> 清单里未识别的字段会被服务端忽略；`params` 超过 40 个只保留前 40 个；未知 `type` 会校验失败。

---

## 3. 参数（params）schema 与运行时映射

### 3.1 参数对象

```json
{
  "key": "lyricSize",
  "label": "歌词字号",
  "group": "排版",
  "type": "range",
  "default": 42,
  "min": 28,
  "max": 64,
  "step": 1,
  "unit": "px",
  "cssUnit": "px",
  "help": "1920 设计稿像素；超长句会自动换行。"
}
```

| 字段 | 适用类型 | 说明 |
|---|---|---|
| `key` | 全部 | **必填**，`^[a-zA-Z][a-zA-Z0-9_]{0,39}$`；**不允许连字符**。推荐 camelCase（`lyricSize`、`showArt`）或下划线。同一皮肤内不可重复。 |
| `label` | 全部 | 控件标签，默认取 key；≤ 40 字符 |
| `group` | 全部 | 控制台分组名，默认"其他"；≤ 24 字符；按参数数组顺序展示 |
| `type` | 全部 | `color` / `range` / `select` / `toggle` / `text` / `textarea` / `font` 之一 |
| `default` | 全部 | 默认值（见各类型约束） |
| `help` | 全部 | 可选说明，≤ 160 字符，显示在控件旁 |
| `min` / `max` / `step` | `range` | `min < max`；`step` > 0，默认 1；`default` 会被 clamp；控制台/服务端 clamp |
| `unit` | `range` | **仅显示用**后缀（如 `px`、`%`、`em`、`s`），不参与 CSS 变量拼接 |
| `cssUnit` | `range` | 非空时，CSS 变量值 = 数值 + 单位（如 `42px`、`0.02em`、`-0.35deg`）；`data-param-*` 始终是**原始数值字符串**（`"42"`） |
| `options` | `select` / `font` | 必填，`[{ "label": "显示名", "value": "值" }]`，最多 40 项；`value` 会原样写入 CSS 变量 / data 属性 |
| `value` | 全部 | 统一按字符串与颜色规则规范化后存储 |

**各类型规范化规则（服务端 `src/skins.js`）：**

| 类型 | `default` / 输入处理 | 备注 |
|---|---|---|
| `color` | 接受 `#rgb` `#rgba` `#rrggbb` `#rrggbbaa`、`rgb()/rgba()/hsl()/hsla()`、`transparent`、3–24 字母颜色名；非法输入回退 `default`/`#ffffff` | 颜色选择器一般只产生 6 位 hex |
| `range` | 转数字并 clamp 到 `[min,max]`；非数字回退默认值 | `data-param-*` 为原始数值字符串 |
| `select` / `font` | 字符串；不在 `options[].value` 中则回退 `default`；`default` 不存在时取第一个选项 | `font` 与 `select` 同构：`value` 可直接写字体栈 |
| `toggle` | 布尔值；运行时输出 `"1"` / `"0"` | `default` 建议写 `true/false` |
| `text` | 字符串，≤ 160 字符 | 写入 CSS 变量时是**裸 token**，见下方注意 |
| `textarea` | 字符串，≤ 600 字符 | 同上；适合多行文本/CSS 片段，一般用 JS 读取 |

> **`text` 参数与 CSS `content` 的坑**：运行时把值原样写入 `--<key>` 与 `data-param-*`。若值是一段普通文字（如 `MIDNIGHT FM 98.6`），`content: var(--stationName)` 会被 CSS 当成关键字/token 而无效。要显示文字请像官方 radio 一样在 `skin.js` 中 `getParams()` 后写入 `textContent`，或改用 `select` 给出带引号的字体栈/枚举值。`data-param-*` 可以用 `attr()`（现代 Chromium）或属性选择器做样式判断。

### 3.2 运行时映射（写 CSS 时最重要）

boot 里的 `params` 已经是「清单默认值 + 用户覆盖」的合并结果；运行时按 `paramsSchema` 类型，把每个参数写到**根元素 `<html>`**：

| 参数类型 | CSS 自定义属性 | `data-param-*` 属性 |
|---|---|---|
| `range`（有 `cssUnit`） | `--<key>` = 数值+单位；同时写小写别名 `--<key 全小写>` | `data-param-<key 全小写>` = 原始数值字符串 |
| `range`（无 `cssUnit`） | 原始数值 | 原始数值字符串 |
| `toggle` | `"1"` / `"0"`（两套别名都写） | `"1"` / `"0"` |
| `color` / `select` / `font` / `text` / `textarea` | 原始字符串 | 原始字符串 |

- **CSS 变量**：`--<key>`（保留大小写）**和**小写别名 `--<key.toLowerCase()>` 都写。CSS 变量区分大小写，所以 `var(--lyricSize)` 与 `var(--lyricsize)` 都能取到值；推荐统一用原 key 大小写（如 `--lyricSize`）。
- **`data-param-*`**：契约口径是 `data-param-<key 全小写、无连字符>`：
  - `showArt` → `data-param-showart`
  - `glassOpacity` → `data-param-glassopacity`
  - `backdropStyle` → `data-param-backdropstyle`
  - `lyricOffsetY` → `data-param-lyricoffsety`
  - `toggle` 的值是 `"1"` / `"0"`，**不是** `"true"/"false"`；根状态属性（`data-playing` 等）才是 `"true"/"false"`。
  - **兼容别名**：为了照顾 CSS 作者的直觉，运行时对多词 key 还会额外写一份 kebab 别名：`data-param-show-art`、`data-param-backdrop-style`、`data-param-lyric-offset-y`。两种写法都能命中；本规范示例以 canonical 全小写为准，**不要同时依赖两者**。
- 运行时会把 schema 中有默认值、但 `params` 中缺失的 key 用默认值补齐后再映射（防御性）；`params` 里多出的未知 key 也会按启发式映射（后端正常不会产生）。
- `report`/`boot` 调参流程：控制台 `PATCH /api/skin/params` → 服务端保存并广播 WS `{type:'skin', skinId, settings:{params, customCss}, serverTime}` → 同一 `skinId` 时运行时**不刷新页面**，只重算 CSS 变量、`data-param-*` 与 `customCss`；`skinId` 变化时运行时 `location.reload()`，由服务端按新皮肤重新组装 `/overlay`。
- `customCss` 被注入到 `<style id="ls-custom-css">`（`/overlay` 已存在则复用，否则创建并 append 到 `<head>` 末尾）。它排在皮肤 `styles[]` 之后，用于用户级覆盖。切换皮肤/重置参数时随之更新或清空。

**示例**

```
skin.json: { "key": "lyricSize", "type": "range", "min": 28, "max": 64, "cssUnit": "px" }  用户值 42
→ <html style="--lyricSize: 42px; --lyricsize: 42px; ..." data-param-lyricsize="42">

skin.json: { "key": "showVinyl", "type": "toggle", "default": true }
→ <html style="--showVinyl: 1; --showvinyl: 1; ..." data-param-showvinyl="1" data-param-show-vinyl="1">

skin.json: { "key": "align", "type": "select", "options": [{"label":"左","value":"left"}, ...] }  用户值 center
→ <html style="--align: center; ..." data-param-align="center">
```

```css
/* 推荐写法：数值带单位时直接用；开关用 data 属性 */
.mini__current { font-size: var(--lyricSize, 42px); }
:root[data-param-showtranslation="0"] .mini__translation { display: none; }
:root[data-param-align="center"] .mini__current { text-align: center; }
```

> 注意：**不要**在皮肤内部再定义与参数 key 同名的变量并自引用（`.x { --accent: var(--accent, #fff) }` 会自引用失效）。需要内部别名时换一个名字：`.x { --amber: var(--accent, #f0b45f) }`。

---

## 4. 舞台、画布与 1920×1080 缩放

### 4.1 运行时统一缩放

服务端 `/overlay` 固定输出：

```html
<body>
  <div id="ls-stage">
    <!-- 你的 stage.html 片段 -->
  </div>
  <script src="/overlay-runtime.js"></script>
  <script src="/skin-assets/<id>/skin.js"></script>  <!-- 可选 -->
</body>
```

运行时在 `<head>` 最前注入最小基础样式（`<style id="ls-runtime-base">`），并在初始化/窗口 resize 时给 `#ls-stage` 设置缩放：

```css
html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }
#ls-stage {
  position: fixed; left: 50%; top: 50%;
  width: 1920px; height: 1080px;
  transform-origin: center center;
  transform: translate(-50%, -50%) scale(var(--ls-stage-scale, 1));
  overflow: hidden; background: transparent;
}
```

- 缩放系数 = `min(innerWidth / 1920, innerHeight / 1080)`，结果写入 `#ls-stage` 与 `<html>` 的 `--ls-stage-scale`。
  - 16:9 视口（1920×1080、1280×720、控制台 16:9 iframe）→ 正好铺满；
  - 其他比例视口 → 等比 contain 居中，多出来的区域透明。
- **可选：自定义舞台像素**。如果皮肤参数提供 `stageWidth` / `stageHeight`（`range` 类型、`cssUnit: 'px'`），运行时会把它们写入 `--stageWidth` / `--stageHeight`，并据此设置 `#ls-stage` 的宽高；缩放系数改为 `min(innerWidth / stageWidth, innerHeight / stageHeight)`。纯歌词 v1.2 用这个机制把舞台默认设为 **2560×1440**，与 OBS 浏览器源宽高对齐；其它皮肤不提供这两个参数时仍按 1920×1080 设计稿。
- 若 `#ls-stage` 缺失（例如把运行时单独放进页面），运行时会在 `<body>` 末尾创建它并把非 `<script>/<style>/<link>/<noscript>` 的可视内容搬进去；正常 `/overlay` 不需要依赖这个兜底。

### 4.2 皮肤怎么写

- **默认按 1920×1080 设计稿写 px**（提供 `stageWidth` / `stageHeight` 的皮肤则按参数指定的舞台像素写；纯歌词 v1.2 默认 2560×1440）：最外层写一个铺满舞台的容器：
  ```css
  .aurora, .cinema { position: absolute; inset: 0; }   /* #ls-stage 已固定 1920×1080 */
  ```
  或在最外层加 `width: 1920px; height: 1080px; position: relative;`。
- **不要**用 `vw` / `vh` / `@media` 去响应视口，也**不要**自己再 `transform: scale()`；否则会被运行时缩放二次放大/错位。百分比、px、em、CSS 变量都可以。
- 想缩放整块设计稿时，用内部元素的 `em`/百分比，或根据参数 `--xxx` 做 `calc()`；不要修改 `#ls-stage` 的尺寸/变换（除非你在做特殊覆盖，且需自行保证不同视口正确）。
- 画布（`<canvas>`）建议写死 `width="1920" height="1080"`（或按 1920×1080 比例再乘 DPR），由 `#ls-stage` 统一缩放；不要按 `window.innerWidth` 动态设画布尺寸。
- **透明**：不要给 `html/body` 铺不透明满屏底色；需要压暗直播画面时用参数控制透明度（如 cinema 的 `backdropOpacity`、`backdropStyle`）。`#ls-stage` 自身 `overflow: hidden`，超出 1920×1080 的内容会被裁掉。
- 运行时已全局隐藏滚动条（`html/body/#ls-stage` 与所有元素），`body` 不会出现滚动条；请把需要滚动的区域（如 `data-lyric="lines"` 容器）自己写好高度与 `overflow-y: auto`。
- 图片/资源用**本地文件**或 `/demo/...`、`/assets/...` 等站内路径；不要引外网 CDN，OBS 离线也应可用。
- 字体已由 `/assets/fonts.css` 全局加载，可用族：
  - `LyricStage Serif`（思源宋体可变字重，200–900）
  - `LyricStage Sans`（思源黑体可变字重，200–900）
  - `LXGW WenKai`（霞鹜文楷，400/500）
  - `Manrope`、`Bricolage Grotesque`（拉丁/数字）
  
  字体栈示例：`font-family: "LyricStage Serif", "Noto Serif SC", serif;`。
- 设计稿外的安全区：OBS 可能裁切/缩放，建议内容距舞台边缘留 48–96px；下三分之一皮肤注意别遮住主播的脸和直播平台 UI。

### 4.3 性能建议（OBS / 低配机器尤其重要）

- **不要在 OBS 里依赖 `backdrop-filter`**：浏览器源是透明画布，`backdrop-filter` 模糊不到 OBS 里的游戏/摄像头画面，只能模糊页面内部；还会在背后有动画时造成严重的合成开销。玻璃感请用半透明底 + 径向渐变柔光 + 颗粒 + 描边高光实现。
- 大面积 `filter: blur()` 叠在逐帧更新/动画的层上代价高。优先：
  - 用 `radial-gradient` 做光晕（本身就有柔和过渡），只对 `transform` / `opacity` 做动画；
  - 需要模糊背景时，尽量对**静态**图层做一次模糊（如 cinema 的模糊封面），避免整卡片/整屏 `backdrop-filter`；
  - 逐帧只更新 CSS 变量（`--ls-progress` 等），不要每帧改文字/改 DOM 结构（运行时已经这样做）。
- 进度条/当前句进度用 `transform: scaleX(var(--ls-progress))`，避免逐帧改 `width` 造成布局。
- 动画尽量加 `will-change: transform`；尊重 `data-param-motion="off"`（或 `@media (prefers-reduced-motion: reduce)`）关闭动效。
- 首屏在无 GPU 的 headless/软件渲染环境可能有 1–2 秒栅格预热，之后稳定 60fps+；真实 OBS 由 GPU 合成通常更快。运行时的 watchdog 会在 rAF 被挂起时兜底刷新进度。

---

## 5. DOM 绑定：`data-lyric`

运行时会扫描文档中所有 `[data-lyric]` 元素（并在之后通过 `MutationObserver` 绑定 `skin.js` 动态插入的新节点），按名称写入。**运行时只写 `textContent`（不使用 `innerHTML`）**；文本中的 HTML 不会被解析。

### 5.1 文本绑定

| `data-lyric` | 写入内容 | 空值 / 说明 |
|---|---|---|
| `title` | 曲名：`track.title` → `lyrics.title` → `"未知曲目"`；无曲目时固定 `"LyricStage"` | 空时 `data-empty="true"`（无曲目不会空） |
| `artist` | 歌手：`track.artist` → `lyrics.artist` → `""`；无曲目时 `"等待音乐"` | 空时 `data-empty="true"` |
| `album` | 专辑：`track.album` → `lyrics.album` → `""`；无曲目时 `""` | 常为空；用 `[data-empty="true"]` 隐藏或 `:root[data-has-album="false"]` |
| `current` | 当前句 / 占位文案（见 §6） | 当前句文本为空（空行）时为空并 `data-empty="true"`；unsynced 时为全部行以 `\n` 连接，并带 `data-multiline="true"` |
| `translation` | 当前句翻译；unsynced 时用 ` · ` 连接所有翻译 | 无翻译时为空 + `data-empty="true"`；根 `data-has-translation="false"` |
| `romaji` | 当前句罗马音；unsynced 时用 ` · ` 连接 | 空时 `data-empty="true"` |
| `next` | 下一句文本；前奏（`activeIndex=-1`）时为**第一句** | 最后一句/占位/unsynced 时为空 + `data-empty="true"`；根 `data-has-next="false"` |
| `nextTranslation` | 下一句翻译（前奏为第一句翻译） | 空时 `data-empty="true"` |
| `prev` | 上一句文本 | 第一句/占位/unsynced 时为空 |
| `prevTranslation` | 上一句翻译 | 空时 `data-empty="true"` |
| `time` | 当前播放位置格式化文本 `m:ss`（≥1 小时 `h:mm:ss`） | 恒非空（最小 `0:00`） |
| `duration` | 总时长格式化文本；`durationMs=0` 时为 `0:00` | 恒非空 |
| `progressPercent` | 播放百分比整数，如 `"42%"`（`Math.round(progress*100)`，0%–100%） | 恒非空 |
| `sourceName` | 播放器/来源名：`track.appName` → `track.appId` → 模式中文名（`自动捕获` / `LyricStage 点歌台` / `外部推流`）；无曲目为空 | 空时 `data-empty="true"`；根 `data-has-source="false"` |
| `providerName` | 歌词提供方：`lyrics.providerName`；无/空为 `""` | 空时 `data-empty="true"`；根 `data-has-provider="false"` |

其他通用规则：

- 值为 `""` 时元素加 `data-empty="true"`，非空时移除该属性；**不要在绑定节点里手写占位文字**，运行时会覆盖。
- 任意文本绑定若包含换行 `\n`，会加 `data-multiline="true"`；换行不会自动变 `<br>`，需要 CSS：`[data-multiline="true"] { white-space: pre-line; }`（或 `pre-wrap`）。
- 同一字段可绑定到多个元素（都会同步更新）。
- 文本过长不会自动截断；请在皮肤 CSS 中做 `line-clamp` / `text-overflow` / 自动收字号（见 §12 与 §15）。
- 播放中运行时**只在值变化时**写 `textContent`：`time` 每秒一次、`progressPercent` 每次百分比变化、`current` 等只在切句/状态变化时；不会每帧重写文本。

> 补充：`next` / `prev` 是契约短名，`view` 中对应字段名是 `nextLine` / `prevLine`（`nextLineData` / `prevLineData` 为行对象）。`data-lyric="next"` 绑定 `view.nextLine`。

### 5.2 图片绑定 `albumArt`

```html
<img data-lyric="albumArt" alt="" draggable="false">
```

- 可以绑定**多个** `<img data-lyric="albumArt">`（例如清晰封面 + 模糊背景 + 小徽标），运行时会全部同步。
- 专辑封面来源：`track.albumArt` → `lyrics.albumArt` → `""`。
- 空封面：`removeAttribute('src')`、`data-empty="true"`、根 `data-has-art="false"`、`--ls-art-url: none`。
- 有封面：先 `data-has-art="true"` 并移除 `data-empty`；加载成功保持；**加载失败**（404/坏图）→ 该图 `removeAttribute('src')` + `data-empty="true"`、根 `data-has-art="false"`、`--ls-art-url: none`。切到下一个有效封面时自动恢复。
- 占位封面用 CSS 做，例如：

```html
<div class="cover">
  <img data-lyric="albumArt" alt="">
  <span class="cover__fallback" aria-hidden="true">♪</span>
</div>
```

```css
.cover img { width: 100%; height: 100%; object-fit: cover; transition: opacity .4s; }
.cover img[data-empty="true"] { opacity: 0; }
.cover__fallback { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; }
:root[data-has-art="true"] .cover__fallback { opacity: 0; }
```

- 也可以用根变量 `--ls-art-url` 把封面做成背景（已处理为绝对 URL + CSS 引号转义）：

```css
.cinema__halo { background-image: var(--ls-art-url, none); background-size: cover; filter: blur(40px); opacity: .4; }
```

### 5.3 行列表 `data-lyric="lines"`

见 §7。

---

## 6. 根状态属性、状态变量与占位规则

所有状态属性都挂在 `<html>`（`document.documentElement`）上；可用 `:root[data-xxx="..."]` 选择。布尔状态一律字符串 `"true"` / `"false"`。

### 6.1 根属性表

| 属性 | 取值 | 含义 |
|---|---|---|
| `data-skin-id` / `data-skin-name` | 字符串 | 当前激活皮肤 id / 显示名（来自 boot / bootstrap） |
| `data-status` | `playing` / `paused` / `stopped`（或服务端未知值） | `nowPlaying.status` |
| `data-playing` | `"true"` / `"false"` | `data-status === "playing"` |
| `data-live` / `data-connected` | `"true"` / `"false"` | **WS 链路在线**。boot 自带 state 时先乐观 `true`；WS 断开即 `false`，重连/收到消息恢复 `true`；独立加载且仅 HTTP 兜底时保持 `false`（数据仍会显示） |
| `data-has-track` | `"true"` / `"false"` | 是否有曲目（`nowPlaying.track` 对象） |
| `data-lyrics-status` | `idle` / `loading` / `ready` / `missing` / `error` | `lyrics.status`（缺省 `idle`） |
| `data-has-lyrics` | `"true"` / `"false"` | `lyrics.status === "ready"` 且有歌词行且不是纯音乐 |
| `data-has-current` | `"true"` / `"false"` | `current !== ""`（占位文案也算 true；空行/空文本时为 false） |
| `data-has-translation` | `"true"` / `"false"` | 当前 `translation` 非空 |
| `data-has-next` | `"true"` / `"false"` | 当前 `next`（下一句）非空；前奏为 true |
| `data-has-prev` | `"true"` / `"false"` | 当前 `prev` 非空（第一句/前奏为 false） |
| `data-synced` | `"true"` / `"false"` | 仅当 `status=ready`、`lyrics.synced===true` 且有行时为 true（前奏/正式句为 true；unsynced 与占位为 false） |
| `data-instrumental` | `"true"` / `"false"` | `Boolean(lyrics.instrumental)` |
| `data-source-mode` | `auto` / `stage` / `external`（或空） | `state.sourceMode` |
| `data-has-art` | `"true"` / `"false"` | 封面正在加载/已加载成功为 true；无封面或加载失败为 false |
| `data-has-source` | `"true"` / `"false"` | `sourceName` 非空 |
| `data-has-provider` | `"true"` / `"false"` | `providerName` 非空 |
| `data-has-artist` | `"true"` / `"false"` | `artist` 非空 |
| `data-has-album` | `"true"` / `"false"` | `album` 非空 |
| `data-placeholder` | `""`（正常句）/ `no-track` / `loading` / `missing` / `error` / `instrumental` / `unsynced` / `prelude` / `idle` | 占位/模式标记，见 §6.2 |
| `data-line-key` | 不透明字符串 | 当前句/占位内容标识；内容或当前句变化时改变（见 §8） |

> 扩展属性（本运行时提供，非 CONTRACT 最低要求，但写皮肤时很有用）：`data-has-prev`、`data-has-source`、`data-has-provider`、`data-has-artist`、`data-has-album`、`data-placeholder`、`data-connected`、`data-line-key`、`data-skin-id`、`data-skin-name`。`data-param-*` 是参数映射，见 §3.2。

### 6.2 CSS 状态变量（根，继承到全部后代）

| 变量 | 值 | 说明 |
|---|---|---|
| `--ls-progress` | `0`–`1` 的小数（4 位） | `positionMs / durationMs`；无时长时为 `0` |
| `--ls-line-progress` | `0`–`1` 的小数（4 位） | 当前句内进度（见下） |
| `--ls-position-ms` | 整数毫秒 | 外推并 clamp 后的播放位置 |
| `--ls-duration-ms` | 整数毫秒 | 总时长（无则 `0`） |
| `--ls-art-url` | `url("绝对URL")` 或 `none` | 可直接用于 `background-image`；空/失败时为 `none` |
| `--ls-art` | 绝对 URL 字符串或空 | 原始封面地址 |
| `--ls-stage-scale` | 数字字符串 | 当前舞台缩放（也写在 `#ls-stage` 的行内样式上） |
| `--<参数 key>` | 见 §3.2 | 每个可调参数 |

```css
.bar__fill, .line-meter__fill { display: block; height: 100%; transform-origin: left center; transform: scaleX(var(--ls-progress, 0)); }
.line-meter__fill { background: var(--accent, #7fe6d2); transform: scaleX(var(--ls-line-progress, 0)); }
```

### 6.3 优先级与占位/空值规则

运行时按以下**固定优先级**决定 `placeholder`、`current`、`next`、`prev`、`translation`、`romaji`、`activeIndex`（`hasTrack`、`lyrics.status` 等来自 `nowPlaying` / `lyrics`）：

| 顺序 | 条件 | `data-placeholder` | `current` | 其他绑定 | `activeIndex` | `lineProgress` |
|---|---|---|---|---|---|---|
| 1 | 无曲目（`nowPlaying.track` 为空/缺失） | `no-track` | `等待音乐` | `title="LyricStage"`、`artist="等待音乐"`、`album=""`；`translation/romaji/next/prev=""`；`sourceName=""` | `-1` | `progress`（通常 0） |
| 2 | 有曲目且 `lyrics.status="loading"` | `loading` | `正在寻找歌词…` | `next/prev/translation/romaji=""`；标题/歌手来自曲目 | `-1` | `progress` |
| 3 | 有曲目且 `lyrics.status` 为 `missing` 或 `error` | 同状态名 | `暂未找到歌词` | 同上；`view.error` 暴露错误文本 | `-1` | `progress` |
| 4 | `lyrics.instrumental` 为真（且非 1–3） | `instrumental` | `纯音乐 · 请欣赏` | 同上 | `-1` | `progress` |
| 5 | `status=ready`、`lyrics.synced !== true` 且有行 | `unsynced` | 所有行 `text` 以 `\n` 连接 | `translation`/`romaji` 用 ` · ` 连接；`next/prev=""`；`data-synced="false"`；`current` 带 `data-multiline="true"` | `-1` | `progress` |
| 6 | `status=ready`、`lyrics.synced===true` 且有行：`effective < 第一行 timeMs` | `prelude` | `♪` | `next=第一行 text`、`nextTranslation=第一行 translation`、`prev=""`、`translation/romaji=""`；`data-has-translation="false"` | `-1` | 向第一句推进：`firstAt>0 ? clamp(effective/firstAt,0,1) : 0` |
| 7 | 同上：`activeIndex >= 0`（正常句） | `""` | 当前行 `text`（可能为空串） | `translation/romaji` 取当前行；`next/nextTranslation` 取下一行（最后一句为空）；`prev/prevTranslation` 取上一行（第一句为空） | 当前行下标 | 句内进度（见下） |
| 8 | `status=ready` 但没有可显示的行（且非 instrumental） | `prelude` | `♪` | `next/prev/translation/romaji=""` | `-1` | `progress` |
| 9 | 其他（`idle` 或未知状态） | `idle` | `♪` | `next/prev/translation/romaji=""` | `-1` | `progress` |

补充：

- **`activeIndex`**：在所有行中找「最后一个 `timeMs <= effective`」的行下标（行需按 `timeMs` 升序；歌词引擎已排序）。开头（`effective` 小于第一行时间）为 `-1`；相同时间戳取最后一个。`unsynced` 与所有占位态固定为 `-1`。
- **`lineProgress`**：
  - 正常句：`start = 当前行.timeMs`；`end = 下一行.timeMs`，没有下一行时 `end = (duration > start ? duration : start + 8000)`；`clamp((effective - start) / (end - start), 0, 1)`。
  - 前奏：见上表第 6 行。
  - 无当前行（占位/unsynced/idle 等）：`= progress`。
- **`progress`**：`duration > 0 ? clamp(position / duration, 0, 1) : 0`。
- **`synced`（运行/data-synced）**：只有 `status=ready && lyrics.synced===true && lines.length>0` 才为 `true`（前奏也算）；`unsynced`、占位、纯音乐均为 `false`。
- **`hasLyrics`（data-has-lyrics）**：`status=ready && lines.length>0 && !instrumental`。所以纯音乐、loading、missing、error、no-track 时都是 `false`；unsynced/prelude/正常句为 `true`。
- **当前句文本为空**（歌词中的空行）：`current=""`、`data-has-current="false"`；`activeIndex` 仍指向该行，`next/prev` 仍按行计算。
- **纯音乐判断**优先于 `ready` 分支：只要 `lyrics.instrumental` 为真且前面条件未命中，就显示「纯音乐 · 请欣赏」，即使 `lines` 非空也不显示（`data-synced="false"`、`data-has-lyrics="false"`）。
- **无曲目时的源信息**：`sourceName=""`、`data-has-source="false"`；`providerName` 仍取 `lyrics.providerName`（通常为空）。`albumArt` 仍按 `track.albumArt || lyrics.albumArt` 取（无曲目但有歌词封面时会显示）。
- **`lineProgress`/`progress` 在占位时**：`no-track/loading/missing/error` 时通常 `progress=0`；`instrumental` 等若有时长会随播放前进；进度条可以照常显示。

### 6.4 时间与时长公式（运行时内部时钟）

每次收到 `hello` / `state` / `skin` 消息（或使用 boot 的 `serverTime`）时：

```
clockOffset = message.serverTime - Date.now()@收到消息时
serverNow   = Date.now() + clockOffset

positionMs =
  status === "playing"
    ? nowPlaying.positionMs + max(0, serverNow - nowPlaying.updatedAt)
    : nowPlaying.positionMs                     // paused / stopped 不前进
positionMs = clamp(positionMs, 0, durationMs)   // durationMs > 0 时；负数归 0
effectiveMs = positionMs - (lyrics.offsetMs || 0)
```

- `nowPlaying.updatedAt` 缺失或为 0 时不做外推（只显示 `positionMs`）。
- `durationMs` 取值顺序：`nowPlaying.durationMs` → `track.durationMs` → `lyrics.durationMs` → `0`。
- 断线期间仍按最后的 `clockOffset` 外推（画面继续走），重连后以新 `state` 校准；`data-live="false"` 可用来做离线提示。
- `lyrics.offsetMs` 正值让歌词延后出现（`effective` 变小），与 `CONTRACT.md` 一致；可为负。
- `time` / `duration`：`Math.floor(ms/1000)` 后格式化为 `m:ss`（≥1h 为 `h:mm:ss`，分钟不补零、秒补零）；时长 ≤0 显示 `0:00`。
- `progressPercent`：`Math.round(progress * 100) + "%"`，范围 `0%`–`100%`。

---

## 7. 行列表 `data-lyric="lines"` 与 `data-follow`

```html
<div class="lyrics-list" data-lyric="lines" data-follow></div>
```

```css
.lyrics-list { position: relative; height: 360px; overflow-y: auto; overflow-anchor: none; }
.lyrics-list .ls-line { padding: 14px 0; opacity: .35; transition: opacity .35s; }
.lyrics-list .ls-line[data-state="active"] { opacity: 1; }
.lyrics-list .ls-line__translation { font-size: .72em; color: var(--mutedColor, #a7b1bf); }
.lyrics-list .ls-line__romaji { font-size: .74em; opacity: .7; }
.lyrics-list .ls-line [data-empty="true"] { display: none; }
```

### 7.1 生成结构

运行时在每次歌词内容/模式变化时重建容器内容（占位态会清空）：

```html
<div class="ls-line" data-index="4" data-state="active">
  <div class="ls-line__text">当前句文本</div>
  <div class="ls-line__translation">翻译（空则 data-empty="true"）</div>
  <div class="ls-line__romaji">罗马音（空则 data-empty="true"）</div>
</div>
```

- `.ls-line` 始终包含三个子元素：`.ls-line__text`、`.ls-line__translation`、`.ls-line__romaji`（空内容子元素带 `data-empty="true"`；文本为空时 `.ls-line__text` 同样带 `data-empty="true"`）。
- `data-index` = 行下标（从 0 开始）。
- `data-state` 仅三种取值：
  - `past`：早于当前句；
  - `active`：当前句；
  - `future`：晚于当前句（含前奏）。
- 各模式：
  - 正常句/前奏（timed）：`activeIndex` 指向的行 `active`，之前 `past`，之后 `future`；**前奏 `activeIndex=-1` 时全部 `future`**；最后一句之后无 `future`。
  - 占位态（no-track / loading / missing / error / instrumental / idle / 无行）：容器**清空**（无 `.ls-line`）。
  - `unsynced` 纯文本：所有行 `data-state="active"`（整篇即当前文本），不会跟随滚动（停在顶部）。
- 歌词行来自 `view.lyrics.lines`（运行时规范化为 `{timeMs,text,translation,romaji}`）；`view.lines` 是"当前展示用"的规范化数组（占位态为 `[]`）。

### 7.2 `data-follow`（自动居中滚动）

在 `lines` 容器上写 `data-follow`（空值或 `"center"`）即可启用；不写、或值为 `"false"` / `"off"` 时运行时不接管滚动。支持中心对齐（`center`；其他值按 center 处理）。

- 容器必须是真正的滚动容器：有固定高度（或 `max-height`）且 `overflow-y: auto/scroll`；内部高度大于容器时才会滚动。
- 运行时行为：
  - 首次构建 / 歌词重建：**立即**把当前 `active` 行滚到容器垂直中央（不做动画）；前奏/unsynced/占位无 active 时滚回顶部 `0`。
  - 切到新的 active 行：**平滑**滚到新 active 行中央（`scrollTo({behavior:"smooth"})`；浏览器不支持时退回直接设 `scrollTop`）。
  - **内容不溢出时绝不强制滚动**：`scrollHeight <= clientHeight` 时 `scrollTop` 保持/归 0，不添加 padding 或撑高。
  - 只滚动自己的 `scrollTop`（垂直方向），不修改容器高度/overflow/布局；不会横向滚动。
  - 窗口 resize、容器尺寸变化（`ResizeObserver`）与字体加载完成后会重新对齐（立即定位）。
  - 滚动条由运行时全局隐藏；容器保持可滚动即可。
- 参数变化（如字号、间距、显隐）导致布局改变时，可用 `MutationObserver`/`lyricstage:skin` 后调用 `api.refresh()` 或等待下一次切句；`ResizeObserver` 会处理容器自身尺寸变化。若需要主动重新对齐，最稳妥的是下一次切句/重建，或调整容器尺寸触发观察。
- 最小支持说明：`data-follow` 只做「垂直居中当前 active 行」；不处理横向滚动、分段/多列、非当前行跟随；`data-follow` 动态增删不会立即生效（需等到下一次重建/切句/resize，或调用 `api.refresh()` 并触发一次切句）。需要更复杂滚动时请自行在 `skin.js` 里监听 `onState` / `lyricstage:line` 操作 DOM（此时不要加 `data-follow`）。

---

## 8. 切换动画 `.ls-enter`、`data-line-key` 与动态节点

### 8.1 `.ls-enter`

每当"当前展示内容"变化（`lineKey` 改变：切句、占位切换、曲目/歌词内容变化、前奏→第一句等）时，运行时会对以下文本绑定元素自动加 `.ls-enter` 类：

`current`、`translation`、`romaji`、`next`、`nextTranslation`、`prev`、`prevTranslation`

实现方式：先移除所有相关元素的 `.ls-enter` → 强制一次 reflow → 再加入。**首次渲染也会触发一次**。运行时不会自动移除该类；下次切换时再重放。

```css
@keyframes lineIn {
  from { opacity: 0; transform: translateY(16px); }
  to   { opacity: 1; transform: none; }
}
.cinema [data-lyric="current"].ls-enter { animation: lineIn .8s cubic-bezier(.2,.72,.22,1) both; }
.cinema [data-lyric="translation"].ls-enter { animation: lineIn .8s .1s cubic-bezier(.2,.72,.22,1) both; }
```

- 不定义 `.ls-enter` 动画也完全可以，类名存在不影响布局。
- 若元素同时被 `data-empty="true"` 隐藏，类仍会添加；下次变为非空时（通常同时切句）会重新触发。
- 想在 `motion=off` 时关闭动画，请在自己的 CSS 中用 `:root[data-param-motion="off"] ... { animation: none !important; }` 处理（运行时不会因参数自动禁用 `.ls-enter`）。
- 同一句内进度更新不会重加 `.ls-enter`，不会重复播放动画。

### 8.2 `data-line-key`

根属性，不透明字符串，用于调试、CSS 钩子或 `skin.js` 用 `MutationObserver` 监听切句。格式大致为：

```
正常句:  ln|<trackKey>|<lyricsHash>|<activeIndex>
纯文本:  ph:unsynced|<trackKey>|<lyricsHash>
占位:    ph:<placeholder>|<trackKey>|<lyricsHash>
```

- 当前句/占位/曲目/歌词行内容变化时改变；同曲目内切句、前奏↔第一句、loading→ready 都会变。
- 仅调参（尺寸、颜色、显隐）不会改变 `data-line-key`，也不会重放 `.ls-enter`。
- `ph:` 前缀只表示当前处于某种占位/模式（`unsynced`、`prelude`、`loading` 等）；具体模式看 `data-placeholder`。
- 同一时间戳下 `activeIndex` 变化才会变；`offsetMs` 改变导致当前句变化时也会变。

### 8.3 动态绑定节点

- 运行时用 `MutationObserver` 监听 `body` 下新增/移除的 `[data-lyric]` 节点并自动绑定；`skin.js` 后置插入的绑定元素、复制出的模板节点、第二张 `albumArt` 等都可以工作（通常在下一轮微任务/`setTimeout 0` 后生效）。
- 新绑定元素会立即补写当前值（不重放 `.ls-enter`、不触发 `lyricstage:line`）。
- 已绑定元素若被移除，会在扫描时清理引用；修改既有元素的 `data-lyric` 属性也会触发重新绑定。
- 运行时不会把动态节点加回 `stage.html`；如果你用 JS 大量重建节点，请注意性能并避免与 `data-follow` 容器冲突。

---

## 9. JS API：`window.LyricStage` 与自定义事件

`skin.js` 在 `overlay-runtime.js` 之后加载（`/overlay` 的固定顺序）；此时 `window.LyricStage` 已同步存在。**请始终通过 `await window.LyricStage.ready`（或 `.then`）后再进行依赖参数/首屏状态的初始化**。

### 9.1 API 一览

```js
const api = window.LyricStage;

await api.ready;                       // Promise，resolve 为 api 本身
api.version;                           // "1.0.0"

api.getView();                         // 当前实时 view（复用对象，见 9.2）
api.getState();                        // 最近一次原始 state（可能为 null）
api.getParams();                       // 当前完整参数（实时对象，建议只读/浅拷贝）
api.refresh();                         // 立即按当前 state/时钟重算并渲染一次（不派发 update）

const offState = api.onState((view, state) => {});  // 注册时立即回调一次；返回取消函数
const offFrame = api.onFrame((view, state) => {});  // 每个 rAF tick 调用；返回取消函数
const offLine  = api.on('line', (view, state) => {}); // 事件总线；返回取消函数
api.off('line', fn);                                // 移除 on() 注册的回调
```

- **`ready`**：boot 带 `paramsSchema` 时在下一宏任务 resolve；否则会短暂等待 `GET /api/bootstrap` 补 schema / 参数 / 状态（boot 缺失时还回退 `GET /api/state`）。带 boot 时最多等约 1.6s，无 boot 时约 2.6s；**不等待 WebSocket**。即使接口全部失败，`ready` 也会 resolve，页面保持占位且 API 可用。
- **`onState(fn)`**：注册时**立即**用当前 `(view, state)` 调一次；之后在以下时机回调：收到 `state` 消息、收到 `skin` 消息（同 id 调参）/bootstrap 更新参数、连接状态变化（connect/disconnect）、封面加载成功/失败、`state` 消息引发切句等。不会每帧回调。`state` 是最近一次原始 state（无 state 时为 `null`）。**异常被隔离**（捕获并限次 `console.warn`），不会中断其他回调或运行时。
- **`onFrame(fn)`**：每个动画帧调用一次 `(view, state)`（暂停/停止时也照常调用，方便做持续动画/可视化；rAF 被隐藏挂起时由 350ms watchdog 降级调用）。同样异常隔离。
- **`on(event, fn)`**：事件总线。支持 `state`、`skin`、`line`、`connect`、`disconnect`、`ready`、`frame`（`frame` 等价于 `onFrame`）；回调参数统一为 `(view, state)`。未知事件名会被创建为空数组并接受订阅，但不会触发；`off(event, fn)` 取消。`on` / `onState` / `onFrame` 均返回取消函数。
- **`getParams()`**：返回运行时当前参数对象（引用）；如要修改请拷贝。`getState()` 返回最近原始 state 引用。
- 皮肤在运行时完全缺失时（例如单独打开 `stage.html` 预览）应先判断 `if (!window.LyricStage) return;`，自行兜底。

### 9.2 `view` 字段

`getView()` / 回调中的 `view` 是**复用的实时对象**：每次 state/帧更新会原地改写字段。不要长期保存引用做快照；需要留存请 `{ ...view }` 或只取需要的原始值。

| 字段 | 类型 | 说明 |
|---|---|---|
| `connected` | boolean | 同 `data-live`（WS 在线；boot 有 state 时先乐观 true） |
| `skinId` / `skinName` | string | 当前皮肤 |
| `status` | `playing` / `paused` / `stopped` | 播放状态 |
| `playing` | boolean | `status === "playing"` |
| `sourceMode` | string | `auto` / `stage` / `external` |
| `placeholder` | string | `""` 或 `no-track`/`loading`/`missing`/`error`/`instrumental`/`unsynced`/`prelude`/`idle` |
| `lyricsStatus` | string | `idle`/`loading`/`ready`/`missing`/`error` |
| `synced` | boolean | 是否有可用的同步歌词行（见 §6.3） |
| `instrumental` | boolean | 纯音乐标记 |
| `hasTrack` / `hasArt` | boolean | 是否有曲目 / 封面是否可用（加载中或成功） |
| `nowPlaying` | object | 原始 `state.nowPlaying`（无 state 时为内置空对象） |
| `lyrics` | object | 原始 `state.lyrics`（无 state 时为内置空对象） |
| `positionMs` | number | 外推并 clamp 后的播放位置（毫秒，可为小数） |
| `durationMs` | number | 总时长（毫秒；未知为 0） |
| `progress` | number | 0–1 |
| `effectiveMs` | number | `positionMs - offsetMs`（可为负） |
| `activeIndex` | number | 当前行下标；`-1` 表示无当前行（前奏/unsynced/占位） |
| `lineProgress` | number | 当前句内进度 0–1（定义见 §6.3） |
| `current` | string | 大标题当前文本（含占位/unsynced 全文） |
| `translation` / `romaji` | string | 当前翻译 / 罗马音 |
| `nextLine` / `nextTranslation` | string | 下一句文本 / 翻译（前奏为第一句；无则空） |
| `prevLine` / `prevTranslation` | string | 上一句文本 / 翻译（无则空） |
| `currentLine` | object \| null | 当前行 `{timeMs,text,translation,romaji}`（前奏/占位为 null） |
| `nextLineData` / `prevLineData` | object \| null | 下一句 / 上一句行对象；前奏 `nextLineData` 为第一行 |
| `title` / `artist` / `album` | string | 按 §5.1 兜底后的曲目信息（无曲目时 `LyricStage` / `等待音乐` / `""`） |
| `albumArt` | string | 封面 URL（可能为 `""`） |
| `time` / `duration` | string | 格式化后的时间文本（同绑定） |
| `progressPercent` | string | 如 `"42%"` |
| `sourceName` / `providerName` | string | 来源 / 歌词提供方 |
| `lines` | array | 展示用规范化歌词行（占位态为 `[]`；每项 `{timeMs,text,translation,romaji}`） |
| `lineKey` / `trackKey` / `lyricsHash` | string | 当前展示标识 / 曲目标识 / 歌词内容哈希（不透明） |
| `error` | string \| null | `lyrics.error` |
| `hasCurrent` / `hasTranslation` / `hasNext` / `hasPrev` / `hasLyrics` / `hasSource` / `hasProvider` | boolean | 与根 `data-has-*` 对应 |

### 9.3 自定义事件（`window`）

| 事件 | `detail` | 触发时机 |
|---|---|---|
| `lyricstage:update` | `{ view, state, reason }` | `reason`：`init`（首次渲染）、`state`（state 消息）、`skin`（同 id 调参 / bootstrap 参数）、`line`（**自然播放跨句**时由帧循环触发）、`frame`（播放中约每 250ms 节流）、`connect` / `disconnect`、`art`（封面加载成功/失败） |
| `lyricstage:line` | `{ lineKey, activeIndex, trackKey, placeholder }` | `lineKey` 变化时（切句、占位切换、歌词/曲目内容变化）。首次渲染发生在 `skin.js` 执行前，`skin.js` 通常收不到首帧的该事件；请用 `ready` / `onState` 初始化，用 `lyricstage:line` 处理后续切句 |
| `lyricstage:skin` | `{ skinId, params, customCss }` | 同 id 的 `skin` 消息 / bootstrap 参数到达时 |
| `lyricstage:ready` | `{ view, state }` | `ready` resolve 时（同样可能早于 `skin.js` 执行；用 `api.ready` 更可靠） |

> `detail.view` / `detail.state` 与 API 中的实时对象同引用；`state` 可能为 `null`。切皮肤（不同 `skinId`）时页面会 reload，原页面的事件监听不会保留。

### 9.4 10 行示例：canvas 音频可视化占位（伪随机）

```js
const api = window.LyricStage;
api.ready.then(() => {
  const canvas = document.getElementById('viz');   // <canvas id="viz" width="1920" height="1080">
  const ctx = canvas.getContext('2d');
  api.onFrame((view) => {                           // 每帧回调；暂停时也调用
    const t = performance.now() / 1000, amp = view.playing ? 1 : 0.22;
    ctx.clearRect(0, 0, 1920, 1080);
    for (let i = 0; i < 48; i++) {
      const h = (0.16 + 0.34 * Math.abs(Math.sin(t * 2.6 + i * 0.7))) * amp * 300; // 伪随机占位；非真实音频分析
      ctx.fillStyle = 'hsla(' + (165 + i * 2) + ', 72%, 72%, .72)';
      ctx.fillRect(120 + i * 36, 1000 - h, 16, h);
    }
  });
});
```

- 画布固定 1920×1080，由 `#ls-stage` 统一缩放；不要按 `window.innerWidth` 重设。
- 没有音频分析数据：可用 `view.playing` / `view.progress` / `view.lineProgress` 驱动"伪可视化"；不要声称是真实频谱。
- 若在 OBS 中需要低频 CPU 占用，可降采样（每 2–3 帧画一次）、限制粒子数，或只在 `view.playing` 时绘制。
- 动画关闭：可读取 `api.getParams()` 或 `:root[data-param-motion="off"]`，或监听 `lyricstage:skin` 更新参数。

### 9.5 官方 radio 的 `skin.js`

`examples/skins/radio/skin.js` 是完整示例，覆盖：

1. `api.getParams()` + `lyricstage:skin` 同步 `text` 参数（`stationName`）到台名节点；
2. `api.onState` 驱动播放/暂停标志；
3. `api.onFrame` 每帧生成电平条 `--vu`、秒数时钟（另有 500ms 定时器兜底），并随 `--ls-progress` 驱动调频指针；
4. `api.on('line')` 在切句时让指针"轻颤"；
5. 没有运行时（单独打开 `stage.html`）时的降级与 `prefers-reduced-motion` 处理。

详见 [SKIN_PACK_GUIDE.md §5](./SKIN_PACK_GUIDE.md#5-拆解深夜电台示例包用到了什么)。

---

## 10. 运行时行为：时钟、WS、降级与错误处理

- **WebSocket**：运行时按 boot 的 `wsPath`（默认 `/ws?role=overlay`）连接 `ws(s)://location.host + wsPath`（也支持 boot 给出绝对 `ws://`/`wss://` 地址）。`hello` / `state` / `skin` 消息均兼容；收到消息后以消息里的 `serverTime` 校准时钟。
- **断线重连**：`onclose` 后指数退避重连：约 `400ms × 1.7^(n-1)`，封顶 8s，加 0–300ms 抖动；`online` 或页面重新可见时立即重试。重连成功后服务端会立即下发 `state`，运行时自动恢复显示。离线期间保留最后 state 并继续按时钟外推，同时 `data-live` / `view.connected` 变 `false`；重连后恢复 `true`。
- **连接超时兜底**：WS 打开后 2.5s 内没收到 `state` 时，会尝试 `GET /api/state` 一次（只读兜底；不替代 WS）。
- **boot 缺失**：若运行时被单独加载/没有 `window.__LYRICSTAGE_BOOT__`，会尝试 `GET /api/bootstrap`（用于皮肤参数/自定义 CSS/状态），失败再尝试 `GET /api/state`；仍失败则保持「无曲目」占位（`title="LyricStage"`、`current="等待音乐"`、`data-live="false"`），不抛错。`ready` 仍会 resolve。
- **接口 404 / 网络失败**：所有 `fetch` 失败都被静默捕获（不产生未处理 Promise 拒绝）；WS 连接失败只触发退避重连，不影响已有状态渲染。
- **资源 404**：封面加载失败按 §5.2 标空并显示占位；字体/图片缺失不阻断运行时。
- **回调异常隔离**：`onState` / `onFrame` / `on()` 回调抛错只 `console.warn`（最多 6 条），不影响其他回调；内部帧更新异常也被捕获，避免整页崩溃。
- **rAF 休眠兜底**：页面隐藏或 rAF 被挂起时，350ms 间隔的 `setInterval` watchdog 会补跑帧更新（位置、进度、`onFrame` 回调），恢复可见后 rAF 自动继续。rAF 正常时不重复执行。
- **不滚动/不显示滚动条**：`html/body` 100% 高、`overflow: hidden`；全局滚动条隐藏；`#ls-stage` `overflow: hidden`。
- **不每帧写文本**：文本绑定按值变化写入；`time` 每秒、`progressPercent` 按整数百分比；帧循环只更新根 CSS 变量与进度/动画。
- **同 id 调参**：不会 reload，只更新 `--<key>` / `data-param-*` / `customCss`；不重放 `.ls-enter`。
- **不同 id**：`location.reload()`，页面重新组装 boot 与新皮肤资源。
- **参数清理**：某个参数 key 从 `params` 中移除时，运行时移除对应 CSS 变量与 `data-param-*`（服务端正常不会移除；防御性）。
- **自定义 CSS**：`<style id="ls-custom-css">` 的 `textContent` 会在每次 `skin` 消息时与 `customCss` 对齐；若节点被外部移除会重新创建。

---

## 11. 完整最小示例（可直接复制）

下面是一个 5 参数、无 JS 的最小可用皮肤「迷你电台」。把 4 个文件放进 `data/skins/mini-radio/`（或打包成 `.lskin` 导入），重启/刷新服务后即可在控制台选用。

> 同一份文件也保留在 `test/fixtures/mini-radio/` 作为文档回归样本（已用运行时实际渲染验证：4 个绑定/封面/进度/参数均生效，见 `screenshots/mini-radio-docs-example.png`）。

### `skin.json`

```json
{
  "format": "lyricstage-skin",
  "formatVersion": 1,
  "id": "mini-radio",
  "name": "迷你电台",
  "subtitle": "Mini Radio · 最小示例",
  "version": "1.0.0",
  "author": "LyricStage Docs",
  "description": "底部一条极简电台条：封面、单行大歌词、翻译、进度条。用于演示最小皮肤所需的全部文件与绑定。",
  "stage": "stage.html",
  "styles": ["style.css"],
  "preview": "preview.png",
  "capabilities": ["synced-lyrics", "translation", "album-art", "progress", "placeholders"],
  "params": [
    { "key": "accent", "label": "电台主色", "group": "色彩", "type": "color", "default": "#f0b45f" },
    { "key": "lyricSize", "label": "歌词字号", "group": "排版", "type": "range", "min": 28, "max": 64, "step": 1, "default": 42, "unit": "px", "cssUnit": "px" },
    { "key": "bottomGap", "label": "距舞台底部", "group": "布局", "type": "range", "min": 20, "max": 160, "step": 2, "default": 48, "unit": "px", "cssUnit": "px" },
    { "key": "showTranslation", "label": "显示翻译", "group": "内容", "type": "toggle", "default": true },
    { "key": "motion", "label": "动效", "group": "动效", "type": "select", "default": "full", "options": [ { "label": "开启", "value": "full" }, { "label": "关闭", "value": "off" } ] }
  ]
}
```

（`preview` 可先删掉；要显示预览图就放一张 16:9 的 `preview.png`。清单里的 12 个官方 radio 参数示例见 §12。）

### `stage.html`

```html
<div class="mini">
  <section class="mini__card">
    <div class="mini__cover">
      <img data-lyric="albumArt" alt="" draggable="false">
      <span class="mini__note" aria-hidden="true">♪</span>
    </div>
    <div class="mini__content">
      <div class="mini__meta">
        <span data-lyric="title"></span>
        <i class="mini__dot" aria-hidden="true">·</i>
        <span data-lyric="artist"></span>
      </div>
      <div class="mini__current" data-lyric="current"></div>
      <div class="mini__translation" data-lyric="translation"></div>
      <div class="mini__progress">
        <span data-lyric="time"></span>
        <div class="mini__track" aria-hidden="true"><i></i></div>
        <span data-lyric="duration"></span>
      </div>
    </div>
  </section>
</div>
```

### `style.css`

```css
/* 设计基准 1920×1080；#ls-stage 已铺满并统一缩放 */
.mini { position: absolute; inset: 0; color: #f6eddc; font-family: "LyricStage Sans", "Noto Sans SC", sans-serif; }
.mini *, .mini *::before, .mini *::after { box-sizing: border-box; }

.mini__card {
  position: absolute; left: 120px; right: 120px; bottom: var(--bottomGap, 48px);
  display: flex; align-items: center; gap: 36px;
  padding: 28px 40px; border-radius: 26px;
  background: linear-gradient(160deg, rgba(18, 32, 44, .94), rgba(8, 14, 20, .94));
  border: 1px solid rgba(255, 255, 255, .12);
  box-shadow: 0 24px 70px rgba(0, 0, 0, .5);
  backdrop-filter: none; /* OBS 透明画布下无意义；本示例用不透明渐变模拟机壳 */
}

.mini__cover {
  position: relative; flex: none; width: 132px; height: 132px; overflow: hidden;
  border-radius: 18px; background: linear-gradient(150deg, #173042, #0c1620);
  box-shadow: 0 0 0 1px rgba(255, 255, 255, .14), 0 10px 26px rgba(0, 0, 0, .45);
}
.mini__cover img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.mini__cover img[data-empty="true"] { opacity: 0; }
.mini__note { position: absolute; inset: 0; display: grid; place-items: center; font-size: 56px; color: var(--accent, #f0b45f); transition: opacity .35s; }
:root[data-has-art="true"] .mini__note { opacity: 0; }

.mini__content { flex: 1; min-width: 0; }
.mini__meta {
  display: flex; align-items: center; gap: 10px; min-width: 0;
  font-size: 13px; letter-spacing: .16em; color: #a9b6c0;
  white-space: nowrap; overflow: hidden;
}
.mini__meta > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mini__meta [data-empty="true"] { display: none; }
.mini__dot { flex: none; font-style: normal; color: var(--accent, #f0b45f); }

.mini__current {
  margin-top: 10px;
  font-family: "LyricStage Serif", "Noto Serif SC", serif;
  font-size: var(--lyricSize, 42px); font-weight: 560; line-height: 1.32; letter-spacing: .02em;
  white-space: pre-wrap; overflow-wrap: anywhere;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden;
}
.mini__translation {
  margin-top: 8px; font-family: "LyricStage Serif", "Noto Serif SC", serif; font-style: italic;
  font-size: 20px; line-height: 1.5; color: #a9b6c0; overflow-wrap: anywhere;
}
:root[data-has-translation="false"] .mini__translation,
:root[data-param-showtranslation="0"] .mini__translation { display: none; }

.mini__progress {
  display: flex; align-items: center; gap: 14px; margin-top: 16px;
  font-size: 12px; letter-spacing: .14em; color: #a9b6c0; font-variant-numeric: tabular-nums;
}
.mini__progress > span { flex: none; min-width: 36px; }
.mini__progress > span:last-child { text-align: right; }
.mini__track { flex: 1; height: 2px; border-radius: 2px; overflow: hidden; background: rgba(255, 255, 255, .12); }
.mini__track > i {
  display: block; height: 100%; transform-origin: left center;
  transform: scaleX(var(--ls-progress, 0));
  background: linear-gradient(90deg, var(--accent, #f0b45f), #ffe2b0);
}

/* 占位 / 纯文本 / 前奏 */
:root[data-placeholder="no-track"] .mini__current,
:root[data-placeholder="prelude"] .mini__current { color: var(--accent, #f0b45f); }
:root[data-placeholder="loading"] .mini__current,
:root[data-placeholder="missing"] .mini__current,
:root[data-placeholder="error"] .mini__current,
:root[data-placeholder="instrumental"] .mini__current { color: #a9b6c0; font-size: calc(var(--lyricSize, 42px) * .82); font-weight: 450; }
:root[data-placeholder="unsynced"] .mini__current {
  font-size: calc(var(--lyricSize, 42px) * .72); white-space: pre-line;
  -webkit-line-clamp: 3;
}

/* 切句动画：运行时自动加 .ls-enter */
.mini__current.ls-enter, .mini__translation.ls-enter { animation: miniIn .55s cubic-bezier(.2, .7, .2, 1) both; }
@keyframes miniIn { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
:root[data-param-motion="off"] .mini * { animation: none !important; }
```

### `preset.json`（可选，导入时生效）

```json
{
  "params": { "accent": "#f0b45f", "lyricSize": 42, "bottomGap": 48, "showTranslation": true, "motion": "full" },
  "customCss": ""
}
```

> 最小示例没有 `skin.js`；`script` 字段可省略。`preview.png` 若未放，请同时删掉清单里的 `preview` 字段。完整示例 radio 额外演示了 `script`、`preset.json`、`preview.png` 与 JS API。

---

## 12. 官方示例 radio 的拆解

**「深夜电台 / Midnight Radio」** 位于 `examples/skins/radio/`，打包产物 `public/examples/lyricstage-radio.lskin`（可直接在控制台导入）。它是一台悬浮在舞台底部的调频收音机：小封面、88–108 MHz 调频刻度、单行歌词与译文、ON AIR 指示灯、时钟与电平表，自带 `skin.js` 与 12 个参数，`preset.json` 与默认外观一致。

```
examples/skins/radio/
├─ skin.json     12 个参数：accent / accent2 / chassis / textColor / lyricSize / stationName
│                / barWidth / bottomGap / offsetX / showDial / showMeter / showClock
├─ stage.html    机身 + 封面 + 调频刻度 + 单行歌词 + 翻译 + 台名/时钟/电平 + 进度线
├─ style.css     1920×1080 底部 1680×216 机身；纯 CSS 变量/属性驱动布局与显隐
├─ skin.js       getParams / onState / onFrame / on('line')；电平、时钟、指针轻颤与降级
├─ preset.json   { "params": { … }, "customCss": "" }
└─ preview.png   16:9 预览图
```

值得借鉴的做法：

- **纯 CSS 数据绑定**：歌词、翻译、标题、歌手、时间、封面全部走 `data-lyric`；`--ls-progress` 直接驱动调频指针与底部进度条；`[data-param-showdial="0"]`、`[data-param-showmeter="0"]`、`[data-param-showclock="0"]` 控制显隐。
- **`text` 参数（`stationName`）**：运行时只把裸字符串写入 `--stationName` / `data-param-stationname`，CSS `content: var(--stationName)` 不会得到带引号的字符串；radio 在 `skin.js` 里用 `api.getParams()` + `lyricstage:skin` 写 `textContent`，同时便于空值隐藏。
- **`onFrame` + `onState`**：电平条每帧用 `view.playing` 决定幅度；暂停时降为静态/低幅；时钟每秒更新（另有定时器兜底）。`prefers-reduced-motion` 下电平与指针不抖动。
- **`on('line')`**：切句时给机身加 `.is-tune` 类，让调频指针轻颤，与 `.ls-enter` 的文字入场互补。
- **无运行时降级**：单独打开 `stage.html` 时，`skin.js` 会退回读取 `<html data-playing>` 并启用自己的 rAF，不报错。
- **参数范围与占位**：`no-track / loading / missing / error / instrumental / unsynced / prelude` 都有对应视觉；长歌词单行省略并保留标题/时间。

完整制作流程、打包脚本（`scripts/make-example-skin.mjs`）、导入/导出自测与排错见 [SKIN_PACK_GUIDE.md](./SKIN_PACK_GUIDE.md)。

---

## 13. 打包、导入、导出与调试

### 13.1 打包

推荐：

```bash
node scripts/make-example-skin.mjs --src examples/skins/radio --out public/examples/lyricstage-radio.lskin
```

脚本会用与后端相同的 `normalizeManifest()` 校验清单、检查引用文件、排除可执行/隐藏文件，并把文件**放在 zip 根目录**（含 `preset.json` 时一并写入；`preview.png` 如存在也打包）。没有脚本时也可手工压缩：进入皮肤源目录，选中所有文件（不是选中文件夹）压缩为 zip，改后缀 `.lskin`。**确保 `skin.json` 在 zip 根目录**；打包后先解压/用 zip 工具检查一遍路径与文件。

> 当前打包脚本/示例包由 skin-variants 维护；`scripts/preview-skin-*.mjs` 是本仓库的预览/验证脚本（含我提供的 `preview-skin-aurora.mjs`、`preview-skin-cinema.mjs`、`preview-skin-runtime-check.mjs`、`preview-skin-realcheck.mjs`）。

### 13.2 导入 / 导出 / 切换

```http
POST /api/skins/import
{ "filename": "lyricstage-radio.lskin", "dataBase64": "<zip 文件 base64>" }
→ { ok: true, skin: {...}, activeSkin: "radio", replaced: false }
```

- 导入后自动应用包内 `preset.json` 并设为激活皮肤；同 id 用户皮肤覆盖；内置 id 冲突返回 409；格式/文件校验失败返回 400 与中文错误。
- 导出：`GET /api/skins/:id/export` → `.lskin`；包内 `preset.json` 是**当前设置**（参数 + customCss），不是源目录旧预设。
- 切换：`POST /api/skin { "id": "aurora" }` → 广播 `{type:'skin', ...}`；已打开的 overlay 会 reload。
- 删除用户皮肤：`DELETE /api/skins/:id`；内置不可删。
- 控制台「皮肤」页：导入包、导出、参数编辑、重置（`POST /api/skin/params/reset`）。

### 13.3 调参

```http
PATCH /api/skin/params
{ "id": "aurora", "params": { "accent": "#ffb37a", "showArt": false }, "customCss": ".aurora .track__title{color:#f90}" }
→ { ok: true, skinId: "aurora", settings: { params: {...完整合并...}, customCss: "..." } }
```

- 服务端对 `params` 做类型规范化/clamp，返回完整 `settings`；同时广播 WS `skin` 消息。
- 同 `skinId` 的 overlay 实时更新（不刷新）：CSS 变量、`data-param-*`、`customCss`。
- 重置：`POST /api/skin/params/reset { "id": "aurora" }`。

### 13.4 调试

1. `npm start`，打开 `http://127.0.0.1:4318/overlay`（OBS 源也用它）。
2. 控制 demo：`POST /api/stage/play {"demo":"starlight"}`、`POST /api/stage/toggle`、`POST /api/stage/seek {"positionMs":47000}`；或用控制台「舞台」「音源」。
3. DevTools 检查：
   - `<html data-placeholder data-synced data-has-* data-param-* style="--ls-progress: …; --accent: …">`；
   - `window.LyricStage.getView()` 与 `window.__LYRICSTAGE_BOOT__`；
   - `getComputedStyle(document.documentElement).getPropertyValue('--ls-progress')`；
   - Network 看 `/overlay`、`/ws`、`/api/bootstrap` 与字体/封面请求。
4. 快速切换状态：
   - 无曲目：把音源切到 `auto`（当前无 SMTC 会话）或使用测试 harness；
   - 外部推流：`POST /api/ingest` 可注入标题/进度/歌词，用于测试缺失/纯文本等状态（见 CONTRACT §6）。
5. 使用测试 harness（无需真实播放器）：
   - `test/fixtures/skin-harness.mjs` 按真实 `/overlay` 约定渲染皮肤，提供 `buildState('playing'|'paused'|'evening'|'no-track'|'loading'|'missing'|'error'|'instrumental'|'unsynced'|'prelude'|'long'|'romaji'|'art-error')`、模拟 WS 与 `/api/skin/params`；可 `node test/fixtures/skin-harness.mjs` 启动后手动访问 `/overlay`（默认 aurora；想预览别的皮肤可临时改 `harness.setSkin` 或用自己的脚本）。
   - 视觉回归：`node scripts/preview-skin-aurora.mjs --shots`、`node scripts/preview-skin-cinema.mjs --shots`（生成 `skins/<id>/preview.png` 与 `screenshots/aurora-*.png`、`cinema-*.png`）。
   - 运行时断言：`node scripts/preview-skin-runtime-check.mjs`（102 项：时钟/暂停/offset/占位/行列表/调参/API/WS 重连/reload/boot 缺失/404 容错/缩放/长歌词/不逐帧写文本）。
   - 真实服务回归：`node scripts/preview-skin-realcheck.mjs`（会短暂切换 activeSkin，结束时恢复原皮肤与原参数设置）。
6. 单独打开 `stage.html`：没有运行时，只会看到静态 HTML/CSS；`data-lyric` 清空、`data-*` 缺失。可把 `stage.html` 的最外层当作普通页面调试样式，但最终请以 `/overlay` 为准。

### 13.5 自测清单（提交皮肤前）

- [ ] 1920×1080 与 1280×720 视口、控制台 16:9 预览 iframe 下排版一致，无横向/纵向溢出；透明区域无满屏底色（除非参数主动压暗）。
- [ ] 演示曲目（`星河入梦`、`晚风来信`）播放：标题/歌手/专辑/封面/当前句/翻译/下一句/时间/进度正确；切句 `.ls-enter` 可见。
- [ ] 暂停/继续/停止/seek：位置、进度、动画状态正确；暂停后进度冻结。
- [ ] 长歌词（26+ 字）不溢出（`line-clamp` + 自动收字号/换行）；长标题/歌手/翻译/下一句被正确截断。
- [ ] 无翻译、无下一句、无上一句、无封面、加载失败（坏 URL）时不留空行/破图，`data-empty` / `data-has-*` 生效。
- [ ] 占位：`no-track`、`loading`、`missing`、`error`、`instrumental`、`prelude`、`unsynced` 都有可读视觉，不破版。
- [ ] 每个参数从最小到最大、每个 select 选项、每个 toggle 都试一遍；实时生效且不刷新；customCss 生效可清空。
- [ ] `lines` 容器（如使用）：结构、`data-state`、`data-follow` 居中、不溢出、不强制滚动；`prelude` 全部 future、`unsynced` 全部 active、占位清空。
- [ ] 断网/断 WS：offline 标记（`data-live="false"`）合理；恢复后 state 自动回来。
- [ ] OBS 浏览器源实测：透明、无滚动条、无鼠标交互、长时间 60fps；只用本地资源/字体。
- [ ] 控制台导入 `.lskin` → 自动激活 → 预设生效 → 导出 → 再导入；无 `preview.png` 时清单不写 `preview` 字段。

---

## 14. 安全边界（务必阅读）

**皮肤 = 本地受信代码。**

- 皮肤可以包含任意 HTML 片段、CSS 与 **JavaScript（`skin.js` / 内联脚本）**。这些脚本与 `/overlay` 同源运行，拥有与页面相同的权限：可以读取 DOM 与 `window.LyricStage` 暴露的歌曲/歌词/封面信息、发起同源请求（包括 `PATCH /api/skin/params`、`POST /api/skin` 等管理接口）、访问 `localStorage`、加载站内/外部资源等。
- 服务端对导入包只做**格式与文件层面的校验**（`skin.json` 字段、路径安全、文件大小/数量、可执行扩展名拦截等），**不是沙箱**，也不会审查 JS/CSS 的意图，更不会在运行时隔离皮肤脚本。
- **不要导入来源不明的 `.lskin` / 皮肤目录**；只使用你自己编写或信任的作者提供的皮肤。导入前请审查包内 `skin.js`、`stage.html`、`style.css`、`skin.json`（尤其是 `script`、内联 `<script>`、`on*` 属性、外部 URL、`fetch`/`XMLHttpRequest`/`WebSocket`、`eval`/`Function` 等）。
- 同理，`customCss` 属于本地受信设置（可包含 `url()` 引发外部请求、覆盖页面样式等），不要粘贴来路不明的 CSS。
- 运行时对服务端文本一律使用 `textContent` 写入（不解析歌词/歌名中的 HTML），减少 XSS 面；但这不能防止恶意皮肤脚本本身。皮肤作者也应只把服务端文本当作文本处理，不要自己拼 `innerHTML`。
- 不要在皮肤中向外网发送歌词、封面 URL、曲目元数据或任何用户信息；不要引入外网字体/CDN/统计脚本（OBS 离线也应可用，且会暴露观看内容）。
- 管理接口无额外鉴权（面向本机 `127.0.0.1` 使用）；皮肤脚本能调用它们。若你把服务暴露到不可信网络，请自行加访问控制，并只加载可信皮肤。
- 服务端在 `/overlay` 不设 CSP（`src/server.js` 注释：皮肤允许内联脚本，本地受信）；这进一步说明皮肤代码的信任级别等同于应用本身。
- 导入包限制（40MB / 90MB / 500 文件 / 禁用可执行扩展名等）只能降低误操作与明显恶意包风险，**不是安全边界**。

> 一句话：**LyricStage 皮肤等价于你亲手运行在本机的网页代码；只装你信任的皮肤。**

---

## 15. 已知边界与稳定性约定

- **格式稳定性**：`formatVersion: 1` 的清单字段、参数类型、`data-lyric` 绑定名、根状态属性、`--ls-*` 变量与 `window.LyricStage` 现有字段保持向后兼容；后续只做**增量**（新增可选字段/事件/根属性），不破坏既有契约。未知清单字段会被忽略；新增的根属性/事件不影响旧皮肤。
- **`data-lyric` 名称**：`next` / `prev` 是绑定短名（`view` 中为 `nextLine` / `prevLine`），历史契约如此；不要自行改写成 `nextLine` 作为 `data-lyric` 名。
- **`text` 参数**：CSS 变量里是裸 token，不是带引号的字符串（见 §3.1）；需显示文字请用 JS 或 `data-param-*` 做枚举/样式。
- **`data-follow`**：只支持垂直居中的最小实现；不处理横向、多列或任意"nearest"模式；动态增删属性不会立刻生效（等下一次重建/切句/resize/refresh）；容器必须自己设置高度与 `overflow-y`。若容器内容在切句后异步变化（图片、字体），`ResizeObserver`/字体加载会重新对齐，但极端情况可等下一次切句。
- **unsynced 纯文本**：运行时把**所有行**放进 `current`（`\n` 连接）与 `lines` 容器（全部 active），但不负责截断；请在 CSS 中做 `line-clamp`/多行小字/滚动，否则长歌词会溢出。`translation` / `romaji` 用 ` · ` 连接，可能很长，请同样限制行数。
- **当前句超长**：运行时不做自动缩放或截断；由皮肤 CSS（`line-clamp`、`text-wrap: balance`、`overflow-wrap: anywhere`）或 `skin.js` 自动收字号处理。aurora / cinema 的 `skin.js` 仅在 `placeholder === ""` 时做两行自动收字号。
- **空当前行**：歌词中 `text=""` 的行会让 `current=""`、`data-has-current="false"`；皮肤应隐藏空标题或显示占位，而不是期待运行时跳过该行。
- **多 `albumArt`**：全部同步同一 URL；一张失败时整组标空（`data-has-art=false`），不做单图独立回退。
- **同名/重复 `data-lyric`**：全部同步；`data-lyric="lines"` 可放多个容器（都会生成），`data-follow` 各自运行。
- **`onFrame` 频率**：跟 rAF（约 60fps；高刷屏更高），暂停时仍会调用；重度绘制请自行节流/按 `view.playing` 降载。rAF 被挂起时降级为约 350ms 一次。
- **boot 缺失**：`GET /api/bootstrap` 是回退路径；若服务端不提供或 404，只能显示占位/等待 WS 状态；参数与 `customCss` 也无法从 bootstrap 补齐（依赖 boot.params）。
- **数据时效**：`getView()` / `getState()` 返回的是运行时最近一次收到的数据；WS 断线时不会主动轮询（除打开后 2.5s 的 `state` 兜底），重连后由服务端推送恢复。
- **`data-live` 语义**：= WS 在线（见 §6.1）；若仅通过 boot/HTTP 渲染而没有 WS，则保持 `false` 但歌词仍显示（不要用 `data-live` 隐藏全部内容，除非你确实要离线遮罩）。
- **首屏栅格预热**：无 GPU 的软件渲染下，复杂皮肤首屏 1–2 秒可能帧率偏低（headless 测试环境尤为明显）；运行时 watchdog 会保证进度/文字仍会更新，随后恢复流畅。OBS 真实环境走 GPU 通常更快。
- **自定义 CSS 与皮肤样式优先级**：`customCss` 注入在 `styles[]` 之后；皮肤内若用了 `!important`，用户覆盖可能需更高优先级（控制台会生成 `!important` 片段时请以实际为准）。
- **时区/时间**：`serverTime` 为 Unix 毫秒；`time` / `duration` 是播放时长格式化，不是本地时钟。需要本地时钟请像 radio 一样用 `skin.js` 自行实现。

---

## 16. 常见问题 FAQ

**Q：参数改了没反应 / CSS 变量取不到？**
A：确认 CSS 用的是 `var(--<key>, fallback)` 且 key 大小写与清单一致（或全小写别名）；检查 `<html>` 上 `data-param-*` 是否更新；不要自引用同名变量；`text` 参数不是带引号字符串（见 §3.1）。若 `param` 值在 `range` 中变成 `42px`，`calc()` 里可直接与长度/数字运算；无 `cssUnit` 时是纯数字，不能直接当 `px` 用（需 `calc(var(--x) * 1px)` 或设 `cssUnit`）。

**Q：toggle 参数在 CSS 里判断不生效？**
A：根属性是 `data-param-showart="0"`（全小写、无连字符；kebab 别名 `data-param-show-art` 也写了）；值是 `"0"`/`"1"`，不是 `"false"`/`"true"`。根状态属性（`data-playing` 等）才是 `"true"`/`"false"`。

**Q：`current` / 翻译等文字被清空 / 占位文字不见了？**
A：不要在带 `data-lyric` 的节点里写占位文案——运行时会写入 `textContent`；自定义占位请用 `:root[data-placeholder="…"]` 控制另一块静态元素，或用 `[data-empty="true"]` 隐藏。若你的 JS 覆盖了绑定节点内容，运行时会按值变化决定是否重写（同值不会重写），请勿与运行时抢写同一字段。

**Q：`data-lyric="next"` 没显示？**
A：它是短名绑定（`nextLine`）；若在 `prelude` 之后最后一句、占位态或 unsynced 下，`next` 为空并 `data-empty="true"`、根 `data-has-next="false"`。检查 `:root[data-has-next="false"]` 是否隐藏了它；若仍异常，看 `LyricStage.getView().nextLine`。

**Q：`lines` 容器不滚动 / 不居中？**
A：确认容器自身有固定高度且 `overflow-y: auto`，`data-follow` 写在容器上（不写或 `"false"/"off"` 会禁用）；内容不溢出时本来就不滚；`unsynced` 全部 active 时没有"当前行"，会停在顶部；`data-follow` 动态添加需等下一次重建/切句/resize 或 `api.refresh()` 后切句。检查是否被父级 `display:none` 或 `overflow:hidden` 裁掉。

**Q：`preview.png` 在皮肤库不显示？**
A：清单 `preview` 写了就必须真实存在；没有预览图就不写该字段（`previewUrl: null` 合法）。导入用户皮肤时文件会进 `data/skins/<id>/`，请确认包内包含它。

**Q：控制台预览里被二次缩放 / 错位？**
A：不要在皮肤里用 `vw/vh/@media` 或再 `transform: scale()`；按 1920×1080 写 px，由运行时缩放 `#ls-stage`。检查 `#ls-stage` 是否被你覆盖了 `position/transform/width`。

**Q：OBS 里玻璃模糊没效果 / 很卡？**
A：`backdrop-filter` 在 OBS 透明画布下模糊不到直播画面；请用半透明底 + 径向渐变柔光 + 颗粒，别依赖它。大面积 `filter: blur()` + 动画也尽量少用；参考 aurora/cinema 的做法。

**Q：`font` 参数没生效？**
A：`font` 参数值是完整字体栈字符串（如 `"\"LyricStage Serif\", \"Noto Serif SC\", serif"`）；CSS 写 `font-family: var(--lyricsFont, "LyricStage Serif", serif);`。确认字体名与 `/assets/fonts.css` 一致（`LyricStage Serif`、`LyricStage Sans`、`LXGW WenKai`、`Manrope`、`Bricolage Grotesque`），不要引外网字体。字体加载是异步的：若皮肤在字体换入后出现尺寸/滚动偏差，用 `document.fonts.ready.then(...)` 重新适配（aurora/cinema 的 `skin.js` 已这样做）。

**Q：我该在哪里放用户皮肤做本地开发？**
A：放 `data/skins/<id>/`（`LYRICSTAGE_DATA_DIR` 可改数据目录）；或把 `examples/skins/radio` 复制一份改 `id` 后打包 `.lskin`，通过控制台导入。内置目录 `skins/` 只用于随应用发布的五套内置皮肤。

**Q：`ready` 一直没 resolve？**
A：boot 正常且带 `paramsSchema` 时下一宏任务就 resolve；否则最多等约 1.6s（有 boot）/2.6s（无 boot）后也会 resolve。若你看到更久，请检查是否在 `ready.then` 之前抛错、或页面是否真的加载了 `/overlay-runtime.js`。

**Q：`skin.js` 里调用 API 报错 / 不生效？**
A：确认 `skin.js` 在 `/overlay` 的 `<script>` 顺序中位于 `overlay-runtime.js` 之后（由清单 `script` 字段声明即可）；用 `await window.LyricStage.ready`；回调内异常会被隔离并 `console.warn`（限次），检查浏览器控制台。单独打开 `stage.html` 时没有运行时，请像 radio 一样做降级。

**Q：`onState` 和 `onFrame` 有什么区别？**
A：`onState` 只在状态/参数/连接/封面变化与注册时回调，适合更新开关、读参数、重置动画；`onFrame` 每帧回调（含暂停），适合平滑动画、电平、粒子。不要每帧做重排/大量 DOM 操作。

**Q：切换皮肤后我的 `skin.js` 状态丢了？**
A：不同 `skinId` 切换会整页 `location.reload()` 加载新皮肤，原页面状态不保留；同 `skinId` 调参不会 reload。需要跨皮肤保留的状态请用 `localStorage` 并自行版本化。

**Q：歌词里有 HTML 标签会生效吗？**
A：不会。运行时只写 `textContent`；歌词里的 `<b>` 等会按普通文本显示。需要富文本/注音等请通过 `data-lyric="lines"` 的行结构或自有 `skin.js` 拆行处理（不要用 `innerHTML` 直接插入未净化文本）。

---

*文档版本：v1.0（与 `overlay-runtime.js` v1.0.0 同步）。如需扩展格式，请先更新本文件与 `docs/CONTRACT.md` 的约定并保持向后兼容；`docs/CONTRACT.md` 无需修改即可继续作为后端/前端接口契约。*

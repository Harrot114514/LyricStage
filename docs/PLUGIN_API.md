# LyricStage 扩展与开放接口

LyricStage 的「开放」分为四层：**皮肤包**（见 [SKIN_FORMAT.md](/docs/SKIN_FORMAT.md)）、**播放源插件**、**外部推流 HTTP API**、**REST / WebSocket 实时状态**。全部围绕本地服务 `http://127.0.0.1:4318` 工作。

> 安全提示：默认只监听 `127.0.0.1`，没有账号体系。不要把端口直接暴露到公网；如需局域网访问，请自行在前面加反向代理与访问控制。皮肤包可以包含 JavaScript，插件直接运行在 Node.js 进程中，二者都应只安装来自可信来源的文件。

## 1. 外部推流：`POST /api/ingest`

最通用的接入方式：任何能发 HTTP 请求的工具（浏览器扩展、Streamer.bot、AutoHotkey、Python、OBS 脚本、另一台设备上的播放器）都可以把「当前歌曲 + 进度 + 歌词」推给 LyricStage。

```bash
curl -X POST http://127.0.0.1:4318/api/ingest \
  -H "Content-Type: application/json" \
  -d '{
    "title": "晴天",
    "artist": "周杰伦",
    "album": "叶惠美",
    "status": "playing",
    "positionMs": 30500,
    "durationMs": 269000,
    "providerHint": "netease"
  }'
```

请求字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `title` | string | **必填**。歌名 |
| `artist` / `album` | string | 歌手 / 专辑，用于歌词匹配与显示 |
| `albumArt` | string | 封面 URL 或 data URL |
| `status` | `playing` / `paused` / `stopped` | 默认 `playing` |
| `positionMs` / `durationMs` | number | 当前进度与总时长（毫秒）。进度从 LyricStage 收到请求时开始外推 |
| `providerHint` | `netease` / `lrclib` / ... | 歌词来源提示；可省略 |
| `trackKey` | string | 稳定曲目标识；用于记忆手动锁定歌词。默认 `歌名:歌手` |
| `activate` | boolean | 默认 `true`，同时切到「外部推流」模式；`false` 时仅更新缓存（若当前已是外部模式仍会刷新显示） |
| `sourceName` | string | 来源显示名，默认「外部推流」，可自定义如 `Spotify 扩展` |
| `lyrics` | string 或 object | 可选，自带歌词时会跳过网络匹配，见下 |

`lyrics` 支持三种形式：

```jsonc
// 1) LRC 文本（可含 [ti:]/[ar:]/[al:] 元数据）
"lyrics": "[00:00.00]晴天\n[00:28.95]故事的小黄花"

// 2) LRC + 翻译 + 罗马音
"lyrics": { "lrc": "...", "translation": "...", "romaji": "..." }

// 3) 已经解析好的逐行数据
"lyrics": { "lines": [
  { "timeMs": 0, "text": "晴天", "translation": "", "romaji": "" },
  { "timeMs": 28950, "text": "故事的小黄花", "translation": "The little yellow flower...", "romaji": "" }
] }
```

播放/暂停/拖动/切歌时再次推送即可。未带 `lyrics` 时 LyricStage 会用歌曲信息自动匹配歌词。推送后可在控制台「音源」页查看外部推流状态，或 `GET /api/state` 检查结果。

### 极简 Python 客户端

```python
import time, urllib.request, json

def push(title, artist, position_ms, duration_ms, status="playing"):
    body = json.dumps({
        "title": title, "artist": artist, "status": status,
        "positionMs": position_ms, "durationMs": duration_ms
    }).encode()
    req = urllib.request.Request(
        "http://127.0.0.1:4318/api/ingest", data=body,
        headers={"Content-Type": "application/json"}, method="POST"
    )
    urllib.request.urlopen(req, timeout=5).read()
```

## 2. 播放源插件

插件适合需要**轮询或读取本地状态**的播放器（例如自研播放器、本地文件、未被 SMTC 覆盖的软件）。每个插件是一个目录：

```
plugins/
└─ my-player/
   ├─ plugin.json
   └─ index.js
```

`plugin.json`：

```json
{
  "id": "my-player",
  "name": "我的播放器",
  "version": "1.0.0",
  "author": "you",
  "description": "一句话说明",
  "main": "index.js"
}
```

`index.js`（CommonJS，需导出同步的 `setup(api)`）：

```js
module.exports = {
  setup(api) {
    api.registerSource({
      id: 'desktop-player',       // 同一插件内唯一
      name: '桌面播放器',          // 控制台显示名
      description: '读取播放器状态',
      priority: 60,               // 数字越大越优先；见下方选择规则
      async poll() {
        // 每隔约 700ms 调用一次；返回 null 表示当前没有内容
        return {
          status: 'playing',      // playing | paused | stopped
          positionMs: 12345,      // 本次 poll 时刻的进度
          durationMs: 240000,
          track: {
            title: '歌名',
            artist: '歌手',
            album: '专辑',
            albumArt: 'https://...', // 可空
            providerHint: 'netease'  // 可空；对应歌词来源优先
          }
        };
      }
    });
  }
};
```

`api` 提供：

| 成员 | 说明 |
|---|---|
| `api.registerSource(spec)` | 注册一个轮询播放源；`spec.poll()` 需在 1.6 秒内返回，可为 async |
| `api.log(level, message, data?)` | 写入控制台日志，`level`: debug / info / warn / error |
| `api.pluginId` / `api.appVersion` | 当前插件 id 与 LyricStage 版本 |
| `api.dataDir` / `api.rootDir` | 应用数据目录（默认 `data/`）与项目根目录 |

行为与优先级：

- 轮询间隔约 700ms；`poll()` 抛错或超时会在「开发者」页显示错误，但不会影响其他播放源。
- 自动模式先看「音乐类来源」：已知音乐应用的 SMTC 会话（优先级 100）、窗口标题兜底（80）、`priority >= 50` 的插件。浏览器等通用 SMTC 会话只在没有音乐类来源时使用，避免直播间网页/视频抢占歌词。
- 同一层内优先 `playing`，其次优先级更高者；还没放完的同一来源保持稳定，不会在两首之间来回跳。
- 插件返回的进度按「本次 poll 时刻」理解；LyricStage 会在两次轮询之间外推，所以每次返回当前实际进度即可，不需要自己算外推。
- 想完全接管某播放器，可设置 `priority > 100`。但音乐类 SMTC 默认 100；`priority` 高且正在播放的插件会覆盖它。
- 修改插件后，在「开发者」页点「重新加载扩展」或 `POST /api/plugins/reload`；不需要重启服务。
- 一个插件可注册多个 source。插件入口只支持同步 `setup`；异步初始化可在 `poll()` 内自行完成。

安装：把目录复制到 `plugins/` 或 `data/plugins/`，重新加载。项目自带可直接运行的示例：[examples/plugins/json-file-source](/examples/plugins/README.md)。`plugins/` 目录内以 `_` 或 `.` 开头的文件夹会被忽略。

## 3. REST API 速查

所有响应为 JSON（除导出/静态资源）；错误为 `{ "error": "中文说明" }`。完整字段契约见项目内 `docs/CONTRACT.md`，这里列最常用接口：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/health` | 健康检查 `{ok, version, uptime, platform}` |
| GET | `/api/bootstrap` | 控制台初始化数据：配置、状态、皮肤、歌词源、演示曲目、插件 |
| GET | `/api/state` | 当前完整运行态：`nowPlaying`、`lyrics`、`sources` |
| PUT | `/api/settings` | `{preferredProvider}` 修改歌词来源偏好（`auto` / `netease` / `lrclib`） |
| POST | `/api/source/mode` | `{mode}`：`auto` / `stage` / `external` |
| POST | `/api/stage/play` | `{demo}` 或 `{provider, id}` 或 `{}`，在点歌台播放 |
| POST | `/api/stage/toggle` | 暂停 / 继续点歌台 |
| POST | `/api/stage/seek` | `{positionMs}` |
| GET | `/api/lyrics/search?q=&provider=netease&limit=8` | 搜索候选歌词 |
| POST | `/api/lyrics/select` | `{provider, id}` 锁定当前歌曲的歌词（会记住该曲目） |
| DELETE | `/api/lyrics/override` | 取消当前曲目的锁定，重新自动匹配 |
| POST | `/api/lyrics/local` | `{lrc, filename?, applyTo?}` 导入本地 LRC；`applyTo`: auto / current / stage |
| POST | `/api/lyrics/offset` | `{offsetMs}` 歌词时间偏移，-30000 ~ 30000；正值=歌词延后 |
| POST | `/api/lyrics/refresh` | `{force?}` 重新获取/匹配当前歌词 |
| POST | `/api/ingest` | 外部推流（见上） |
| POST | `/api/skin` | `{id}` 切换皮肤 |
| PATCH | `/api/skin/params` | `{id?, params?, customCss?}` 实时调参 |
| POST | `/api/skin/params/reset` | `{id?}` 恢复默认外观 |
| GET | `/api/skins/:id/export` | 导出 `.lskin` 皮肤包 |
| POST | `/api/skins/import` | `{dataBase64, filename?}` 导入 `.lskin` |
| DELETE | `/api/skins/:id` | 删除用户导入的皮肤 |
| GET/PUT | `/api/obs/config` | 读取 / 更新 OBS WebSocket 配置 |
| POST | `/api/obs/test` | 测试连接并返回 OBS 版本、场景列表 |
| POST | `/api/obs/add-source` | `{scene?, sourceName?, width?, height?}` 一键添加浏览器源 |
| POST | `/api/plugins/reload` | 重新加载扩展 |
| GET | `/api/logs?limit=200` | 最近日志 |

快速查看当前歌词：

```bash
curl http://127.0.0.1:4318/api/state
```

`state.nowPlaying`：`status`、`positionMs`、`durationMs`、`updatedAt`、`track{title, artist, album, albumArt, ...}`。
`state.lyrics`：`status`（idle/loading/ready/missing/error）、`provider`、`lines[{timeMs,text,translation,romaji}]`、`offsetMs`、`locked` 等。

## 4. WebSocket 实时数据流

连接 `ws://127.0.0.1:4318/ws?role=external`（`role` 也可为 `admin` / `overlay`，仅用于标识，不影响推送）。

连接后依次收到：

```json
{ "type": "hello", "role": "external", "version": "1.0.0", "serverTime": 1767000000000 }
{ "type": "state", "state": { "sourceMode": "auto", "nowPlaying": {}, "lyrics": {}, "sources": {} }, "serverTime": 1767000000000 }
{ "type": "skin", "skinId": "aurora", "settings": { "params": {}, "customCss": "" }, "serverTime": 1767000000000 }
```

之后状态变化时持续收到 `type:"state"`；换肤或调参时收到 `type:"skin"`。客户端可发 `{ "type": "ping" }`，会得到 `{ "type": "pong", "serverTime": ... }`。

估算播放进度：

```
estimated = nowPlaying.status === "playing"
  ? min(durationMs, positionMs + max(0, Date.now() - updatedAt))
  : positionMs
```

歌词偏移：`effectiveMs = estimated - lyrics.offsetMs`，取 `timeMs <= effectiveMs` 的最后一句为当前句。

## 5. 皮肤作为开放格式

每个皮肤就是一个可读的文件夹，`.lskin` 是它的 zip 打包（可带 `preset.json` 预设）。可以只用 HTML/CSS 与 `data-lyric` 绑定，也可以写 `skin.js` 通过 `window.LyricStage.onFrame()` 做完全自定义的动画/可视化。详见 [SKIN_FORMAT.md](/docs/SKIN_FORMAT.md)。

## 6. 常见问题

- **网易云没有进来自动捕获？** 网易云 PC 需在「设置 → 系统」中开启「SMTC」。未开启时 LyricStage 会尝试用窗口标题兜底，但进度是估算值；开启 SMTC 后进度才准确。详见 [PLAYER_ADAPTERS.md](/docs/PLAYER_ADAPTERS.md)。
- **歌词匹配错了？** 在「音源」页搜索正确的歌并点「锁定当前歌词」，之后同一首歌会自动复用这条覆盖；LRC 有偏移时用「外观」页的歌词偏移微调。
- **外部脚本跨域调用被浏览器拦截？** 从本机脚本/后端直接请求即可；浏览器扩展需声明 `http://127.0.0.1:4318/*` 的主机权限。
- **端口冲突？** 用 `set PORT=4319 && npm start`（PowerShell：`$env:PORT=4319; npm start`）启动，OBS 浏览器源地址中的端口也要对应修改。

# 播放器捕获与适配（SMTC + 窗口标题兜底）

> 适用版本：LyricStage 1.0 · SMTC Bridge 1.0.0
> 相关契约：`docs/CONTRACT.md` §3.1、§3.3、§8
> 维护范围：`native/SmtcBridge/**`、`scripts/build-smtc.ps1`、`src/sources/**`、`test/smtc.test.js`、`test/fixtures/smtc-*`、本文件

LyricStage 的 `auto` 源通过 **Windows 公开的 SMTC（System Media Transport Controls，`Windows.Media.Control`）** 读取当前所有媒体会话。为了让「网易云默认关闭 SMTC」也能开箱可用，额外提供了一层 **窗口标题兜底**：只读已知音乐播放器进程的可见窗口标题，推导歌名/歌手。两条链路都只读取公开信息，不读取播放器的 token、Cookie 或本地数据库，也不控制播放器。在此之上还有一个**可选、自动降级**的网易云增强：只读 `cloudmusic.dll` 中 AOB 签名定位的播放位置 double（`neteaseMemory`），用于在未开启 SMTC 时提供真实进度/暂停状态；签名不匹配或读到无效值（如 `-1`）时完全回退窗口兜底。

```
┌──────────────┐   SMTC (Windows.Media.Control)   ┌────────────────────┐  JSON Lines  ┌────────────────────┐
│ 各播放器      │ ───────────────────────────────▶ │ SmtcBridge.exe     │ ───────────▶ │ src/sources/smtc.js │
│ 网易云/QQ/…  │                                  │ (自包含 .NET 10)    │ stdout=JSON  │ 稳定器 + 应用映射    │
└──────────────┘                                  │ EnumWindows 标题兜底│ stderr=日志  │ 进程守护 + 重启限流  │
┌──────────────┐   可见窗口标题/进程名            │                    │              └─────────┬──────────┘
│ 播放器窗口    │ ───────────────────────────────▶ │ windows[]          │                        │ 'update' / getSnapshot()
└──────────────┘                                  └────────────────────┘                        ▼
                                                                                     src/controller.js（Lead）
                                                                                     SMTC 优先，无 SMTC 时用 windowSessions
```

## 1. 文件清单

| 路径 | 说明 |
|---|---|
| `native/SmtcBridge/bin/SmtcBridge.exe` | **构建产物**：win-x64 自包含单文件桥（约 42 MB，用户无需安装 .NET），Node 默认调用路径 |
| `native/SmtcBridge/SmtcBridge.csproj` | 工程文件（`net10.0-windows10.0.19041.0`，self-contained single-file，压缩） |
| `native/SmtcBridge/Program.cs` | 参数解析、`--once` / 常驻 JSONL 循环、stdin EOF 退出、stdout/stderr 编码 |
| `native/SmtcBridge/SmtcCollector.cs` | SMTC 会话采集、时间线/状态、封面读取（仅曲目变化时）、元数据缓存 |
| `native/SmtcBridge/NeteaseMemoryReader.cs` | **可选只读**网易云内存时间轴：AOB 签名定位 + 目标缓存 + 失效重扫（`--no-memory` 可关闭） |
| `native/SmtcBridge/WindowScanner.cs` | `EnumWindows` 窗口枚举 + 窗口标题解析（`WindowTitleParser`） |
| `native/SmtcBridge/AppMapper.cs` | 原生侧应用映射（与 Node 侧保持一致，供 `--once` 直接可读） |
| `native/SmtcBridge/JsonOutput.cs` | JSON 输出（UTF-8，不转义中文） |
| `native/SmtcBridge/.cache/` | **可选**离线构建缓存（.NET 运行时包 nupkg，约 40 MB）；**当前交付已清理**，仅当需要离线重建时按 §6.3 自行放置 |
| `scripts/build-smtc.ps1` | 可复现构建脚本（Windows PowerShell 5.1 兼容） |
| `src/sources/smtc.js` | Node 源：进程守护、JSONL 解析、会话归一化、排序、`setDuration`、诊断 CLI |
| `src/sources/apps.js` | 应用映射、窗口标题解析、`windows` / `windowSessions` 归一化 |
| `src/sources/timeline.js` | 进度稳定器（零进度/停滞/倒退检测 + 本地时钟估算 + 恢复） |
| `test/smtc.test.js` | 单元 + mock 子进程集成测试（`node:test`） |
| `test/fixtures/smtc-mock-bridge.js` | mock 桥（同一 JSONL 协议，多场景） |

## 2. 支持的应用映射

`sourceAppId`（SMTC 的 `SourceAppUserModelId`）可能是 `cloudmusic.exe`、完整路径 `D:\CloudMusic\cloudmusic.exe`、带包名的 AUMID（`SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify`）等。映射采用**大小写不敏感的包含匹配**，顺序优先，Node 与原生桥使用同一张表：

| 匹配关键字（任一命中） | `appId` | `appName` | `providerHint` |
|---|---|---|---|
| `cloudmusic`、`netease`、`网易云音乐`、`网易云` | `cloudmusic.exe` | 网易云音乐 | `netease` |
| `qqmusic`、`qq音乐` | `qqmusic.exe` | QQ音乐 | `qq` |
| `kugou`、`酷狗` | `kugou.exe` | 酷狗音乐 | `kugou` |
| `kwmusic`、`kuwo`、`酷我` | `kwmusic.exe` | 酷我音乐 | `kuwo` |
| `spotify` | `spotify.exe` | Spotify | `spotify` |
| `foobar` | `foobar2000.exe` | foobar2000 | `null` |
| `musicbee` | `musicbee.exe` | MusicBee | `null` |
| `aimp` | `aimp.exe` | AIMP | `null` |
| `applemusic`、`apple music`、`appleinc.applemusic` | `applemusic.exe` | Apple Music | `null` |
| `lxmusic`、`lx music`、`洛雪音乐`、`洛雪` | `lxmusic.exe` | LX Music | `null` |
| 其它 | 小写 basename（或 AUMID 的 AppId 段） | 去掉 `.exe` 的友好进程名 | `null` |

- 未知应用示例：`MSEdge` → `appId: 'msedge'`、`appName: 'MSEdge'`；`Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic` → `appId: 'microsoft.zunemusic'`、`appName: 'Microsoft.ZuneMusic'`。
- 网易云 SMTC 可能由不同进程/包名上报：只要 `sourceAppId`（或窗口进程名）中出现 `cloudmusic` / `netease` / `网易云`，都会归一到 `cloudmusic.exe` / `netease`。
- `providerHint` 只取契约允许值：`netease` / `qq` / `kugou` / `kuwo` / `spotify` / `null`。
- 修改映射时请同步 `native/SmtcBridge/AppMapper.cs` 与 `src/sources/apps.js`，并更新 `test/smtc.test.js` 的映射用例。

## 3. 原生桥协议（`SmtcBridge.exe`）

### 3.1 命令行

```
SmtcBridge.exe [--once] [--interval <ms>] [--no-art] [--no-windows] [--no-memory] [--version] [--help]
```

| 参数 | 说明 |
|---|---|
| `--once` | 采集一次完整快照（含封面），向 stdout 输出一行 JSON 后退出；诊断首选 |
| 默认（无参数） | 常驻：按间隔向 stdout 输出一行一个 JSON（JSON Lines），日志只走 stderr |
| `--interval <ms>` | 轮询间隔，默认 **400ms**，范围 100–5000；Node 侧可通过 `bridgeIntervalMs` 传入 |
| `--no-art` | 不读取封面（降低延迟/排查封面慢的问题） |
| `--no-windows` | 跳过窗口兜底枚举（仅调试） |
| `--no-memory` | 跳过网易云只读内存时间轴探测（默认启用；失败自动降级，不影响 SMTC/窗口输出） |
| `--version` / `--help` | 版本信息（stdout 一行 JSON）/ 用法说明（stderr） |

- **stdout 只输出 JSON**，UTF-8 无 BOM；**stderr 只输出日志**（`[SmtcBridge HH:mm:ss.fff] ...`）。
- 常驻模式下，若 stdin 被重定向（Node 用 `pipe` 启动），桥会监听 stdin：**stdin EOF 即优雅退出**。Node 在 `stop()` 时先关 stdin，父进程崩溃时管道也会关闭，从而避免孤儿进程。
- 退出码：`0` 正常；`2` SMTC 不可用（会先输出 `{"type":"error","code":"SMTC_UNAVAILABLE",...}`）；`1` 其它失败（`ONCE_FAILED`）。

### 3.2 输出结构

常驻每行 / `--once` 一行：

```json
{
  "type": "snapshot",
  "once": false,
  "updatedAt": 1798727165361,
  "bridgeVersion": "1.0.0",
  "sessions": [
    {
      "appId": "cloudmusic.exe",
      "appName": "网易云音乐",
      "providerHint": "netease",
      "title": "晴天",
      "artist": "周杰伦",
      "album": "叶惠美",
      "albumArt": "data:image/jpeg;base64,...",
      "status": "playing",
      "positionMs": 30500,
      "durationMs": 269000,
      "sourceAppId": "cloudmusic.exe",
      "updatedAt": 1798727165361
    }
  ],
  "windows": [
    {
      "appId": "cloudmusic.exe",
      "appName": "网易云音乐",
      "providerHint": "netease",
      "windowTitle": "白線を渡って - seatrus",
      "title": "白線を渡って",
      "artist": "seatrus"
    }
  ],
  "neteaseMemory": {
    "available": false,
    "rawSeconds": -1,
    "positionMs": null,
    "playing": null,
    "reason": "raw_negative",
    "secondaryRawSeconds": -1,
    "processId": 44560,
    "targetAddress": "0x7FF92560A930",
    "moduleBase": "0x7FF923880000",
    "targetOffset": "0x1D8A930",
    "cached": true,
    "hitCount": 1
  }
}
```

- **`sessions` 是 SMTC 的原始采样**：`positionMs` / `durationMs` 是 SMTC `GetTimelineProperties()` 的原始值（未做稳定器处理）。`status` 映射：`Playing → playing`、`Paused → paused`、其它（含 Stopped/Opened/Changing）→ `stopped`。空标题且无歌手/专辑的会话会被忽略。
- **`albumArt` 省流策略**：常驻模式下仅当封面数据**首次可用或发生变化**（新曲目/新图/重试成功）时才带 `albumArt` 字段，其余行为省略该字段；Node 按「会话 + 曲目」缓存封面。`--once` 始终带 `albumArt`（没有则为 `null`）。封面在桥端转成 `data:image/(jpeg|png|webp|gif|bmp);base64,...`，只在曲目变化时读取；单张上限 1.5 MB，读取超时约 1.8s，失败不会阻塞轮询，会 4s 后重试；非白名单 MIME/魔数不符的图片会被丢弃。
- 错误信息：`{"type":"error","code":"SMTC_UNAVAILABLE","message":"...","updatedAt":...}`（stdout，一行）。
- `windows` 每行都会带上（包括空数组），由 Windows 窗口扫描得到，见 §5。
- `neteaseMemory` 每行都会带上，是**可选只读**的网易云真实进度探测结果；失败/不可用时只影响该字段，SMTC 与窗口兜底不受影响，详见 §3.4。

### 3.3 窗口标题兜底（`windows`）

**为什么需要**：网易云音乐 PC 版 3.x 的 SMTC 由客户端设置控制，**默认关闭**；未开启时 SMTC 中完全没有网易云会话（本机实测只有 Edge）。窗口标题兜底让主场景（网易云）在没有 SMTC 时仍可显示歌名/歌手/封面（封面由歌词服务补齐）。

**采集方式**（`WindowScanner.cs`，只读公开信息）：

1. `EnumWindows` 枚举**顶层窗口**；过滤条件：可见（`IsWindowVisible`）、非 `WS_EX_TOOLWINDOW`、标题非空。
2. `GetWindowThreadProcessId` + `QueryFullProcessImageNameW`（失败时回退 `Process.GetProcessById`）得到进程名；仅保留**已知音乐播放器**（映射表中的 10 类，按进程名/映射结果匹配）。
3. 读取窗口标题（`GetWindowTextW`），解析歌名/歌手。

**标题解析规则**（原生 `WindowTitleParser` 与 Node `parseWindowTitle` 保持一致）：

1. 折叠控制字符/连续空白并 trim；`windowTitle` 保留原始（清洗后的）窗口标题。
2. 反复去掉尾部应用后缀（最多 3 次）：` - 网易云音乐`、` - 网易云`、` - QQ音乐`、` - 酷狗音乐`、` - 酷我音乐`、` - Spotify`、` - Spotify Free/Premium`、` - foobar2000`、` - MusicBee`、` - AIMP`、` - Apple Music`、` - LX Music`、` - 洛雪音乐`（分隔符支持 `-`、`–`、`—`、`|`、`·`，大小写不敏感）。
3. 若剩余文本本身是应用名/壳标题（如 `网易云音乐`、`QQ音乐`、`Spotify Free`、`AIMP`、或等于该应用的 `appName`）→ 该窗口视为壳，丢弃。
4. 按两侧带空格的横线切分（` - `、` – `、` — `、` － `）：**第一段为歌名**，**其余段用 ` - ` 重新拼接为歌手**；只有一段时 `title = 该段`、`artist = ''`（`parsed=false`）。
   - 实测网易云 3.1.29 窗口标题：`白線を渡って - seatrus` → `title: 白線を渡って`、`artist: seatrus`。
   - `晴天 - 周杰伦 - 网易云音乐` → 去后缀 → `晴天 - 周杰伦` → 晴天 / 周杰伦。
   - `A - B - C` → `title: A`、`artist: 'B - C'`。
5. 同一应用多个窗口时：**优先保留解析出歌手的窗口**（即 `parsed=true`）；若一个都没有，则保留解析失败的窗口并把整段标题当歌名（壳标题仍被丢弃）。按 `(appId, title, artist)` 去重；排序为「已解析优先 → appId → title → windowTitle」；最多 12 个。

**了解限制**：

- 只枚举**可见**窗口。若播放器被完全隐藏到托盘且主窗口不可见，可能读不到标题（本机网易云窗口可见时正常）。这是按「可见顶层窗口」的设计取舍；Node 侧不会自行猜测隐藏窗口。
- 窗口标题解析是启发式的：歌名本身包含 ` - ` 时可能被误拆（如 `Love Story - Taylor's Version - Taylor Swift` 会得到 `title=Love Story`、`artist=Taylor's Version - Taylor Swift`）；窗口标题里没有歌名时（如仅显示应用名）不会产生兜底项；部分播放器的标题顺序可能不是「歌名 - 歌手」。
- 窗口兜底**没有进度/时长/专辑/封面**（`positionMs: 0`、`durationMs: 0`、`positionSource: 'window'`）。`src/controller.js` 会自行维护兜底时钟，并用歌词结果补时长。拿到 SMTC 的精确进度的唯一方式是开启播放器自身的 SMTC 开关。
- 只对已知音乐播放器进程做兜底；浏览器（Edge 等）不会进入 `windows`。
- 如果 Node 服务运行在非交互会话（如 Windows 服务 / Session 0）中，`EnumWindows` 看不到用户桌面窗口，`windows` 为空；请以当前登录用户运行 `npm start`。

### 3.4 网易云只读内存时间轴（`neteaseMemory`，可选增强）

**目的**：网易云 3.1.29 实测未开启 SMTC 时只有窗口标题可用（无进度、暂停后本地时钟仍会走）。社区项目 [extrant/163MusicMemLyrics](https://github.com/extrant/163MusicMemLyrics) 的 AOB 签名在本机客户端的 `cloudmusic.dll` 上**唯一命中**，可只读客户端自己的「播放位置（秒，double）」而不必开启 SMTC。

- **位置**：`native/SmtcBridge/NeteaseMemoryReader.cs`，在桥进程内运行；`--no-memory` 可整体关闭。
- **只读范围**：`OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ)` → `EnumProcessModulesEx` / `GetModuleInformation` 定位 `cloudmusic.exe` 的 `cloudmusic.dll` → `ReadProcessMemory` 仅在**首次定位/失效重扫**时按 4MB 分块扫描该模块 → 命中唯一签名后按写指令计算目标 double 地址 → 之后每帧只读取该 8 字节（外加另一个诊断 double 8 字节）。**不写进程内存、不注入、不读取其它内存/凭证/token/数据库**。
- **签名**（32 字节，`??` 为通配；写指令偏移 16、指令长 8，`target = 指令地址 + 8 + disp32`；偏移 24 的第二个写指令目标仅作诊断 `secondaryRawSeconds`）：

  ```
  66 0F 2E 15 ?? ?? ?? ?? 7A 06 0F 84 C9 00 00 00 F2 0F 11 3D ?? ?? ?? ?? F2 0F 11 35 ?? ?? ?? ??
  ```

- **本机实测**：`cloudmusic.dll` 模块约 34.8MB，签名**唯一命中**，`targetOffset = 0x1D8A930`、`hitCount = 1`，首次扫描约 70ms；目标模块须为 64 位 PE（AMD64，`0x8664`），32 位/ARM 客户端自动降级（`unsupported_arch`）。
- **缓存与重扫**：按「PID + 进程启动时间 + 模块基址 + 目标地址」缓存；后续帧只读 8 字节（`cached:true`），不再扫模块；进程重启/模块变化/读取失败时清空缓存并重扫；签名未命中/不唯一/架构不支持等失败有约 5s 冷却（避免每帧扫描 34MB）；未找到 `cloudmusic.exe` 时每帧只做进程枚举，不扫描。定位/失败信息打到 stderr（桥日志）。
- **字段**（每帧 JSON 都带，`--once` 同样）：

  | 字段 | 说明 |
  |---|---|
  | `available` | 仅当读到有限 double 且 `0 <= rawSeconds < 24h` 时为 `true` |
  | `rawSeconds` | 原始秒数（3 位小数）；无效时保留原值（如 `-1`）供诊断；读不到时为 `null` |
  | `positionMs` | `round(rawSeconds × 1000)`；不可用时为 `null` |
  | `playing` | 桥侧提示：首帧 `true`；值前进/回退跳变（seek）视为活跃；约 1.2s 未前进判为 `false`。**权威的播放/暂停状态机在 Node 侧**（见 §4.7） |
  | `reason` | 可用时为 `null`；否则如 `cloudmusic_not_running`、`open_process_failed`、`module_not_found`、`unsupported_arch`、`pattern_not_found`、`pattern_not_unique`、`target_read_failed`、`raw_negative`、`raw_out_of_range`、`raw_not_finite`、`memory_disabled` 等 |
  | `secondaryRawSeconds` | 第二个写指令目标的值（诊断；本机实测与主目标同步为 `-1` 或同步前进/暂停） |
  | `processId` / `targetAddress` / `moduleBase` / `targetOffset` | 诊断定位信息（十六进制字符串；`targetOffset` 相对模块，随客户端版本自动重扫：3.1.29 为 `0x1D8A930`，3.1.41 为 `0x21A74D8`） |
  | `cached` / `hitCount` | 本帧是否使用缓存目标 / 签名命中数（唯一命中为 1） |

- **实测状态（重要）**：内存时间轴**已实现并完成播放态 / 暂停态 / 拖动真机验证**——
  - 网易云 3.1.29：签名在 `cloudmusic.dll`（34.8MB）唯一命中、`targetOffset=0x1D8A930`，但当时客户端未播放，读出 `-1.0`（`reason:'raw_negative'`），完全回退窗口兜底，不输出假进度。
  - 网易云 3.1.41：客户端更新后签名自动重扫，仍唯一命中、`targetOffset=0x21A74D8`；暂停时真实读到 `rawSeconds=23.931`、`positionMs=23931`，界面显示 `0:23 / 2:55`、`paused`，与客户端一致。同机的 SMTC 会话此时报 `paused / 39.661s / timelineValid:false`（不可靠），因此控制器改为**同应用以内存时间轴优先**，SMTC 让位（其它播放器 SMTC 照常使用）。
  - **暂停中拖动 seek 已真机验证**：在网易云里把进度从 `0:23` 拖到 `2:12` 后，内存读到 `rawSeconds=132.379`、`positionMs=132379`，极简页与 `/overlay` 同步显示 `2:12 / 2:55`、进度 75.35%、`paused`，控制器 `positionSource:'netease-memory'`。
  - **播放中前进已真机验证**：网易云播放《コクハクワープ》时连续采样，`rawSeconds` 为 `31.07 → 31.88 → 33.08 → 33.89 → 35.08`，`memoryStatus:'playing'`、`positionSource:'netease-memory'`，极简页时间与进度条同步前进；暂停后冻结、恢复后继续。状态机另有 `memory-progress` 等 mock 测试覆盖。若真机播放时内存不可用，会自动回退窗口兜底（无副作用、不伪造进度），请把 `--once` 的 `neteaseMemory` 输出反馈给开发者进一步适配版本。
  - 无论该字段是否可用，SMTC 与窗口兜底均不受影响。

## 4. Node 源：`src/sources/smtc.js`

### 4.1 接口

```js
const { createSmtcSource } = require('./src/sources/smtc');

const smtc = createSmtcSource({ rootDir, logger }); // 也支持下方“可选项”
smtc.on('update', (snapshot) => { /* 状态/会话变化或每 ~400ms 位置更新 */ });
await smtc.start();     // 解析首个有效快照/首次失败后返回（默认最多等 2.5s）；不抛错
smtc.getSnapshot();     // { available, status, message, sessions, windows, windowSessions, neteaseMemory, lastMemory, updatedAt }
await smtc.stop();      // 关 stdin → 等待优雅退出 → kill → taskkill 兜底；清除定时器/状态；可再次 start()
smtc.setDuration(appId, trackKey, durationMs); // 可选：SMTC 时长为 0 时用上层时长补齐
```

- `start()` **永不抛出**：桥缺失、非 Windows、启动失败、致命错误都会降级为 `{available:false, status:'unavailable', message}`；运行中崩溃会变成 `status:'error'` 并自动重启（见 4.5）。重复 `start()` 幂等；`stop()` 后可再次 `start()`。
- `update` 事件携带快照副本（与 `getSnapshot()` 相同结构）；监听器抛错会被捕获并记日志，不会影响子进程读取。状态变化（starting / running / error / unavailable）也会触发 `update`。
- `getSnapshot()` / 事件里的对象均为**新副本**，调用方修改不会污染源内部状态。
- 字段：

```js
{
  available: true,              // 仅 status==='running' 时为 true
  status: 'running',            // 'running' | 'starting' | 'unavailable' | 'error'
  message: '',                  // 失败/降级原因（running 时为空）
  sessions: [ /* SMTC 会话，见 4.2 */ ],
  windows: [ /* 归一化后的窗口候选，见 §5 */ ],
  windowSessions: [ /* 控制器用的兜底会话，见 §5 */ ],
  neteaseMemory: { /* 网易云内存时间轴诊断 + 状态，见 4.7；不可用时 available:false */ },
  lastMemory: null,              // 最近一次有效内存进度 {rawSeconds, positionMs, memoryStatus, updatedAt}；无则 null
  updatedAt: 1798727165361      // 本次快照的 Node 采样时间（Date.now()）
}
```

| `status` | `available` | 含义 |
|---|---|---|
| `starting` | `false` | 已启动子进程，等待首个有效 JSON（含重启/看门狗期间） |
| `running` | `true` | 桥正常输出；`sessions` 可能为空（无媒体会话也是正常状态） |
| `unavailable` | `false` | 桥不存在/平台不支持/SMTC 不可用（致命错误，不重试）；`message` 含原因与操作建议 |
| `error` | `false` | 子进程异常退出、被看门狗杀死、桥报可恢复错误；等待重启或已停止重启；`message` 含退出码/错误/重启次数；此时 `sessions`/`windows`/`windowSessions` 被清空 |

> `start()` 默认最多等待 2.5 秒（`startTimeoutMs`）后返回当前快照；若此时桥仍在启动，会返回 `status:'starting'`，之后通过 `update` 变为 `running`。启动看门狗（默认 10s 内无有效输出）会杀死并重启卡死的子进程。

### 4.2 `sessions` 字段（严格遵循契约）

每个 SMTC 会话固定 14 个字段（顺序即输出顺序）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `appId` | string | 归一化应用 ID（如 `cloudmusic.exe`；未知应用为小写进程名） |
| `appName` | string | 友好显示名（如 `网易云音乐`） |
| `providerHint` | string \| null | `netease` / `qq` / `kugou` / `kuwo` / `spotify` / `null` |
| `title` / `artist` / `album` | string | 清洗后的元数据（去控制字符、折叠空白、截断 300 字符），缺失为 `''` |
| `albumArt` | string \| null | `data:image/...;base64,...` 或 http(s) URL（Node 只接受白名单 MIME 或 http(s)；上限 6 MB 字符串） |
| `status` | `'playing' \| 'paused' \| 'stopped'` | SMTC 播放状态 |
| `positionMs` | number | 稳定器输出后的位置（已取整、已按 `durationMs` 截断、≥0） |
| `durationMs` | number | 有效时长：SMTC 正时长 > `setDuration` 覆盖 > 0；同曲目内一旦拿到正时长会保持（不因单次 0 闪烁） |
| `sourceAppId` | string | 原始 `SourceAppUserModelId`（用于诊断/追溯；可能为空） |
| `timelineValid` | boolean | `positionSource==='smtc' && durationMs > 0` 时为 `true`；估算或缺失时长时为 `false` |
| `positionSource` | `'smtc' \| 'estimated'` | 进度来源；窗口兜底项另用 `'window'`（仅出现在 `windowSessions`） |
| `updatedAt` | number | 本次采样位置对应的**服务端本地时间**（`Date.now()`）；客户端用它按契约外推 |

**`durationMs` 与 `setDuration`：**

- SMTC 时长为 0 时，`durationMs` 为 0，直到上层补齐。补齐方式：`smtc.setDuration(appId, trackKey, durationMs)`（见 4.4）或 controller 用歌词时长填充（`_enrich` 已实现）。
- 同曲目时长「粘性」：某次 SMTC 偶尔报 0 不会把已知时长清掉；切歌才重置。

**排序**：`playing`（0）→ `paused`（1）→ `stopped`（2）；同状态内，**最近发生状态/曲目变化**的会话优先，再按 `appName` → `title` → 会话 key。Node 返回**全部**会话，最终选曲由 Lead 的 `controller`（`_pickSmtcSession`）负责。

**同一应用多会话**：`GetSessions()` 通常每个应用一个会话；若同一 `sourceAppId` 出现多个（罕见），仅保留第一个，并在内部用 `base#2` 区分 key（后者通常被忽略）。

### 4.3 进度稳定器（`src/sources/timeline.js`）

问题背景：部分网易云版本（以及本机实测的 Edge/Chromium）SMTC 的 `TimelineProperties.Position` 长期不更新或恒为 0，Windows 媒体浮层/第三方读到的进度不可信。稳定器按会话 + 曲目维护状态机：

- **初始/正常**：`positionSource: 'smtc'`，采用 raw 位置；`timelineValid = durationMs > 0`。
- **进入估算**（满足任一，且 `status==='playing'`）：
  1. **停滞**：raw 位置连续 `stallMs`（默认 **1600ms**）没有前进（含恒为 0、卡在某个值）；
  2. **倒退**：raw 位置比本曲目已见最大值回退超过 `backwardToleranceMs`（默认 700ms）。
  → 切换 `positionSource: 'estimated'`、`timelineValid: false`；估算锚点 = 最后一次可信的 raw 位置（`maxRawPos`）+ 锚点时刻；`positionMs = 锚点 + (now - 锚点时刻)`。对恒为 0 的网易云即「从 0 起按本地时钟走」。
- **曲目切换**：`title/artist/album` 变化（`trackId` 改变）→ 状态重置，从新曲目首个 raw 位置重新开始（网易云为 0 → 估算从 0 重新计时），不会继承上一首的位置。
- **暂停/停止**：估算冻结在当前值；**恢复播放**（paused→playing）从冻结值继续。`stopped → playing` 且 raw 位置为 0 时按同曲重播处理，估算归零。
- **切回 `smtc`**（估算模式下，raw 重新变得可信）：
  - raw 出现**合理前进**（增量 > 20ms 且 ≤ 经过时间 + 1000ms，raw > 0）累计事件；
  - 累计 **2 次**前进事件且 raw 与当前估算相差 ≤ `recoveryToleranceMs`（1500ms），**或** 累计 **3 次**前进事件且跨度 ≥ `recoverySpanMs`（1200ms，用于吸收拖动/后跳造成的偏差）；「累计」不要求每次轮询都变化（可容忍 1s 粒度的粗更新）；
  - 满足后切回 `positionSource: 'smtc'`，从当前 raw 继续；`timelineValid` 随 `durationMs > 0` 恢复为 `true`。
- **估算边界**：始终截断在 `[0, durationMs]`（durationMs > 0 时）；无时长时不设上限（`timelineValid` 仍为 false）。
- **实机观察**（本机，只有 Edge 会话在播放）：Edge SMTC 的 raw position 在 1.9s 内保持 `878030` 不变 → 约 1.9s 后自动切到 `estimated`，之后按本地时钟前进，数值连续（`879877 → 880276 → ...`）；证明「raw 停在非 0 值」同样会被处理。Edge 的 `durationMs` 为 0，所以 `timelineValid:false` 但 `positionSource:'smtc'`（初始）/`'estimated'`（之后）。这是预期行为，不是错误。

阈值可覆盖（`createSmtcSource({ timeline: {...} })`，默认值见 `DEFAULT_TIMELINE_OPTIONS`）：

| 选项 | 默认 | 说明 |
|---|---|---|
| `stallMs` | 1600 | playing 时 raw 不前进多久判定停滞 |
| `backwardToleranceMs` | 700 | raw 回退多少判定倒退（容忍抖动） |
| `advanceEpsilonMs` | 20 | 判定 raw「前进」的最小增量 |
| `recoveryToleranceMs` | 1500 | raw 与估算对齐容差 |
| `recoveryEvents` | 3 | 不对齐时恢复所需的累计前进事件数 |
| `recoverySpanMs` | 1200 | 上述事件的最小时间跨度 |
| `maxPositionMs` | 7 天 | 异常值保护 |

**已知限制**（进度相关）：

- **同一首歌重播且标题/歌手不变**：如果播放器一直停在 `stopped` 之前没有状态变化，又始终报 raw 0，估算不会自动归零。触发条件：同曲目、无切歌、无 stopped 过渡。实际播放器重播通常伴随 `stopped/paused` 或标题变动；点击进度条重播（seek 到 0 但仍 playing）在网易云零进度下**无法可靠检测**（raw 本来就是 0，没有可区分信号）。窗口兜底模式下同理。
- **真实拖动/回跳**：SMTC 正常时，回退会被当作「倒退」进入估算，最多约 1–2 秒后 raw 前进并被判定恢复，位置会跳回真实值；这是「倒退→估算」规则的副产物。
- **进度偏慢/粗粒度更新**：若播放器每 ≥1.6s 才更新一次 raw，会在间隔内短暂进入估算、更新后再恢复；数值基本连续，但 `positionSource` 可能来回切换。
- 估算精度来自本机时钟；长时间暂停再恢复不受影响（冻结），但系统睡眠/休眠期间不会推进（与真实播放器不一致，睡眠期间一般也没有播放）。
- raw 位置超过 `durationMs` 时会被截断；若某播放器长期报超过时长的位置，截断后可能停在末尾。

### 4.4 `setDuration(appId, trackKey, durationMs)`（可选）

契约 §8 提到「歌曲时长缺失时 `durationMs=0`，由上层用歌词结果补齐；请提供 `smtc.setDuration(appId, trackKey, durationMs)` 可选方法」。本实现已提供：

```js
// 推荐：controller 在 SMTC 选曲的 durationMs === 0 且歌词时长已知时调用
smtcSource.setDuration(pick.track.appId, pick.track.key, lyrics.durationMs);
// pick.track.key 形如 'smtc:cloudmusic.exe:晴天:周杰伦'，与 controller._smtcTrack 的 key 完全一致
```

- **只在该会话 SMTC 时长为 0（或缺失）时生效**；SMTC 报了正时长则始终优先（不会被覆盖）。
- 生效后：`durationMs` 变为给定值；若当前仍是 `smtc` 模式且时长 > 0，`timelineValid` 变为 `true`；估算位置会按新时长截断。**立即重算并触发 `update`**，不需要等下一次轮询。
- 容忍的调用形式：
  - `setDuration(appId, trackKey, durationMs)`（推荐，契约形式）；
  - `setDuration(trackKey, durationMs)`（如 `setDuration('smtc:cloudmusic.exe:晴天:周杰伦', 269000)`）；
  - `setDuration(appId, durationMs)`（对该应用任意曲目生效）；
  - `setDuration({ appId, trackKey, durationMs })`；
  - `trackKey` 支持 `smtc:app:歌名:歌手`、`歌名:歌手`、`歌名 - 歌手`、仅歌名等（大小写/空白/NFC 归一化，宽松包含匹配）；`appId` 匹配 `appId`、`sourceAppId`、`appName`。
- 非法值（≤0、NaN、>7 天）返回 `false`；合法返回 `true`。`clearDurationOverrides()` 清空覆盖（注意：同曲目已知时长具有粘性，清空后已缓存的时长可能在下次采样仍保留，直到切歌；如需强制归零请重启源）。
- 覆盖项最多保留最近 64 条（按调用顺序，新的优先）。**不调用也不会出错**：`durationMs` 为 0 时 controller 的 `_enrich` 会用歌词时长填充 `nowPlaying.durationMs`，只是 `smtc` 的 `durationMs`/`timelineValid` 在源层保持 0/false。

### 4.5 子进程守护与容错

- **启动**：默认 `native/SmtcBridge/bin/SmtcBridge.exe`；支持 `options.bridgePath` 或环境变量 `LYRICSTAGE_SMTC_BRIDGE` 覆盖。桥文件不存在 / 非 Windows / mock 文件不存在 → `unavailable` + 中文原因（含 `npm run build:smtc` 提示），不抛错、不重启。
- **异常退出**（非主动 `stop()`，且不是致命错误）：`status:'error'`、`available:false`，清空会话/窗口，记录退出码（优先）或信号 + stderr 最后一行/桥错误消息；按**指数退避**自动重启：`min(restartMaxMs, restartBaseMs × 2^(连续失败-1))`（默认 300ms 起，上限 5000ms）；成功收到有效快照后连续失败计数清零。
- **限流**：滑动窗口 `restartWindowMs`（默认 60s）内最多 `maxRestarts`（默认 5）次重启；达到后**停止重启**，保持 `status:'error'`，`message` 形如「SMTC 原生桥反复异常（60 秒内已重启 5 次），已停止重启：…」。此时 `start()` 可再次手动启动（会重置预算）。
- **致命错误**：桥输出 `type:'error'` 且 `code` 属于 `SMTC_UNAVAILABLE` / `UNSUPPORTED_OS` / `NO_SMTC` / `UNSUPPORTED_PLATFORM` → `status:'unavailable'`、不重启（如系统无媒体功能/版本过旧）。其它 error code → `status:'error'`，按退出重启流程处理。
- **看门狗**：进程启动后 `startupTimeoutMs`（默认 10s）内没有任何有效快照（`sessions` 数组）→ 判定卡死，杀死并按重启策略处理。`start()` 自身的等待上限是 `startTimeoutMs`（默认 2.5s），两者独立。
- **stdout 解析**：UTF-8 行缓冲，容忍 CRLF、空行、跨 chunk 拆分的 JSON、前后垃圾行（忽略并限频告警）；单行上限 8 MB，超长/无法解析的行不会杀死源。支持 `{sessions:[...]}`、`{type:'snapshot', sessions, windows}`、裸数组；`{type:'info'|'hello'|'version'}` 忽略；`{type:'error'}` 走错误处理。未知结构忽略。
- **stderr**：逐行转成 `logger.debug`（不刷屏），保留最后一行用于错误消息。
- **停止**：`stop()` 先关 stdin（桥/ mock 收到 EOF 退出），等待 `stopGraceMs`（默认 300ms）；仍未退出则 `child.kill()`，再等 700ms；仍不退则 Windows 下 `taskkill /pid <pid> /t /f` 兜底；最后清理定时器、稳定器、封面缓存与活动记录，快照置为 `{available:false,status:'unavailable',message:'SMTC 源已停止',sessions:[],windows:[],windowSessions:[]}`；通过自增 launch token 让旧子进程的迟到事件彻底失效，避免 `stop()` 后被重启。可重复调用；`stop()` 后可再次 `start()`。
- **日志**：`logger` 为 Lead 的 `Logger` 时自动使用 `logger.child('smtc')`（scope=`smtc`，`debug/info/warn/error(message, data)`）；没有 logger 时仅 warn/error 打到 console。不会因为监听器或 logger 抛错而中断。

### 4.6 可选项汇总（`createSmtcSource(options)`）

| 选项 | 默认 | 说明 |
|---|---|---|
| `rootDir` | 仓库根目录 | 解析默认桥路径 / mock 路径的基准 |
| `logger` | `null` | 支持 Lead `Logger`（`child(scope)` 或 3 参方法） |
| `bridgePath` | 默认 exe | 覆盖桥路径（相对 `rootDir` 或绝对路径）；环境变量 `LYRICSTAGE_SMTC_BRIDGE` 也可 |
| `bridgeIntervalMs` | 不传（桥默认 400） | 传给桥的 `--interval`（100–5000） |
| `mockFixture` / `mock` / `fixture` | 环境变量 `LYRICSTAGE_SMTC_MOCK` | 用 Node mock 脚本替代原生桥（测试/演示；**生产不设置时不生效**） |
| `scenario` | 环境变量 `LYRICSTAGE_SMTC_MOCK_SCENARIO` | 传给 mock 的场景名 |
| `env` | `{}` | 额外传给子进程的环境变量（与 `process.env` 合并） |
| `startTimeoutMs` | 2500 | `start()` 等待首个结果的时长 |
| `startupTimeoutMs` | 10000 | 看门狗：启动后多久无有效输出则重启；`0` 关闭 |
| `stopGraceMs` | 300 | 关 stdin 后等待优雅退出的时间 |
| `maxRestarts` | 5 | 滑动窗口内最多自动重启次数 |
| `restartWindowMs` | 60000 | 限流窗口 |
| `restartBaseMs` / `restartMaxMs` | 300 / 5000 | 指数退避基数和上限 |
| `timeline` | 见 4.3 | 稳定器阈值 |
| `now` | `Date.now` | 仅测试用时钟注入（重启退避/看门狗仍用真实定时器） |

### 4.7 网易云内存时间轴消费（`neteaseMemory` / `lastMemory`）

- **输入**：每帧桥输出里的 `neteaseMemory`（§3.4）。Node 只在 `available===true && 0 <= rawSeconds < 24h` 时信任；否则**完全**回退窗口兜底（不输出任何内存进度）。
- **状态机**（在 Node 内，按单条网易云时间轴；`memoryStatus` 即结果）：
  - 首帧有效：`playing = (bridge.playing !== false)`（桥提示已暂停则直接 paused）；之后 **`~1.2s` 未前进 → `paused`**。
  - raw 前进（|Δ| > 0.01s）或**刚 seek**（向前/向后跳变，|Δ| > 0.01s）→ `playing`；暂停期间 raw 保持某值 → 保持 `paused`，位置保留为该值。
  - 恢复前进 → 自动回到 `playing`；无效样本（如 `rawSeconds:-1`）→ 时间轴跟踪清零，`windowSessions` 回退 `positionSource:'window'`；恢复有效后按首帧重新获取。
  - `windowSessions` 中网易云项（`appId==='cloudmusic.exe'` 或 `providerHint==='netease'`）在内存可用时额外得到：`status`（`'playing'|'paused'`）、`positionMs`（真实毫秒，取整）、`timelineValid:true`、`positionSource:'netease-memory'`、`memoryPlaying`、`memoryRawSeconds`、`memoryUpdatedAt`；**`updatedAt` 每帧更新为本次采样时间**。`fallbackCandidate`、`windowTitle`、`appId`、`appName`、`providerHint` 等其余字段不变。
  - 内存不可用/无效时，网易云窗口项保持原来的 `positionSource:'window'` 形状：`status:'playing'`、`positionMs:0`、`durationMs:0`、`timelineValid:false`，且**不带** `memoryPlaying`/`memoryRawSeconds` 字段。
- **顶层诊断字段** `snapshot.neteaseMemory`：

  | 字段 | 说明 |
  |---|---|
  | `available` | Node 判定可用（桥 available 且 rawSeconds 合法） |
  | `rawSeconds` / `positionMs` | 本帧有效值；无效时 `positionMs:null`，`rawSeconds` 保留桥原值（如 `-1`）供诊断 |
  | `playing` | 桥侧提示（原样透传；可能为 `null`） |
  | `memoryPlaying` / `memoryStatus` | **Node 状态机**判定（`true/false`、`'playing'|'paused'`）；不可用时为 `null` |
  | `reason` | `null` 或桥的失败原因（`raw_negative`、`pattern_not_found`、`cloudmusic_not_running`、`not_reported`、`bridge_error`…） |
  | `secondaryRawSeconds` / `processId` / `targetAddress` / `moduleBase` / `targetOffset` / `cached` / `hitCount` | 桥诊断透传（无则默认 `null/false`） |
  | `lastMemory` | 最近一次有效进度 `{rawSeconds, positionMs, memoryStatus, updatedAt}`；raw 变 `-1` 时**保留**，方便上层冻结（停止/重启源时清空） |
  | `updatedAt` | 本次采样时间 |

  同时快照顶层也提供 `lastMemory`（与 `neteaseMemory.lastMemory` 相同；无则 `null`），方便 controller 直接读取冻结值。
- **controller 约定（Lead 已实现，本模块不改 controller）**：`windowSessions` 中 `positionSource==='netease-memory'` 的项直接采用其 `positionMs` / `status` / `updatedAt`，不再叠加本地窗口时钟；**同一应用（相同 providerHint 或 appId）的 SMTC 会话会因内存时间轴可用而让位**，其它应用的 SMTC 仍优先；内存不可用时用 `lastMemory` 或自身 latch 冻结，不伪造前进。`normalizeSmtcSnapshot` 保留这些字段，不再强制改写为 `window/playing/0`。
- **测试**：`memory-progress`（前进→暂停→恢复→向前/向后 seek）、`memory-invalid`（恒为 -1 回退）、`memory-toggle`（可用→无效→恢复，验证 `lastMemory` 保留与状态机重置）；见 §7.5/§7.6。

## 5. 窗口兜底数据（`windows` / `windowSessions`）

- `windows`：归一化后的窗口候选（与原生桥规则一致：仅已知播放器、去壳、优先已解析、去重、排序、最多 12 项），字段固定为  
  `{ appId, appName, providerHint, windowTitle, title, artist }`。
- 网易云专属增强：若桥的 `neteaseMemory.available===true` 且 rawSeconds 合法，网易云窗口项会切换为 `positionSource:'netease-memory'` 并带真实 `positionMs/status`（见 §4.7）；`windows` 原始列表本身不变。`lastMemory` 在 raw 暂时变 `-1` 时保留最近有效值，供 controller 冻结。
- `windowSessions`：供 controller 直接作为兜底播放源使用的条目（**不会混入 `sessions`**；只要 SMTC 有会话，controller 优先 SMTC）：

```js
{
  appId: 'cloudmusic.exe', appName: '网易云音乐', providerHint: 'netease',
  title: '晴天', artist: '周杰伦', album: '', albumArt: null,
  windowTitle: '晴天 - 周杰伦 - 网易云音乐',
  fallbackCandidate: true,
  status: 'playing',
  positionMs: 0,
  durationMs: 0,
  sourceAppId: '',
  timelineValid: false,
  positionSource: 'window',
  updatedAt: 1798727165361,   // 本次快照的 Node 采样时间
}
```

- controller 侧行为（已由 Lead 实现）：`_pickAuto` 中，若某应用已有 SMTC 会话（按 providerHint/appId 判断），则不会再用该应用的窗口兜底；**例外**是网易云内存时间轴可用（`positionSource==='netease-memory'`）时会排除同应用的 SMTC 并保留该窗口项，避免被新版网易云不可靠的 SMTC 暂停/估算值覆盖。纯窗口兜底项按 `netease > qq > kugou > kuwo` 优先级选取，时钟由 controller 维护（切歌归零、按歌词时长循环/截断）。
- **网易云内存时间轴可用时**，网易云窗口项变为（其余字段同上；`updatedAt` 每帧更新）：

```js
{
  appId: 'cloudmusic.exe', appName: '网易云音乐', providerHint: 'netease',
  title: '晴天', artist: '周杰伦', album: '', albumArt: null,
  windowTitle: '晴天 - 周杰伦 - 网易云音乐',
  fallbackCandidate: true,
  status: 'playing',            // 或 'paused'（Node 状态机判定）
  positionMs: 61000,            // 真实内存进度（毫秒）
  durationMs: 0,
  sourceAppId: '',
  timelineValid: true,
  positionSource: 'netease-memory',
  memoryPlaying: true,
  memoryRawSeconds: 61,
  memoryUpdatedAt: 1798727165361,
  updatedAt: 1798727165361,
}
```

不可用时该条目回退为上面的 `positionSource:'window'` 形状（`memory*` 字段不出现）。
- 本机实测：网易云 3.1.29 播放时 SMTC 只有 Edge，`windows` 仍准确给出 `cloudmusic.exe | 白線を渡って - seatrus`；`node src/sources/smtc.js` 输出 `sessions=[Edge]`、`windowSessions=[网易云]`，controller 的优先级会让网易云兜底胜出（Edge 为 secondary/priority 10，窗口兜底 netease 为 primary/82）。
- 网易云内存时间轴（§3.4/§4.7）是对窗口兜底的**可选增强**：签名唯一命中且 rawSeconds 合法时，网易云窗口项带真实进度/暂停状态；不可用时行为与之前完全一致（`window` 估算，controller 侧有 latch 冻结）。

## 6. 构建原生桥

### 6.1 环境与产物

- **构建机**：.NET SDK 10（已验证 10.0.403，Windows 11 26300 x64）；`Microsoft.Windows.SDK.NET.Ref 10.0.19041.57`（NuGet 自动还原）+ .NET 10 运行时包 `Microsoft.NETCore.App.Runtime.win-x64 10.0.14`。
- **目标框架**：`net10.0-windows10.0.19041.0`；self-contained、win-x64、single-file、压缩（`EnableCompressionInSingleFile`）、不裁剪。
- **产物**：`native/SmtcBridge/bin/SmtcBridge.exe`（约 42 MB；首次运行会自解压到临时目录）。中间文件 `native/SmtcBridge/bin/Release/`、`obj/` 可随时删除，构建脚本会重建。
- **运行机**：Windows 10 2004（build 19041）+ / Windows 11 x64。**终端用户无需安装 .NET**。SMTC 的 `Windows.Media.Control` 自 Windows 10 1809 起提供，但本工程 TFM 为 19041，旧系统请升级或使用其它播放源模式（舞台/外部推流）。
- 只发布 win-x64；ARM64 未验证（可在有对应运行时包时改 `-Runtime win-arm64` 自行试验）。

### 6.2 构建命令

```powershell
# 推荐（package.json 已配置）：
npm run build:smtc

# 等价：
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-smtc.ps1

# 可选参数：
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-smtc.ps1 -SkipSmokeTest
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-smtc.ps1 -SkipRestore
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-smtc.ps1 -CacheDir D:\nuget-cache -OutputDir native\SmtcBridge\bin
```

脚本流程：

1. 定位 `dotnet`（PATH 或 `%ProgramFiles%\dotnet\dotnet.exe`），检查是否为 10.x SDK（非 10 只告警，后续可能失败）。
2. `dotnet restore`：若存在 `native/SmtcBridge/.cache/` 则**先用本地源离线还原**（已验证可完全离线重建）；失败再回退 `nuget.org`。没有缓存目录时直接走 `nuget.org`；若全局 NuGet 缓存（`%USERPROFILE%\.nuget\packages`）已有运行时包与 Windows SDK 投影（本机当前即是），还原不会重新下载大包。
3. `dotnet publish -c Release -r win-x64 --self-contained true --no-restore -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true -p:DebugType=None -p:DebugSymbols=false -o <输出目录>\.staging`（默认输出目录 `native\SmtcBridge\bin`）。
4. 校验 exe 存在并替换目标：`bin\SmtcBridge.exe` 被运行中的 LyricStage 占用时，脚本会把旧 exe 重命名为 `SmtcBridge.exe.old-<时间戳>`、再换入新 exe（旧进程继续使用旧映像，下次 spawn/重启后生效）；若连重命名也失败，会保留暂存产物并给出明确提示。旧文件不再被占用后可删除。
5. 冒烟测试：运行 `SmtcBridge.exe --once`，解析 JSON，确认 `type === 'snapshot'`，打印 `sessions/windows` 数量（SMTC 不可用的机器会构建失败于该步；可用 `-SkipSmokeTest` 跳过）。

脚本使用纯 ASCII 文案与 PowerShell 5.1 兼容语法。当前验证结果（含网易云内存时间轴的版本）：`npm run build:smtc` 约 **9 秒**成功（exit 0；还原命中全局 NuGet 缓存），冒烟测试 `type=snapshot, sessions=1, windows=1, neteaseMemory=(available=False, reason=raw_negative)`；产物 `SmtcBridge.exe` 43,946,232 字节。冒烟测试已改为 `Start-Process` + 临时文件捕获 stdout/stderr（桥的 stderr 日志在 PowerShell 5.1 下若直接用 `2>$null` 会被当成错误记录而打断脚本）。此前还在删除 `.cache/` 后用 `-OutputDir <临时目录>` 做过一次干净重建（约 18.6 秒，exit 0），并单独验证过「运行中占用 → 重命名热替换」分支（本次发布即触发了该分支：旧 exe 被重命名为 `SmtcBridge.exe.old-<时间戳>`，新 exe 就位）。

### 6.3 NuGet 下载异常的处理（开发时实际遇到；`.cache/` 已清理）

本机首次 `dotnet restore` 时，`Microsoft.NETCore.App.Runtime.win-x64 10.0.14`（约 40 MB）从 `api.nuget.org` 下载**中途断流**（`The response ended prematurely...`）。开发时通过**分段 + 断点续传**下载完整 nupkg 放入临时 `.cache/` 作为本地源完成构建；该包随后也进入了**用户级 NuGet 全局缓存**。按交付收尾要求，仓库内 `.cache/` 已删除（不随项目提交），当前机器上再次构建无需重新下载（已实测通过）。若在**全新机器**或清空全局缓存后遇到同样问题：

```powershell
# 文件：microsoft.netcore.app.runtime.win-x64.10.0.14.nupkg
# 大小：39,979,900 字节
# SHA-256：A3EA61B4A2DA6D28E562DD1CDACF80EB4DD6B9727B0A2B47F9D6ABA90DBBCB1F
$url = 'https://api.nuget.org/v3-flatcontainer/microsoft.netcore.app.runtime.win-x64/10.0.14/microsoft.netcore.app.runtime.win-x64.10.0.14.nupkg'
New-Item -ItemType Directory -Force native\SmtcBridge\.cache | Out-Null
curl.exe -L -C - --retry 20 --retry-all-errors --retry-delay 2 `
  -o native\SmtcBridge\.cache\microsoft.netcore.app.runtime.win-x64.10.0.14.nupkg $url
# 可重复执行（-C - 断点续传）直到大小 / SHA-256 匹配；然后：
npm run build:smtc
```

- 也可以从浏览器/其它镜像下载同名 nupkg 放入 `.cache/`，脚本会自动把它当作本地 NuGet 源；构建成功后可再次删除 `.cache/`。
- `.cache/` 只是可选的构建缓存，不是运行时依赖；仓库不包含它。交付树中 native 构建产物仅有 `native/SmtcBridge/bin/SmtcBridge.exe`（约 42 MB）与源码/工程/脚本；`bin/Release/`、`obj/`、`restore.log` 属于可再生中间产物，每次构建会重新生成，可随时删除。
- 若只是临时网络差，重试 `npm run build:smtc` 亦可；首次还原还需要 `Microsoft.Windows.SDK.NET.Ref` 等包（通常已在 NuGet 全局缓存中）。
- 若全局缓存里已有运行时包（例如本机现状：`%USERPROFILE%\.nuget\packages\microsoft.netcore.app.runtime.win-x64\10.0.14\` 下含 nupkg 与解压文件），即使没有 `.cache/` 也不会再走大文件下载。

### 6.4 如果 .NET 10 WinRT 投影构建失败（备选，本机未使用）

本机 .NET 10 + `Microsoft.Windows.SDK.NET.Ref` 构建已验证成功，因此**没有**改用备选方案。若在其它环境失败，可考虑：

1. **.NET Framework csc + WinRT 引用**：用系统自带 `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`（C# 5）或 Roslyn 编译，引用 Windows SDK 的 `Windows.winmd` 与 `System.Runtime.WindowsRuntime.dll`，产出小体积 exe（依赖系统内置 .NET Framework 4.8）；需把代码降级到 C# 5（无 `async Main`、无 records、无 `WaitAsync` 等）。
2. **PowerShell 5.1 常驻脚本**：用 `[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]` + `WindowsRuntimeSystemExtensions.AsTask` 轮询；Node 以 `powershell -File` 启动。PID/清理需注意 `powershell.exe` 子进程。
3. 二者都保持「stdout JSON / stderr 日志 / `--once` / JSONL」协议即可无缝替换 Node 侧。本仓库当前交付的是 .NET 10 单文件 exe。

## 7. 诊断

### 7.1 原生桥单次快照

```powershell
native\SmtcBridge\bin\SmtcBridge.exe --once
# 或（推荐管道解析，当前 PowerShell 需 UTF-8 控制台时）：
$json = native\SmtcBridge\bin\SmtcBridge.exe --once | ConvertFrom-Json
$json.sessions | Format-Table appId, appName, title, artist, status, positionMs, durationMs, sourceAppId
$json.windows  | Format-Table appId, appName, windowTitle, title, artist
$json.neteaseMemory | Format-List   # available/rawSeconds/positionMs/playing/reason/targetOffset/cached/...
```

- 正常输出一行合法 JSON（当前无声卡播放时 `sessions` 可为 `[]`；`windows` 取决于可见的播放器窗口）。
- 本机当前实测（网易云 3.1.29 播放中、SMTC 关闭；Edge 在播 B 站直播）：
  - `sessions`：1 项，`appId: msedge`、`title: 【最美的夜B站跨年晚会】…`、`status: playing`、`positionMs: 878030`、`durationMs: 0`；
  - `windows`：1 项，`appId: cloudmusic.exe`、`appName: 网易云音乐`、`providerHint: netease`、`windowTitle: 白線を渡って - seatrus`、`title: 白線を渡って`、`artist: seatrus`。
- 退出码 `2` 且输出 `{"type":"error","code":"SMTC_UNAVAILABLE",...}` → 系统 SMTC 不可用（检查 Windows 版本 / 媒体功能包）。
- 加 `--no-art` 可排除封面读取造成的延迟；加 `--interval 300` 可调整常驻频率。
- 加 `--no-memory` 可关闭网易云内存时间轴探测；不关闭时即使读取失败也只会打印 stderr 日志并输出 `neteaseMemory.available:false`。本机实测（暂停/停止时）：`available:false, rawSeconds:-1, secondaryRawSeconds:-1, reason:'raw_negative', targetOffset:'0x1D8A930'`，首次 `cached:false`、常驻后续 `cached:true`。播放中的值请以实际采样为准（见 §3.4 实测状态）。

### 7.2 Node 源诊断

```powershell
node src/sources/smtc.js                # 默认等同 --once：输出完整 snapshot JSON 后退出
node src/sources/smtc.js --watch        # 常驻，实时打印 SMTC/窗口状态（Ctrl+C 退出）
node src/sources/smtc.js --mock test/fixtures/smtc-mock-bridge.js --scenario zero --watch
node src/sources/smtc.js --bridge D:\path\to\SmtcBridge.exe --once
```

- `--once` 输出结构：`{available,status,message,sessions,windows,windowSessions,neteaseMemory,lastMemory,updatedAt}`（含真实路径、当前会话、兜底窗口与网易云内存时间轴诊断）。即使降级也会输出合法结构（方便上层与脚本判断）。
- `--watch` 的每行摘要包含：`available/status/message`、每个 SMTC 会话（应用、歌名-歌手、状态、位置/时长、位置来源、时间线是否有效）、每个窗口兜底项（含来源与真实进度）、`MEM` 行（网易云内存：available/rawSeconds/positionMs/reason/memoryStatus/bridgePlaying/cached/targetOffset）。
- 服务内日志：`scope=smtc`（Lead 的 `Logger`，可在 `/api/logs` 或控制台看到）。启动/停止/重启/看门狗/解析告警为 `info/warn/error`；原生桥 stderr 行与诊断细节为 `debug`。
- 临时调试：`LOG_LEVEL=debug`（由 Lead 的 logger 配置决定）可看到桥的 stderr 日志。

### 7.3 判断 SMTC 是否真的被播放器上报

1. 播放一首歌，点击任务栏音量图标/媒体浮层（或按媒体键）看 Windows 是否显示该播放器与歌曲；显示 → SMTC 已上报；只有 Edge/系统播放器 → 播放器未开启 SMTC。
2. `native\SmtcBridge\bin\SmtcBridge.exe --once` 的 `sessions` 里出现对应 `cloudmusic.exe` → 成功。
3. 若 `sessions` 没有、但 `windows` 有 → 走窗口兜底（歌名/歌手准确，进度为估算、无专辑/封面）。
4. 若 `sessions` 有网易云但 `positionMs` 恒为 0 → 进入估算（`positionSource:'estimated'`、`timelineValid:false`），位置仍按本地时钟推进；这是预期行为。
5. 网易云未开 SMTC 时看 `neteaseMemory`：`available:true` 且 `rawSeconds >= 0` → 窗口兜底项为 `positionSource:'netease-memory'`，真实进度生效；`rawSeconds:-1`（`raw_negative`）→ 客户端当前没有有效时间（暂停/停止或版本差异），回退 `window`，不输出假进度。若 `pattern_not_found`/`pattern_not_unique`/`unsupported_arch` → 客户端版本/架构不匹配，同样安全回退；最终精确方案仍是开启 SMTC。

### 7.4 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| `status:'unavailable'`，message 含「未找到 SMTC 原生桥」 | 运行 `npm run build:smtc` 生成 `native/SmtcBridge/bin/SmtcBridge.exe`；或检查 `LYRICSTAGE_SMTC_BRIDGE`/`bridgePath` 是否指向错误路径 |
| `unavailable`，message「SMTC 不可用：…」 | 系统 SMTC 请求失败：确认 Windows 10 2004+/11、N 版系统安装 Media Feature Pack；远程/服务会话可能不可用；查看桥 stderr |
| `running` 但 `sessions: []` 且 `windows: []` | 当前没有播放器上报 SMTC，也没有可见的已知播放器窗口（网易云未播放/已最小化到托盘/被隐藏）；确认播放器在播放并显示窗口；开启播放器 SMTC 开关（§8） |
| 只有 Edge/浏览器会话，没有网易云 | 网易云 SMTC 默认关闭。窗口标题兜底应给出网易云窗口（`windows`/`windowSessions`）；controller 会在无对应 SMTC 时使用兜底。要精确进度需在网易云设置中开启 SMTC |
| 网易云已开 SMTC 但 `positionMs` 恒 0 / 不前进 | 已知客户端限制；`positionSource:'estimated'` 为正常降级。可升级网易云版本；第三方修复补丁（如 NCM_SMTCFix）非本项目依赖，自行评估风险 |
| 网易云内存时间轴读不到（`rawSeconds:-1` / `reason:'raw_negative'`） | 按设计回退 `window` 估算；controller 会用 latch/`lastMemory` 冻结，但恢复后的位置仍可能不准。看 `neteaseMemory` 诊断；真实播放时若 `rawSeconds` 仍为 -1，请反馈客户端版本；不要依赖假进度。注意：新版客户端即使开了 SMTC，时间轴也可能不可靠（本机 3.1.41 实测 paused/39.661s 为估算值），同应用以内存时间轴为准 |
| `neteaseMemory.available:false` 且 reason 为 `cloudmusic_not_running` / `pattern_not_found` / `pattern_not_unique` / `unsupported_arch` | 分别表示：网易云未运行、客户端版本签名不匹配、签名多处命中、非 64 位客户端。均自动降级，不影响 SMTC/窗口兜底；`--no-memory` 可显式关闭探测。`targetOffset` 本机为 `0x1D8A930`，可对照 stderr 日志确认是否重新扫描 |
| 网易云内存时间轴在暂停时把状态判成 playing（约 1.2s 内） | 状态机需要约 1.2s 未前进才判 paused，属预期延迟；短暂误判期间位置仍为真实值，之后自动转 paused。恢复时 raw 一前进立即转 playing |
| `windows` 里没有网易云，但窗口明明开着 | 窗口被隐藏/最小化到托盘（不可见）、窗口标题为空、或窗口为 tool window 被过滤；把主窗口恢复到可见后重试；检查进程名是否在映射表 |
| 窗口标题解析错（歌名被 ` - ` 拆开） | 标题启发式限制，见 §3.3/§5；可考虑用 SMTC（开启后）或外部推流 `/api/ingest` 精确推送 |
| `status:'error'`，反复重启 | 查看 message 与 `scope=smtc` 日志中的退出码/桥 stderr；若桥 exe 被杀软隔离/删除，重新构建并加白名单；达到限流阈值后需重启服务或重新 start |
| 启动慢 / 首个快照延迟 | 首次运行单文件 exe 自解压 + 封面读取；`--no-art` 可排查封面慢；`startTimeoutMs` 默认 2.5s 后先返回 `starting`，之后仍会 `update` |
| 封面缺失 | 播放器未提供缩略图、封面 >1.5 MB、读取超时（1.8s）、MIME 不支持（仅 jpeg/png/webp/gif/bmp）或读取失败；4s 后重试；窗口兜底无封面（由歌词服务补齐）；SMTC 封面只在曲目变化时读取 |
| `unavailable` 之后不再自动恢复 | 桥缺失/平台不支持/SMTC 不可用属于致命错误，设计上不重试；修复后重启服务或再次调用 `start()` |
| 服务作为 Windows 服务/计划任务运行时无窗口数据 | 窗口枚举依赖当前交互桌面；请用登录用户会话运行 `npm start` |

### 7.5 测试

```powershell
node --test test/smtc.test.js     # 只跑 SMTC 测试（约 10 秒）
npm test                          # 全部单元测试（当前包含 lrc / lyrics-service / smtc）
```

覆盖范围（`test/smtc.test.js`，26 项用例、含 7 个并发 mock 场景）：

- 应用映射（含路径、AUMID、网易云宽松匹配、未知进程名）；
- 窗口标题解析（实测格式、后缀、多段、破折号、shell、空标题）与 `normalizeWindows` / `buildWindowSessions`；
- 稳定器状态机（零进度→估算、暂停冻结、恢复继续、切歌归零、倒退、恢复 smtc、时长缺失/粘性/截断）；
- mock 桥场景：`normal`（字段齐全/排序/封面缓存/窗口不混入 sessions）、`multi`（playing→paused→stopped 排序）、`empty`、`windowonly`、`zero`、`pause`、`switch`、`recover`；
- 网易云内存时间轴：`memory-progress`（真实进度前进 → 暂停冻结 → 恢复继续 → 向前/向后 seek；`positionSource:'netease-memory'`、`status/timelineValid/memoryPlaying` 与诊断字段）、`memory-invalid`（rawSeconds=-1 恒回退 `window`，不产生假进度）、`memory-toggle`（可用→无效→恢复，`lastMemory` 保留最近有效值、状态机重置后重新获取）；
- 失败处理：缺失 exe 降级、致命 `SMTC_UNAVAILABLE` 不重启、崩溃重启限流（`maxRestarts`）、静默崩溃退避、启动看门狗、`noisy` 垃圾行/拆包 JSON、`stop()` 清理与再次 `start()`；
- `setDuration`（立即生效、匹配失败不生效、SMTC 正时长优先、非法参数拒绝）。

不使用真实播放器的原因：测试可在无网易云/无媒体会话的环境稳定运行；真实环境验证见 §3.3/§7.1 的本机实测记录与 Lead 的真实联调。

### 7.6 mock fixture 场景

`test/fixtures/smtc-mock-bridge.js`（也可 `node src/sources/smtc.js --mock … --scenario … --watch` 手动观察）：

| 场景 | 行为 |
|---|---|
| `normal` | 网易云会话（SMTC raw 进度正常前进，30.5s 起，时长 269s，首行带封面 data URL）+ 窗口兜底 |
| `empty` | 无会话、无窗口 |
| `multi` | 同时 playing（网易云）/paused（Spotify）/stopped（foobar2000），用于排序 |
| `zero` | 网易云 playing，raw position 恒 0，时长 240s（稳定器估算） |
| `noduration` | 网易云 playing，raw position 0、时长 0（`setDuration` 测试） |
| `pause` | 同上；约 2.3s 暂停、约 2.9s 恢复（默认阈值下：先进入估算再冻结/继续） |
| `switch` | 0.8s 时切到《七里香》（raw 0，时长 299s） |
| `recover` | 2.5s 前 raw 0，之后 raw = 真实经过时间（切回 smtc） |
| `windowonly` | 无 SMTC 会话；窗口含网易云已解析/壳标题、QQ 已解析、酷我壳标题（去壳后 2 项） |
| `memory-progress` | 无 SMTC；网易云窗口 + 内存时间轴：0–1s 前进（60s 起）→ 1–3.2s 恒 61s（约 1.2s 后判 paused，位置保留）→ 3.2–4.2s 恢复前进 → 4.2–5.4s seek 到 150s → ≥5.4s 回退 seek 到 20s |
| `memory-invalid` | 网易云窗口 + `neteaseMemory:{available:false, rawSeconds:-1, reason:'raw_negative'}`（窗口回退测试） |
| `memory-toggle` | 网易云窗口 + 内存时间轴：0–0.9s 有效前进 → 0.9–2.2s 无效（-1）→ ≥2.2s 恢复有效（45s 起） |
| `fatal` | 输出 `SMTC_UNAVAILABLE` 错误 JSON 后退出 2 |
| `crash` | 输出一次有效快照后退出 3（重启限流测试） |
| `crash-silent` | 不输出直接退出 4（指数退避测试） |
| `hang` | 永不输出也不退出（看门狗测试） |
| `noisy` | 垃圾行 + 跨两次 write 拆分的 JSON 行 + 后续正常快照（解析容错） |

mock 环境变量：`LYRICSTAGE_SMTC_MOCK_SCENARIO`（由源选项 `scenario` 自动设置）、`LYRICSTAGE_SMTC_MOCK_INTERVAL_MS`（默认 40）、`LYRICSTAGE_SMTC_MOCK_DELAY_MS`、`LYRICSTAGE_SMTC_MOCK_LOG`（每次启动追加一行 JSON，用于断言重启次数）。mock 同样监听 stdin EOF 退出。

**测试钩子不污染生产**：仅当显式传入 `mockFixture`/`mock`/`fixture` 选项或设置环境变量 `LYRICSTAGE_SMTC_MOCK` 时才使用 mock；默认始终启动原生 exe。`LYRICSTAGE_SMTC_BRIDGE` 可覆盖 exe 路径（诊断/打包用）。

## 8. 网易云 / QQ 音乐的 SMTC 开关（用户侧设置，非本项目修改）

> 本项目**不会**修改播放器配置或启动参数；以下为社区资料整理，版本不同文案/位置可能不同。未开启 SMTC 时，本项目自动走窗口标题兜底。

### 8.1 网易云音乐（Windows 3.x）

- **设置路径**（3.1.x，社区在 3.1.42 上确认）：**设置 → 系统 → 底部「开启SMTC」**（全称大意：「开启后播放信息同步到系统菜单栏及壁纸等第三方软件」）。该开关**默认关闭**。
- 开启后建议**完全退出并重新启动网易云**，播放一首歌，再点击 Windows 任务栏媒体浮层确认能看到网易云；随后运行 `SmtcBridge.exe --once` 检查 `sessions` 是否出现 `cloudmusic.exe`。
- **版本差异**：3.0.0 的「常规」设置页中可能**没有**该开关（社区 issue 反馈）；3.1.x 才有。旧版可升级客户端，或继续使用窗口兜底。
- **启动参数**：截至本文编写，未找到官方公开的、可通过命令行/环境变量强制开启 SMTC 的启动参数；该开关是客户端设置。**我们没有修改本机网易云的设置**；请用户在客户端内自行开启。
- **已知限制**：即使开启 SMTC，部分网易云版本仍可能不上报进度/时长（`positionMs` 恒 0 或缺失）、专辑/封面模糊或缺失；本项目用稳定器估算进度，并允许歌词结果补时长/封面。社区有第三方 SMTC 修复补丁（如 `NCM_SMTCFix` 的 `msimg32.dll` 代理，可补进度与高清封面），但属于非官方修改、可能受客户端更新/安全软件影响，本项目**不打包、不依赖**，请用户自行评估。
- 若开启后仍只有 Edge/无网易云：先确认系统媒体浮层是否有网易云；仍无则可能是客户端版本/设置未生效，重启客户端与服务后再试。

参考资料：
- [dsh-netease-island issue #3：网易云 3.1.42 自带「开启SMTC」开关（默认关闭）](https://github.com/yezisorft/dsh-netease-island/issues/3)
- [Lyricify-App issue #655：网易云 v3 已原生支持 SMTC，设置中可开启](https://github.com/WXRIW/Lyricify-App/issues/655)
- [Melos issue #5：3.0.0 设置中找不到该开关的反馈](https://github.com/Yourkaikai/Melos/issues/5)

### 8.2 QQ 音乐（Windows）

- 社区反馈路径：**主菜单（≡）→ 设置 → 常规设置 → 通知 → 勾选「显示系统媒体传输控制（SMTC）」**；不同小版本文案可能略有差异。开启后播放任意歌曲，在系统媒体浮层出现 QQ 音乐即生效。
- 未开启时若 QQ 音乐窗口可见，本项目同样能通过窗口标题兜底识别（`QQ音乐` / `qqmusic`）。

### 8.3 其它播放器

- Spotify、foobar2000、MusicBee、AIMP、Apple Music、LX Music 等通常默认接入系统媒体控制；若某播放器有独立开关，请在其设置中开启。未上报 SMTC 且没有可见窗口时不会出现在任何列表中。

## 9. 与 Lead 的集成约定（摘要）

- `src/server.js` 已通过 `createSmtcSource({ rootDir, logger })` 创建并传入 `Controller`；`controller` 监听 `update`，并读取 `getSnapshot()` 的 `sessions` / `windows` / `windowSessions`。
- **网易云内存时间轴（已由 Lead 集成）**：controller 保留 `windowSessions` 上的 memory 字段；`_pickAuto` 对 `positionSource==='netease-memory'` 直接采用 `positionMs/status/updatedAt`，内存不可用时用 latch（及本模块提供的 `lastMemory`）冻结，不伪造前进；`sources.smtc` 额外暴露 `memoryActive` 与 `neteaseMemory` 诊断。本模块不修改 `src/controller.js`。
- `sources.smtc` 状态（`available/status/message/sessions`）来自本源的 `getSnapshot()`；`windowSessions` 由 controller 用于 `auto` 兜底；`state.nowPlaying.positionSource` 可能为 `'smtc' | 'estimated' | 'window'`（由 controller 映射）。
- 选曲权在 controller：本模块只保证**字段完整、SMTC 优先数据、正在播放优先排序、窗口兜底分离**；不自行切模式、不读配置。
- `setDuration` 为可选增强；controller 当前不调用也能工作（`_enrich` 会用歌词时长填 `nowPlaying.durationMs`）；若接入，建议仅在 `pick.kind === 'smtc' && pick.durationMs === 0` 且歌词时长已知时调用，避免覆盖 SMTC 真实时长。
- 任何本模块字段调整（尤其 `windows` / `windowSessions` / `positionSource`）需先与 Lead 对齐 `CONTRACT.md`。

## 10. 已知限制与后续可改进项

- **窗口兜底能力边界**：无进度/时长/专辑/封面；隐藏窗口不可见；标题启发式；歌名含 ` - ` 可能误拆；只支持白名单播放器。
- **网易云内存时间轴（只读）边界**：仅支持 64 位 `cloudmusic.exe` 且 `cloudmusic.dll` 中 AOB 签名**唯一命中**的版本（本机 3.1.29 定位成功、3.1.41 播放/暂停/拖动均实测准确；其他版本可能 `pattern_not_found`/`pattern_not_unique` 而回退）；仅当 `0 <= rawSeconds < 24h` 才采用，暂停/停止时客户端可能写 `-1`（本机 3.1.29 实测），此时完全回退窗口兜底；1.2s 才能判定暂停；不提供时长/专辑/封面；扫描在首次/失效后进行（约 35MB 模块、~70ms），之后缓存只读 8–16 字节；`secondaryRawSeconds` 仅诊断，不用作进度；不写内存、不注入，仅读该模块与目标附近 16 字节（全部只读公开 API/进程内存），不读凭证/token/数据库；反作弊/安全软件若阻止 `PROCESS_VM_READ` 则自动降级（`open_process_failed`）。
- **网易云 SMTC 进度/时长缺陷**：用估算与上层补齐，无法恢复真实 seek 精度；同曲重播边界见 §4.3。
- **SMTC 进度粗粒度/不更新**：稳定器在 1.6s 阈值内会自动处理；极粗粒度（>1.6s 更新）会短暂估算后恢复，位置基本连续。
- **封面**：仅主动拉取 SMTC 缩略图；>1.5 MB 或非 jpeg/png/webp/gif/bmp 不读取；data URL 可能让单行 JSON 达到约 2 MB（行缓冲上限 8 MB）；只在曲目变化/首次可用时读取，重试间隔 4s。
- **平台**：仅 win-x64 构建产物；依赖当前交互桌面（服务会话无窗口/SMTC）；系统需 Windows 10 2004+ / Windows 11。
- **多会话同应用**：只保留第一个，属于罕见场景的简化。
- **不提供播放控制**（播放/暂停/上一首/下一首/seek）：本项目只读；后续如有需要可基于同一 SMTC 会话扩展。
- **安全/隐私**：SMTC 部分仅读公开 SMTC 元数据/播放状态/时间线/缩略图与公开窗口标题、进程名；可选的网易云内存时间轴仅以只读方式读取 `cloudmusic.dll` 中签名定位的播放位置 double（以及第二个诊断 double），不写内存、不注入、不读其它内存/凭证/token/数据库；全部数据仅在本机内存中处理，不上传任何数据到网络（歌词请求由 lyrics-service 负责）。

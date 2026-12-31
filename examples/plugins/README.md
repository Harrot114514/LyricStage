# LyricStage 示例插件：JSON 文件桥接

这个示例演示如何把任意来源接入 LyricStage 的「自动捕获」：插件每秒轮询 `data/now-playing.json`，只要文件存在且包含有效的 `title`，它就会成为可用播放源（优先级 60；内置 SMTC 音乐应用优先级 100，仍优先于此插件）。

## 安装

1. 把整个 `json-file-source` 文件夹复制到项目根目录的 `plugins/` 下（也可以放到 `data/plugins/`）。
2. 打开控制台 →「开发者」→ 点击「重新加载扩展」，或在终端请求：

   ```bash
   curl -X POST http://127.0.0.1:4318/api/plugins/reload
   ```

3. 在「音源」页把模式切到「自动捕获」，或保持默认。当没有更高优先级的自动源时，插件提供的内容会显示在舞台上。

## 写入歌曲信息

`data/now-playing.json` 示例（`data` 目录即应用数据目录，默认是项目根目录下的 `data/`）：

```json
{
  "title": "星河入梦",
  "artist": "林间晚风",
  "album": "夜航手记",
  "status": "playing",
  "positionMs": 15000,
  "durationMs": 90000,
  "updatedAt": 1767000000000,
  "providerHint": null
}
```

- `updatedAt` 是你写入该进度时的 Unix 毫秒时间戳；插件会按经过时间外推 `positionMs`，无需每秒重写文件。
- 也可以只写 `title` / `artist` / `status`，歌词会自动通过默认歌词来源匹配。
- 暂停/拖动/切歌时请更新文件并刷新 `updatedAt`。
- 如果你的播放器能直接提供歌词，更推荐使用外部推流接口 `POST /api/ingest`，支持 LRC 文本、翻译与逐行时间戳，见项目根目录 `docs/PLUGIN_API.md`。

## 开发自己的插件

插件就是一个带 `plugin.json` 的文件夹及 CommonJS 入口：

```js
module.exports = {
  setup(api) {
    api.registerSource({
      id: 'my-player',
      name: '我的播放器',
      priority: 60,
      async poll() {
        return {
          status: 'playing',
          positionMs: 12000,
          durationMs: 240000,
          track: {
            title: '歌名',
            artist: '歌手',
            album: '专辑',
            albumArt: '',
            providerHint: 'netease'
          }
        };
      }
    });
  }
};
```

完整字段、`api` 对象、安全边界见 [docs/PLUGIN_API.md](/docs/PLUGIN_API.md)。

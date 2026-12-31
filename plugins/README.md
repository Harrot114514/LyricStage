# 本地播放源插件目录

把插件文件夹放到这里（或 `data/plugins/`），然后在控制台「开发者」页点击「重新加载扩展」或请求 `POST /api/plugins/reload`。

自带可直接运行的示例：把 [`examples/plugins/json-file-source`](../examples/plugins/json-file-source) 整个文件夹复制到本目录，即可通过 `data/now-playing.json` 接入任意播放器/脚本。

插件规范、字段、优先级与安全说明见 [docs/PLUGIN_API.md](../docs/PLUGIN_API.md) 与 [examples/plugins/README.md](../examples/plugins/README.md)。

> 插件是本地受信代码，可直接执行 Node.js 操作；只安装可信来源。以 `_` 或 `.` 开头的文件夹会被忽略。

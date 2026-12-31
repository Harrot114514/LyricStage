# 字体与第三方许可

界面与舞台使用的本地字体均为 SIL Open Font License 1.1 授权，来自 Fontsource npm 包：

| 字体 | 用途 | 上游 |
|---|---|---|
| Noto Serif SC（思源宋体，可变字重） | 舞台歌词、标题；站内族名 `LyricStage Serif` | Google / Adobe，OFL 1.1 |
| Noto Sans SC（思源黑体，可变字重） | 界面与舞台辅助文字；站内族名 `LyricStage Sans` | Google / Adobe，OFL 1.1 |
| LXGW WenKai（霞鹜文楷） | 手写感歌词、示例皮肤 | LXGW，OFL 1.1 |
| Manrope（可变字重） | 控制台 UI 拉丁文字 | Mikhail Sharanda，OFL 1.1 |
| Bricolage Grotesque（可变字重） | 控制台展示标题与数字 | Mathieu Triay，OFL 1.1 |

字体文件经由 `scripts/prepare-fonts.mjs` 从 `node_modules/@fontsource*` 复制到 `public/fonts/`；各包的完整许可文本保留在对应 npm 包目录中的 `LICENSE`。用于舞台的自定义皮肤可以直接在 CSS 中使用上述站内族名，或引入皮肤包内自带的字体文件。

演示曲目《星河入梦》《晚风来信》的歌词、封面与相关视觉均为本项目原创；运行时不会下载任何演示素材。

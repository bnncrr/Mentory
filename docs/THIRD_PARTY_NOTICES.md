# Mentory 上游来源与许可

本项目实现了 Mentory 的界面、课程模型、板书持久化、提交协议和教学工具，并使用以下上游代码与运行能力。

| 来源 | 固定版本或提交 | 实际使用 | 许可 |
| --- | --- | --- | --- |
| [DS Bot](https://github.com/Fei2411/DS-Bot) | npm `ds-bot 0.3.8`；源码提交见 `UPSTREAM.lock.json` | `createRuntime`、长期 Bot、当前会话解析、历史检索、个人记忆、上下文管理和后台续段；`public/vendor/ds-bot-source.js` 由其 `src/client/sources.js` 改编 | Apache-2.0；原 LICENSE 和 NOTICE 见 `licenses/` |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | `0.2.2-rc.1` | 实际 agent loop、模型服务、原生图像附件、工具注册、JSONL 会话持久化、pi-ai 多协议适配器，以及实验性 SenseVoice 本地语音服务 | MIT，见 `licenses/DeepSeek-Harness-LICENSE.txt` |
| [OpenMAIC generation](https://github.com/THU-MAIC/OpenMAIC/tree/main/packages/@openmaic/generation) | `0.3.32` | 自定义HTML教具的 `postProcessInteractiveHtml`，公式后处理与资源重写 | MIT，见 `licenses/OpenMAIC-generation-MIT.txt` |
| [OpenMAIC Stage](https://github.com/THU-MAIC/OpenMAIC/tree/2da5a456e4f0330fe0963fbd0da22869c6fb9870/components) | `1.5.0-rc.3` / `2da5a456` | 播放界面、场景轨、圆桌、画布编辑器及上游课堂渲染器 | MIT，构建及许可见 [Stage 资源](../public/vendor/openmaic-stage/README.md) |
| [OpenMAIC standalone player](https://github.com/THU-MAIC/OpenMAIC/tree/2da5a456e4f0330fe0963fbd0da22869c6fb9870/lib/standalone-player) | `2da5a456e4f0330fe0963fbd0da22869c6fb9870` | 已发布 v2 课堂的四类场景、播放控制和字幕。Mentory 加入宿主停点、课堂角色和离线教具适配。 | MIT，构建来源、源码差异和资产 SHA-256 见 [vendor 说明](../public/vendor/openmaic-standalone/README.md) |
| OpenMAIC standalone bundle 依赖 | React / React DOM `19.2.3`、ECharts / zrender `6.0.0`、KaTeX `0.16.38`、Lucide `0.562.0` | 预编译渲染、图表、图标、公式和字体 | MIT、Apache-2.0、BSD-3-Clause、ISC 等。完整许可、附属依赖和公告见 [LICENSES.txt](../public/vendor/openmaic-standalone/LICENSES.txt) |
| React、React DOM | `18.3.1` | 渲染原生会话卡片及沙箱内的 OpenMAIC 幻灯片视图 | MIT，npm 包含各自的 `LICENSE` |
| Deep View | `0.1.2` | DS Bot 的 `show_view` 校验、图表、表单和内容渲染 | Apache-2.0，上游 npm 包附许可证 |
| [dsh-openmaic](https://github.com/THU-MAIC/dsh-openmaic) | `0.4.0` / `09c1693cfe83224db89fdd4abd245ac9174d3a05` | `.runtime/openmaic/` 包含上游原样发布的运行时、客户端模块与技能资源。同一 Harness profile 加载插件，Mentory 将 HTML 教具的回执接到常驻板书。`public/widget-shell.js` 从上游 `src/client/shell.ts` 改编并保存控件状态。 | MIT，见 `.runtime/openmaic/LICENSE` 和 `licenses/dsh-openmaic-MIT.txt` |
| [JSXGraph](https://jsxgraph.org/docs/) | `1.14.3` | 在本机黑板沙箱中绘制可拖动、可测量的联动图形，安装包提供脚本和样式 | 采用上游双许可中的 MIT，见 `licenses/JSXGraph-MIT.txt` |
| [KaTeX](https://katex.org/) | `0.16.38` | 本地公式渲染与字体 | MIT，见 `licenses/KaTeX-MIT.txt` |
| fflate | `0.8.3` | 生成课堂 ZIP | MIT，许可随 npm 包分发 |
| PptxGenJS | `4.0.1` | 生成可编辑课堂 PPTX | MIT，许可随 npm 包分发 |
| [Playwright](https://github.com/microsoft/playwright) | `1.64.1` | 真实黑板元素截图和浏览器验收 | Apache-2.0，包内保留LICENSE |
| [markdown-it](https://github.com/markdown-it/markdown-it) | `14.1.0` | 成熟Markdown解析；本项目在解析前隔离数学，保护代码、金额与反斜杠 | MIT，见 `licenses/markdown-it-MIT.txt` |
| [highlight.js](https://github.com/highlightjs/highlight.js) | `11.11.1` | 语言语法高亮；本地托管官方cdn-assets | BSD-3-Clause，见 `licenses/highlight.js-BSD-3-Clause.txt` |
| [mathjs](https://github.com/josdejong/mathjs) | `15.1.0` | 白名单AST数学核算、符号求导；数值积分由本项目交叉网格实现 | Apache-2.0，见 `licenses/mathjs-Apache-2.0.txt` |
| [sharp](https://github.com/lovell/sharp) | `0.35.5` | 按照页面显示方向裁出学生框选的 PDF 或图片区域，生成给视觉模型的 PNG | Apache-2.0，许可随依赖分发 |
| [pngjs](https://github.com/pngjs/pngjs) | `7.0.0` | 验收时对照实际可见黑板与重建PNG的像素 | MIT，见 `licenses/pngjs-MIT.txt` |
| [OpenMAIC agent skills](https://github.com/THU-MAIC/OpenMAIC/tree/main/skills) | `2da5a456` | 内置的课堂设计、PPT 导入、互动与学习科学方法 | MIT，见 `licenses/dsh-openmaic-MIT.txt` |
| [DeepSeek native system primitives](https://github.com/deepseek-harness/deepseek-harness) | `@deepseek-ai/node-addon-system 0.1.2`，上游锁文件内 | 与DSH持久化相同的原生flock，保证整个学习空间只有一个写入进程，进程退出自动释放 | BSD-3-Clause，见 `licenses/DeepSeek-native-system-BSD-3-Clause.txt` |

班主任和课程老师使用 Mentory 工作区。私教可以通过 OpenMAIC 插件在本机制作 HTML 教具，这些教具沿用 Mentory 的沙箱和板书状态协议。完整课堂生成依赖另行配置的 OpenMAIC 服务。

本机真实课程资料只用于用户授权的验收，原件与副本不会随源码公开发布。`docs/examples/` 为本项目自编、可分享的例子。API凭据、个人学习记录、上游源码快照和浏览器二进制均不提交到版本库。npm依赖各自的完整许可保留在相应安装包中。

语音使用锁定 Harness 版本的 SenseVoiceSmall INT8、Silero VAD 与 sherpa-onnx CPU worker。模型权重按上游校验清单在使用时准备，源码仓库不分发权重。安装包内的 `runtime/assets.json` 记录每份权重的版本、大小与 SHA-256。 [本地语音识别提供方](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/experimental/speech-to-text-sensevoice)

## Recorded video narration

The optional online voice for MP4 export uses the separately installed
`edge-tts` client (LGPL-3.0-only AND MIT). The pinned client and Python dependencies are
listed in [the export narration lock file](../.runtime/export-audio/requirements.txt).
Daily playback and classroom discussion use local speech.

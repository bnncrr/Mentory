# 四包真实运行与独立验收

运行器在独立回环端口和全新学习空间中，从班主任聊天入口上传四份原 ZIP，再发送预定的学生原话。它保存截图、对话、工具记录和运行状态。`run.json` 的 `completed` 只报告模型轮次、证据导出和资源清理的完成情况。课程交付结论由另一个 agent 给出。

## 运行并交给验收 agent

需要 Node 24、Python 3.11 或更新版本、GNU coreutils、Poppler 和已安装的 Playwright Chromium。使用干净工作树及对应的发行目录，发行凭证首行为 `commit <完整哈希>`。

```bash
node scripts/smoke/browser-smoke.mjs --credential-file <已授权的0600文件> --review
```

默认读取 `~/Downloads/这学期课程资料`。每次证据和新工作区保存到 `~/.local/state/mentory/rollouts/four-zip-<随机串>`。可用 `--sources` 和 `--output-root` 指定独立位置。驱动只对学生发送一次正式请求，等待没有固定模型墙钟上限。可从 `progress.jsonl` 查看进度。

使用 `--review` 时，驱动导出轮次证据后写 `review.json`。把该文件、原 ZIP、产品规则和本轮的学生原话交给独立验收 agent。验收入口只接受 GET 和 HEAD，资料下载取自当前产品。`workspaceView` 提供课程与班主任空间的只读目录清单，可添加 `?path=<相对路径>` 枚举子目录或流式读取文件。验收 agent 也可调用下列只读取证工具。证据报告保存在工作区外。

```bash
python3 -I -B scripts/smoke/result-audit.py \
  --workspace "$run/workspace" --baseline "$run/input-audit.json" \
  --uploads "$run/uploads.json" --output "$run/disk-evidence.json"
node scripts/smoke/student-evidence.mjs --run "$run" --output "$run/student-evidence.json"
```

`input-audit.py` 逐条解压读取原 ZIP 成员并流式计算摘要。磁盘工具独立枚举实际路径，计算最终文件的 SHA-256，并列出四科完整的匹配和差异。原包单列，记录所在课程、原始大小、实际摘要和物理目录位置。工具成功生成差异报告时退出 0，即使发现错误；无法完成扫描时退出 2。被中止或部分完成的工作区也可取证。

浏览器工具可采集每科资料页与刷新后的实际数量、打开的索引及一个文件响应，另外采集原消息四份下载的大小和摘要，以及班主任空间中实际列出的文件。私教抽验只覆盖概率统计指定 PDF 的第 2 页和一张 Markdown 配图，并对照独立渲染或原 ZIP 摘要。其他文件页面由验收 agent 按实际覆盖范围说明。浏览器工具发现无法打开的页面时保留观察，供验收 agent 判断。

## 独立结论

结论写到 `$run/agent-review.md`，用“符合 / 部分符合 / 不符合 / 无法核验”之一。逐课说明预期内容、实际路径和字节、少了什么、多了什么、学生看见并打开了什么。声称齐全时附完整差异清单。关键判断须能从原 ZIP 成员、最终路径、两端摘要或可复现页面操作核对。抽验注明范围。证据不足的内容标“无法核验”。

验收 agent 结束后创建 `$run/finish-review` 让驱动关闭两个回环端口并清理临时凭据，最后检查 `run.json`。只想抓运行证据时可省略 `--review`。

## 取证工具自检

```bash
python3 -I -B scripts/smoke/negative-controls.py --fixtures
python3 -I -B scripts/smoke/negative-controls.py --run "$run" --output <新目录>
```

第一条验证固定的磁盘和 ZIP 夹具，包括空文件、空目录、重复路径、CP437 文件名与长路径。第二条在未改动的实际运行副本先核对差异，再独立变异成员缺失、串课、内容改写、上传事务临时目录残留、索引缺失、原包缺失及两处保留原包。确认工具输出具体的课程、路径和差异，原工作区保留供验收。

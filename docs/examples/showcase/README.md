# 导出静态只读展厅

从获准的独立试教数据目录导出。先逐条审核班主任和老师消息、课程资料、截图、诊断图及课堂讨论。公开范围随清单传入，运行目录、凭据、隐藏工具回执和原始 WAV 保留在隔离输入。

```sh
node scripts/export-showcase.mjs --input "$trial_data" --allowlist "$public_manifest" --output "$static_root"
python3 -m http.server 43213 --bind 127.0.0.1 --directory "$static_root"
```

导出使用当前项目的 Node 依赖和 Poppler。默认编码器位于 `.tools/node_modules/ffmpeg-static/ffmpeg`，可用 `--ffmpeg` 选择同等编码器。目标目录应为空或尚未建立，导出成功后才安装整棵目录。预览地址为 `http://127.0.0.1:43213/`，部署目录对应静态站点根路径。

真实教材使用 `--redact-source-files`。获准课程的完整目录及原消息标签只导出元数据，原件和教材页图不落盘。访客点击资料时看到版权提示。仅把已审核、确认为本次试教创作的诊断图和冻结板书 PNG 列入 `assets`。课堂版本同样需逐个审核画面与讲稿。清单设 `"plan": true` 可以公开试教待办与对应日期。

清单格式如下。课程、资料、老师和消息编号按隔离试教记录填写。课堂版本使用 64 位归档摘要。非 PDF 课堂原件由 `assets` 逐条批准 PNG，包括冻结截图和老师诊断图。音轨及封面随获准课堂版本导出。每个讨论条目保存课堂现场的原始问题和按顺序出现的答复。

```json
{
  "version": 1,
  "courses": {
    "course-id": {
      "materials": ["material-id"],
      "videos": {
        "video-id": ["0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"]
      }
    }
  },
  "teachers": {
    "advisor": ["advisor-message-id"],
    "tutor-id": ["student-message-id", "teacher-message-id"]
  },
  "assets": ["/files/submissions/capture-id.png"],
  "discussions": {
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef": [
      {
        "question": "现场原问题",
        "answers": [{"speaker": "课堂角色", "text": "现场原答复"}]
      }
    ]
  }
}
```

允许的 PDF 以已登记原件摘要校对，另生成物理页预览。归课前的班主任原消息仍指向同一原件。归档课程可以在列表中折叠、展开并回看。浏览器临时调整教具、目录查询和播放器进度，与隔离源数据无关。四科原创讲义的 TeX 源码位于本目录，分别用 XeLaTeX 编译 `probability.tex`、`micro.tex`、`ode.tex` 和 `accounting.tex`。

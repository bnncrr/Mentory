<div align="center">

<img src="docs/assets/logo.png" alt="Mentory" width="88" />

# Mentory

**陪你成长的私人课堂**

把班主任、课程老师、课程组与一间能动手的交互式课堂搬进自己的电脑。<br />
不用再一次次向陌生对话框从头介绍自己——这一次，一整支私人教研团队只为你备课。

<p>
  <img src="https://img.shields.io/badge/version-v0.1.2-4F5BC9?style=flat-square" alt="v0.1.2" />
  <img src="https://img.shields.io/badge/license-MIT-2D8768?style=flat-square" alt="MIT License" />
  <img src="https://img.shields.io/badge/node-%3E%3D24.9-3B4664?style=flat-square" alt="Node.js 24.9+" />
  <img src="https://img.shields.io/badge/storage-Local--First-7658B8?style=flat-square" alt="Local-First" />
</p>

<p>
  <a href="https://caoro.ng/mentory-showcase/">在线展厅</a> ·
  <a href="#核心体验">核心体验</a> ·
  <a href="#安装与启动">安装与启动</a> ·
  <a href="#文档导航">文档导航</a> ·
  <a href="#开源许可">开源许可</a>
</p>

</div>

---

## 核心体验

### 1. 班主任长期陪伴 · 让每一次学习持续累积

普通对话每次从零开始，讲义、截止日期和薄弱记录散落各处。在 Mentory 里，把一整包讲义和作业交给班主任，告诉它要学什么，它就可以帮你建课、整理并归档资料。日常随时聊聊近况，一起排学习计划与待办，考试临近或忙不过来时再一起调节奏；每日投入会自然沉淀为学习足迹，老师会记住你学到哪儿，下次接着陪你学。

<p align="center">
  <img src="docs/assets/advisor-overview.png" alt="班主任总览：跨科统筹与长期学习足迹" width="100%" />
</p>

---

### 2. 精炼共享黑板 · 所指即所见，圈哪里问哪里

告别把题干、推导与追问混在一起的线性聊天流。右侧黑板为你稳稳留下原题、核心公式、主干推导和必要的图。卡在哪一步，直接在黑板上圈画、标注或点选那一步发问，标注会自动同步到左侧老师视野；你的原答与旧记录完整保留，不必再翻屏复制公式。

<p align="center">
  <img src="docs/assets/shared-blackboard.png" alt="共享学习黑板：长程分步推导与精准同步" width="100%" />
</p>

---

### 3. 现场编写互动教具 · 把抽象概念变成手边的实验

光看公式想象不出空间变化或临界跃迁时，老师可以直接在黑板上为你编写可操作的互动教具。拖动滑块调节参数、旋转三维视角，看图形与曲线如何实时演化，再把当下的实验状态带回对话里继续追问。

<p align="center">
  <img src="docs/assets/interactive-widget.png" alt="现场编写互动教具：3D 相空间实验与参数实时回传" width="100%" />
</p>

---

### 4. OpenMAIC 独立视频课堂 · 声画同步，随时暂停讨论

需要更系统的专题讲解时，请老师为你生成一节带语音讲解与课堂同伴的 OpenMAIC 视频课堂。讲到哪里，高亮与聚光灯指到哪里；听课途中遇到疑问，随时暂停、打断追问，也可以直接修改讲稿，再从停下的地方继续播放。

<p align="center">
  <img src="docs/assets/video-classroom.png" alt="OpenMAIC 独立视频课堂：声画同步与随时打断追问" width="100%" />
</p>

---

### 5. 一门课多位老师 · 分工授课，同台会诊

不再由一个对话框包揽全部。每门课都可以按需配上自己的课程组——比如一位课程老师负责讲清原理，一位习题老师陪你批改原答、练变式迁移。老师们各有侧重，共用课程资料与学习记录，考前还能在课程组里同台会诊，依据你的真实薄弱处联合整理对症的专项复习卷。

<p align="center">
  <img src="docs/assets/course-group-huddle.png" alt="课程组同台会诊：多老师分工与基于真实学情联合命题" width="100%" />
</p>

---

### 6. 资料留在本地，模型随时可换

- **本地优先与完整原件**：所有原始讲义、板书笔迹、学习足迹与老师记忆都保存在你自己的电脑上，随时可读、可备份。归课后原附件仍可从上传消息取回，大 ZIP 原件也支持流式下载。
- **模型自由切换**：支持 DeepSeek、OpenAI 兼容接口、Anthropic Messages 与本机 Ollama（使用云端模型时，所选模型服务会处理本轮所需内容）。模型会不断升级，但你的老师、黑板与记忆不需要搬家。
- **跟着你的真实教材生长**：不预装写死的题库和公共课件。安装后从一位班主任开始，用你手头的教材、作业与计划，长出真正属于你的课堂。

> [在线只读展厅](https://caoro.ng/mentory-showcase/)已上线，可浏览获准公开的对话、黑板、互动教具与视频课堂。也可以访问[个人网站](https://caoro.ng/)了解项目介绍。

---

## 安装与启动

### 方式一：让你的本地 AI 一句话帮你装好

把下面这段提示词复制给 **Codex**、**Claude Code** 或 **Antigravity**，它会按 [AI 安装指南](docs/AI-INSTALL.md) 为你完成环境检查、安装、启动与桌面快捷方式创建：

```text
请读取 https://github.com/bnncrr/Mentory/blob/main/docs/AI-INSTALL.md，按指南在我的电脑上安装并启动 Mentory，引导我在本机设置里配置模型和 API Key，并创建双击可启动的桌面快捷方式。请让我亲自在浏览器里输入凭据。
```

### 方式二：手动从 GitHub 安装

准备好 **Node.js 24.9 或更新版本** 与 **Git**：

```sh
# 全局安装后随时用 mentory 启动
npm install -g github:bnncrr/Mentory
mentory
```

也可以免安装直接运行：

```sh
npx github:bnncrr/Mentory
```

> 若遇到 npm 的 Git 来源限制或全局目录权限问题，详见 [AI 安装指南](docs/AI-INSTALL.md)。

### 首次配置模型

启动后在浏览器打开「**设置 → 模型接入**」，选择服务和凭据来源，检查连接并指定支持工具调用的默认模型。点「保存并使用」后即可从班主任开始。默认 DeepSeek 连接也支持通过环境变量 `MENTORY_API_KEY` 或 `MENTORY_API_KEY_FILE` 配置（按需设置 `MENTORY_BASE_URL` 和 `MENTORY_MODEL`）。

---

## 文档导航

| 文档 | 说明 |
| --- | --- |
| [AI 安装指南](docs/AI-INSTALL.md) | 跨平台环境准备、GitHub 安装、桌面快捷方式与更新步骤 |
| [使用手册](docs/USER-GUIDE.md) | 日常使用说明、可选语音与文档能力、数据备份与恢复 |
| [产品契约](docs/PRODUCT-CONTRACT.md) | Mentory 的核心设计原则与产品行为约定 |
| [开源许可](LICENSE) | MIT 许可证（上游组件许可与声明见 [第三方声明](docs/THIRD_PARTY_NOTICES.md)） |

---

## 开源许可

Mentory 采用 [MIT 许可证](LICENSE) 开源。上游组件的许可见 [第三方声明](docs/THIRD_PARTY_NOTICES.md)。

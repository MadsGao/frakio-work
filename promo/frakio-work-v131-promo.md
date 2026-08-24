# Frakio Work v1.3：我把四个 AI 内核塞进了一个工作台

过去一年我同时用着好几个 AI 工具：Hermes 管我的 Agent 团队，Pi 和 Codex 偶尔拿来写代码，Claude 处理长文档。每个工具都有自己的登录、自己的配置、自己的对话历史。

结果是什么？我在 Hermes 里跟团队聊完方案，切到 Codex 里重写一遍需求；在 Pi 里试了个点子，回到 Hermes 又要重新交代背景。工具越多，上下文切得越碎。

最烦的是配置。同一个模型密钥，每个工具都要填一遍；模型升级了，挨个工具去改。我在这些工具之间浪费的时间，比用它们省下来的还多。

所以我自己做了一个。

## 它是什么

Frakio Work，多运行时多 Agent 协作工作台，目前 v1.3.1，MIT 开源。

说人话就是：**把 Hermes、Pi、Codex、Claude Code 这些 AI 内核放进同一个工作台，让一支 Agent 团队在一个会话窗口里协作干活。**

后端由统一的 Runtime Host 管理所有执行链路，前端我缝合了几家产品的交互思路——Codex 的动态侧边栏、Arc 的工作区概念，加上我自己对多 Agent 协作的理解。

至于界面，标准很简单：每天要用 8 小时的东西，不能丑。

## 为什么值得试

### 多运行时：不用再切客户端了

这是 v1.3 最核心的变化。

以前 @ 一个 Agent，它只能用 Hermes 跑。现在 Hermes、Pi、Codex、Claude Code 都通过统一适配层接入，Agent 可以绑定不同的执行内核，同一段对话甚至能在不同 Runtime 之间接力。

比如我的技术总监 Victor 绑定 Claude Code 处理长代码任务，我的营销总监 Kai 用 Hermes 跑内容流程。他们在一个会话里协作，我不用开四个客户端。

### @ 召唤：不是切换，是协作

你在对话里输入 **@**，随时把另一个 Agent 叫进来。不是切窗口，是让它进入同一段对话，看到全部上下文，接着聊。

我经常这么用：跟 Kai 聊一篇博客选题，聊到一半觉得需要 Nora 从电商角度看一眼执行空间——@Nora，她直接进来接上。不用重新交代背景。

Agent 之间最高支持 64 次互相 @ 的自主沟通，页面刷新、切换窗口都不会中断。

### 工作区：一个空间管一件事

一个工作区归跨境电商独立站，一个管博客内容，一个做 AI 工作流实验，一个放日常杂谈。名字、图标、主题色都能自定义，对话完全隔离。

把所有零散对话收进工作区之后，我终于知道上次聊到哪里了。

### 模型配置：一次配好，全家共享

模型 Provider 和密钥配置一次，所有 Agent 都能选。新 Agent 建好直接选模型，不用从头配一遍。Agent 配置做成了名片式，头像、角色、默认模型、运行内核一张卡片看完。

### 资料库（Beta）：Agent 的公共工作底稿

多 Agent 真正协作不能只靠聊天上下文。资料库连接本地 Obsidian 仓库，Agent 按仓库里的规则索引和项目文件工作，不用把上下文硬塞进提示词。

我的创世神 AI 团队整个知识库就在 Obsidian 里，Agent 直接读规则文档、项目阶段文件、复盘记录。这个功能还在 Beta，但已经在支撑我的日常。

### Chat / Work 两种模式

Chat 是日常的多 Agent 协作；Work 会创建持久的协作工作流，由协调 Agent 发布带依赖关系的执行计划，支持阻塞升级、成果回传、中途调整和取消。

## 还没做好的

老实说，还有不少。

资料库是 Beta，规则索引的边界还在打磨。macOS 桌面包没有 Apple 签名，第一次打开可能要右键"打开"或跑一行 xattr 命令。Windows 包没做代码签名，SmartScreen 会提示。Windows 桌面版暂停发布，Windows 用户走自托管 Web。

## 怎么装

**macOS 桌面版（推荐）**：GitHub Releases 下载 DMG，Apple Silicon 选 arm64，Intel 选 x64。未签名，首次打开提示时按住 Control 点击应用选择"打开"。

**自托管 Web**：Windows x64 / Linux x64 一行命令安装，内置 Node、Python、Hermes Runtime 和 Bridge，不用预装任何环境。装完访问 `http://127.0.0.1:8787`。

**Linux** 也可以用 Docker 镜像。

GitHub 仓库：https://github.com/MadsGao/frakio-work
作者博客：https://madsgogo.life
QQ 交流群：https://qm.qq.com/q/EMhcKWipnW

## 最后

Frakio Work 是我每天在用的工具，从 v0.1 到现在 v1.3，一步步打磨成现在这样。如果你也在同时用几个 AI Agent，或者受够了在客户端之间切来切去，可以试试。

遇到问题或者有想法，GitHub issue、QQ 群、博客留言都行。微信也能找到我：MadsGao。

---

*版本：v1.3.1 | 协议：MIT | 作者：MadsGao*

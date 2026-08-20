<div align="center">

<img src="docs/assets/readme/72e3a0fe-eb3d-485a-9c5c-6456e4ed25a6.png" alt="Frakio Work Logo" width="100">

<h1>Frakio Work</h1>

<p>
  <a href="https://madsgogo.com">🌱 作者主页</a>
  ·
  <a href="https://madsgogo.life">📚 博客</a>
  ·
  <a href="https://qm.qq.com/q/EMhcKWipnW">💬 QQ交流群</a>
  ·
  <a href="README.md">🇨🇳 中文</a>
  ·
  <a href="README.en.md">🇺🇸 English</a>
</p>

</div>

## 核心理念

Frakio Work 是一个多 harness 的协同工作台。你可以打造一支拥有各自性格的 Agent 团队，让它们在一个会话窗口中自然协作，并拥有长期进化型记忆，为 OPC 模式提供支撑。

Frakio Work 的核心理念是缝合。感谢以下开源项目提供的参考，排名不分先后：Hermes Agent、Hermes Studio、Pi、Codex、Craft Agent、Cindy、QM、SuperConductor、Orca。

![Frakio Work 工作台总览](docs/assets/readme/workbench-overview.png)

## 沟通群

<img src="docs/assets/readme/qrcode_1784508398505.jpg" alt="Frakio Work 沟通群" width="200">

## 快速安装

macOS 桌面版可以从 [GitHub Releases](https://github.com/MadsGao/frakio-work/releases) 下载。Apple Silicon 下载 `arm64`，Intel Mac 下载 `x64`。当前安装包尚未经 Apple 签名与公证；如果 macOS 阻止首次打开，请在 Finder 中按住 Control 点击应用并选择“打开”。也可以在安装后执行：

```bash
xattr -dr com.apple.quarantine "/Applications/Frakio Work.app"
```

桌面版包含 Web UI、本地 API 和随包准备的 Runtime 文件，不需要手动运行 `npm run dev`。后续有新版本时，可以在应用设置页检查 GitHub Releases，并打开对应架构的下载页。

### 自托管 Web UI

Web UI 与桌面版使用同一套工作台。原生自托管包内置 Node、Python、Hermes Runtime 和 Bridge，不需要预装 Node、Python 或 Hermes Agent。当前提供 Windows x64 与 Linux x64 包；macOS 请使用桌面版 DMG。

Linux x64：

```bash
curl -fsSL https://raw.githubusercontent.com/MadsGao/frakio-work/main/scripts/install.sh | sh
```

Windows PowerShell：

```powershell
irm https://raw.githubusercontent.com/MadsGao/frakio-work/main/scripts/install.ps1 | iex
```

安装完成后，服务会自动启动并只显示一次管理员密码。本机访问 `http://127.0.0.1:8787`，同一可信局域网内的设备可以使用主机局域网地址登录。可信局域网 HTTP 适合私有网络；如需公网访问，请自行通过 HTTPS 反向代理接入。服务管理命令为 `frakio-work start`、`stop`、`restart`、`status`、`logs`、`update`、`rollback` 和 `password reset`。

Linux x64 还可以使用同一项目发布的 Docker 镜像：

```bash
docker run -d --name frakio-work \
  -p 8787:8787 \
  -v frakio-work-data:/data \
  -v "$PWD:/workspace" \
  ghcr.io/madsgao/frakio-work:latest
```

### 从源码开发

源码开发需要 Node.js 24、npm、Git 和 uv：

```bash
git clone https://github.com/MadsGao/frakio-work.git
cd frakio-work
npm ci
npm run runtime:build
npm run dev
```

开发模式的 Web UI 位于 `http://127.0.0.1:5173`，API 位于 `http://127.0.0.1:8787`。用户数据、密钥、日志、Runtime 和备份统一保存在 `~/.frakio-work`，不会写入源码仓库。


---

## 功能特性

### 对话中自然协作

在对话中，可以用自然语言与任何一个 Agent 沟通，就像在聊天工具的群聊中一样。Agent 之间支持最高 64 次互相 @ 的自主沟通，次数可在设置中调整。

![多 Agent 自然协作](docs/assets/readme/natural-agent-collaboration.png)

#### 对话跟随模式切换

![对话跟随模式](docs/assets/readme/conversation-follow-mode.png)

对话顶部可设置当前对话的多 Agent 模式：

1. 默认跟随：未 @ 其他 Agent 时，下一次回复由全局默认 Agent 完成；全局默认 Agent 可在 Agent 配置中心设置。
2. 对话跟随：@ 某个 Agent 后，后续对话由该 Agent 接管回复。
3. 转为项目：当这次对话需要形成项目时，可将它转为项目并自动加入当前工作区的项目区。
4. 资料库（Beta）：连接本地 Obsidian 仓库，调用对应资料库的规则索引，实现多 Agent 深度协作。

#### 对话快速索引

![对话快速索引](docs/assets/readme/conversation-quick-index.png)

对话中提供快速跳转索引，适合消息较多时快速定位内容。

## 设置优化

### 快捷的 Agent 配置中心

![Agent 配置中心](docs/assets/readme/agent-configuration-center.png)

1. 将零散的 Agent 配置集中为卡片，便于管理。
2. 可自定义 Agent 头像。
3. 可设置全局默认 Agent，在未指定 Agent 时作为默认回复 Agent。
4. 可设置 Agent 默认模型，在未指定模型时自动使用。

### 模型配置

![模型配置](docs/assets/readme/model-configuration.png)

模型只需配置一次，多个 Agent 可以共同使用，避免为每个 Agent 重复配置相同的模型。

### 监控美化

![监控面板](docs/assets/readme/monitoring-dashboard.png)

监控页提供可视化面板，参考 CC Switch Token 监控面板的呈现方式。

### 个人资料

![个人资料](docs/assets/readme/personal-profile.png)

个人资料页汇总 AI 使用数据，也支持自定义对话头像；该头像会出现在欢迎页和对话中。

### LLM Wiki 资料库（Beta）

![LLM Wiki 资料库](docs/assets/readme/llm-wiki-vault.png)

资料库让 Agent 的工作文件在本地持续协作，减少对单次上下文和跨会话猜测的依赖。你可以切换不同资料库，并引用其中的规则索引来服务不同项目。

### 多工作区

![多工作区](docs/assets/readme/multi-workspaces.png)

可按项目开发、自媒体运营、日常对话或独立站运营等场景划分工作区。每个工作区都能设置名称、图标和颜色主题；颜色支持单色或最多三色渐变，并可调整亮度和噪声。

## 结尾

以上是 Frakio Work 当前的主要功能和优化方向。遇到问题可添加作者微信 `MadsGao`，一起讨论后续改进。

## 许可证

Frakio Work 自 1.4.0 起采用 [Frakio Work Community License](./LICENSE)。未修改源码的官方版本可直接商用；基于源码修改后进行分发、销售或托管服务，需要先取得商业许可。未修改版本可保留 Frakio Work 名称和 Logo；改造版不得改用或冒充官方品牌。商业授权请联系 `madsgaocc@gmail.com`。

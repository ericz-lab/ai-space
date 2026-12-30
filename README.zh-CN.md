<div align="center">

<img src="docs/logo.png" alt="ai-space 标志" width="140">

<h1>ai-space<br/><sub>自托管的 AI 之家：agent、app 和它们的数据都在这里。</sub></h1>

<p>
  <a href="#-快速开始">快速开始</a> ·
  <a href="#-核心特性">特性</a> ·
  <a href="#%EF%B8%8F-架构">架构</a> ·
  <a href="#-文档">文档</a> ·
  <a href="docs/roadmap.md">路线图</a>
</p>

<p>
  <img alt="status: early stage" src="https://img.shields.io/badge/status-early_stage-orange">
  <img alt="runtime: Bun" src="https://img.shields.io/badge/runtime-Bun-black?logo=bun">
  <img alt="language: TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white">
  <img alt="self-hosted" src="https://img.shields.io/badge/self--hosted-one_server-2ea44f">
  <img alt="agents: Claude Code and Codex" src="https://img.shields.io/badge/agents-Claude_Code_·_Codex-d97757">
</p>

<p><a href="README.md">English</a> | 中文</p>

</div>

---

**ai-space 把一台服务器变成 AI 长期运行的家。** 你的 agent、它们工作所在的 app，以及两者产生的数据，都放进同一个系统、通过同一个 web 面板使用，而不是散落在十几个互不相识的工具里。

你通过三样东西使用它：

- 🧩 **Apps** 承载结构化的信息和工作场景，同时为 AI 提供持续的上下文。
- 🤖 **Agents** 负责理解和处理复杂、非结构化的需求，并执行具体任务。
- 📊 **Widgets** 把重要的状态和结果直观地呈现出来，随时可见。

在底层，核心为每个 app 提供一个 AI 系统运行所需、又没人想重复造的能力：定时与事件驱动任务、通知、带用量账本的模型调用、存储、每日备份，以及多台机器共用一个面板。

> [!NOTE]
> ai-space 还在早期阶段。下面列出的服务都已可用；app 契约和 API 仍可能变化。见[状态](#-状态)。

## ✨ 实际用起来是什么样

| 你想要…… | ai-space 怎么做 |
| --- | --- |
| 一个看板，统计每台机器上 Claude Code 花了多少 | 默认应用 [ai-usage](https://github.com/ericz-lab/ai-usage)，以 widget 显示在面板上 |
| 一个每天早上自动运行、发现情况就在 Telegram 上提醒你的 agent | 在 app 的 `space.yaml` 里声明一个 `agent` 目标的 `cron` 任务，再加一次 `POST /api/notify` |
| 一个 app 在另一个 app 变化时做出反应 | 一个 app 发布事件，另一个把它当作任务触发器或 http 投递来消费 |
| 在手机上向任意 app 的 agent 提问 | 手机上面板里的聊天：扫一次码就能用，不用账号，也不用域名（[远程访问](docs/remote.md)） |
| 不写胶水代码就搭一个新 app | 交给你的 coding agent；共享 skill [`space-app`](skills/space-app/SKILL.md) 按 [app 规范](docs/app-spec.md) 生成骨架 |

## 🌟 核心特性

- 🏠 **一切归你。** 一台服务器、一个目录（`~/.ai-space`）、普通文件和 SQLite。数据只会发往你配置的模型运行时、存储桶和聊天软件。
- 🤖 **用你已经在用的 agent。** Agent 以 [Claude Code](https://claude.com/claude-code) 或 Codex 会话运行，带着它们的 skills、MCP 工具和记忆；Anthropic API、DeepSeek Harness 和 Antigravity CLI（`agy`，用于对话和 agent 任务）也可作为运行时。→ [runtimes](docs/runtimes.md)
- 🗓️ **调度器。** `at` / `every` / `cron` 时间表和事件触发，`http`、`command`、`agent` 三种目标。→ [scheduler](docs/scheduler.md)
- 🔌 **总线。** App 之间的事件与调用，至少一次投递，带目录和历史。→ [events](docs/events.md)
- 🔔 **通知。** 一次调用即可发到 Telegram、Discord、Slack、飞书、钉钉、企业微信、Bark、ntfy 或 webhook；有队列、限速、重试，并汇总到面板的收件箱。→ [notify](docs/notify.md)
- 🧠 **模型调用。** 所有 app 共用一个 `POST /api/model/run`，有并发上限，token 按 app、用途和模型记账。→ [model](docs/model.md)
- 🎙️ **语音。** 转写、合成和实时听写共用一个 `/api/speech/*`，可用自建供应者或 API，带回退、按 app 的仅本地开关，并按秒和字数记账。→ [speech](docs/speech.md)
- 💬 **对话。** 带图片附件的会话线程，以及可嵌入 app 页面的聊天组件。→ [chat](docs/chat.md)
- 💾 **存储与备份。** 每个 app 一个 SQLite 或 PostgreSQL 数据库加一个对象存储；每日快照到任意 S3 桶，每周校验，可恢复。→ [storage](docs/storage.md) · [backup](docs/backup.md)
- 🛠️ **服务托管。** ai-space 可以把每个 app 的服务作为 systemd 用户单元（macOS 上是 LaunchAgent）运行，并与 manifest 保持一致。→ [supervision](docs/supervision.md)
- 🖥️ **面板。** 与 agent 的对话、app 和看板都在一个页面里，带搜索、任务历史和收件箱，支持中英文；原来的 App 启动器在 `/classic`；统计每个 app 和 agent 的打开次数与使用时长。→ [shell](docs/unified-shell.md) · [经典面板](docs/panel.md) · [usage](docs/usage.md)
- 💻 **桌面应用。** Mac、Windows 和 Linux 共用一个客户端：窗口里就是 web 面板，上方一栏用来切换 Space 和 app 标签页；还有托盘或菜单栏图标、收件箱通知、可在任何应用上方打开的快速对话、在任何应用里语音输入，以及悬浮球；首次启动时直接打开本机的 AI Space，不用选择；本机没有时，点一个按钮就会安装应用自带的服务端，只显示一个进度条（之后在设置里启动、停止、更新和卸载）；也可以从一个链接改为连接别的电脑上的 AI Space。→ [桌面客户端](docs/electron-desktop.md)
- 🗣️ **Live Desk**（默认关闭）。和一个实时语音模型对话：它看着这台电脑的屏幕，开口回答，并把屏幕上的任务交给第二个模型 Operator，由它在你继续说话时一步一步操作应用；不可撤销的操作前先问你，随时可以打断。支持 macOS 和 Linux。→ [Live Desk](docs/livedesk.md)
- 📱 **在哪里都能打开。** 手机、平板和别的电脑扫一次码或打开一次链接，经你允许后就能进入这个 Space：不用账号，不用域名，不开端口，内容端到端加密。→ [远程访问](docs/remote.md)
- 🌐 **Peers。** 多台机器共用一个面板。→ [peers](docs/peers.md)
- ⌨️ **Web 终端**（默认关闭），以及覆盖全部 API 能力的 **`space` 命令行**；在终端里只输入 `space`，就在当前目录和编程 agent 对话，面板和手机上是同一个对话。→ [terminal](docs/terminal.md) · [cli](docs/cli.md)

## 🚀 快速开始

在你自己的电脑上（Mac、Windows 或 Linux），从[最新发布版](https://github.com/ericz-lab/ai-space/releases/latest)下载 **AI Space Desktop**：它自带服务端，首次启动时把它装到这台电脑上并连接（[桌面客户端](docs/electron-desktop.md#this-computers-space)）。

在服务器或无界面的机器上，用一条命令安装 **AI Space Server**，以将来拥有它的用户身份运行（不需要 sudo、git 或 Bun；装成该用户的后台服务，监听 `127.0.0.1:8700`；之后 `space upgrade` 安装下一个版本）：

```bash
curl -fsSL https://ai-space.me/install.sh | bash      # Linux（systemd）和 macOS
irm https://ai-space.me/install.ps1 | iex             # Windows，在 PowerShell 里
```

它下载发布版里适合这台机器的服务端归档（和 AI Space Desktop 自带的是同一个），按发布版的校验和核对后安装（[一条命令安装](docs/release.md#one-command-install)）。然后用 `space setup` 添加可选扩展。

从源码安装用于开发和 `git push` 部署的机器，推荐的方式是**让 coding agent 来装**。它按一份写好的流程执行，遇到浏览器登录会停下来，告诉你该点什么。

```text
# 在你笔记本上的 checkout 里，用 Claude Code 或 Codex：
> 按 docs/install-by-agent.md 把 ai-space 装到 <host> 上

# 或者直接在服务器上：
git clone <本仓库> ~/.ai-space/core && cd ~/.ai-space/core
claude   # 然后说："在这台机器上安装 ai-space"
```

流程：[docs/install-by-agent.md](docs/install-by-agent.md)。参考：[docs/install.md](docs/install.md)。

<details>
<summary><b>手工安装</b>（用户级 systemd，不需要 sudo）</summary>
<br/>

目标机器上装好 Bun（在 `~/.bun` 下）之后：

```bash
ssh <host> "git init --bare ~/.ai-space/repos/ai-space.git"
scp deploy/post-receive <host>:~/.ai-space/repos/ai-space.git/hooks/post-receive && ssh <host> chmod +x ~/.ai-space/repos/ai-space.git/hooks/post-receive
git remote add <host> <host>:~/.ai-space/repos/ai-space.git
git push <host> main      # 检出到 ~/.ai-space/core，运行 deploy/install.sh，重启单元
```

`deploy/install.sh` 把 `deploy/ai-space.service` 装进 `~/.config/systemd/user/`，开启 linger，重启服务（在 Mac 上改为写一个 LaunchAgent；两者都由 `space service` 管理）。日志：`space logs space -f`。

然后在 `~/.ai-space/core` 里运行 `bun run setup`。它先做基础配置：检查基础安装需要的工具（bun 和一个已登录的 AI 运行时；git 可选，只有从源码安装 app、`space app new` 和 Fix Engineer 需要它），询问核心配置项，并选择由谁运行各 app 的服务。之后再提供可选扩展，每一项也可以以后单独运行：`space setup github`、`ingress`（经隧道使用你自己的域名，会打印 Cloudflare 的 `cf` 命令）、`backup`、`notifications`、`peers`。

</details>

### 运行前提

必须有两样：

| # | 是什么 | 为什么 |
| --- | --- | --- |
| 1 | **一个 coding agent**（[Claude Code](https://claude.com/claude-code)、Codex 等）及其登录 | 它安装 ai-space，面板里的 agent 以它运行，你也用它构建 app |
| 2 | **一台运行它的电脑**：你自己的 Mac、Windows 或 Linux 电脑，用 AI Space Desktop；或一台常开的机器（带 systemd 的 Linux、Mac 或 Windows），用 Server | 在服务器上，1 核 2G 加 swap 能跑核心；多个 app 同时运行时 2 核 4G 更从容（每个 agent 会话约 150 MB） |

只有这两样，基础安装就已完成：面板在回环地址上，就在那台电脑上打开。新建的 app 是本地 git 仓库。

想在手机或别的电脑上打开它，在哪里都行：用面板的**设置 › 连接设备**，或在没有屏幕的服务器上运行：

```bash
space remote pair
```

它会显示一个二维码和一个链接，你允许后设备就能进来。不用账号，也不用域名；在你打开之前它一直是关的。Windows 上的 Server、从源码安装的 app、webhook 和远程桌面暂时不走这条路。→ [远程访问](docs/remote.md)

其余的按需添加，每项用 `space setup <名称>`：

| 扩展 | 需要什么 | 带来什么 |
| --- | --- | --- |
| `ingress` | 一个域名和 Cloudflare 账号（免费套餐），或其他带访问控制的隧道 | 面板和每个 app 都有你自己域名下的主机名，前面有登录，不开端口 |
| `github` | GitHub CLI（`gh`），已登录 | 每个新 app 在你的账号下建仓库；agent 一次登录即可推送 |
| `backup` | 一个 S3 兼容存储桶（Cloudflare R2 免费 10 GB）或挂载的目录 | 每个 app 每日快照、每周校验、可恢复 |
| `notifications` | 一个聊天机器人或 webhook | 任务失败和 app 消息发到你的聊天里 |
| `peers` | 第二台机器 | 一个面板管理两台 |

## 🏗️ 架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture.dark.svg">
  <img alt="ai-space 架构：客户端、AI Space Server（app、共享服务、agent 运行时与工作区）、peers 和可选扩展" src="docs/images/architecture.light.svg">
</picture>

- **客户端。** 任意浏览器里的 web 面板、Mac / Linux / Windows 上的 AI Space Desktop、移动端 app、`space` CLI，以及用共享 skills 开发 app 的编程 agent。它们都通过同一个 Space API 访问 Space。
- **AI Space Server。** 每台机器一个 Space。在桌面电脑上，它由 AI Space Desktop 自带并安装；在服务器或无界面的机器上，用一条命令从发布版的服务端归档安装（`curl -fsSL https://ai-space.me/install.sh | bash`），开发和 git-push 部署则从源码安装（`deploy/install.sh`）。Space 服务（Bun）提供 Space API 和面板，处理登录，维护 app 注册表，为 app 分配主机名，并运行 package gateway。
- **App。** 来自 app 目录的签名包，或在 `app-src` 和 App Studio 里构建的源码 app。每个 app 可以带一个服务、widget、agent、任务和桌宠，并调用共享服务而不是各自造轮子：调度、总线、通知、对话、语音、存储、备份、服务托管、快捷指令、模型、终端和随手改。
- **Agent 运行时。** Agent 运行和模型调用交给 Claude Code、Codex、DeepSeek Harness、Antigravity CLI（`agy`，用于对话和 agent 任务）或 Anthropic API，按四个能力档位选择。
- **工作区。** Space 拥有的一切都以普通文件和 SQLite 存在 `~/.ai-space` 里。
- **Peers。** 一个 hub Space 用一个面板管理多台机器，把调用、模型运行和终端转发给各个 peer；每个 peer 保留自己的工作区。
- **可选扩展。** `space setup ingress`、`backup`、`notifications`、`github`、`peers` 按需加上带登录的主机名、存储桶快照、聊天通知、代码仓库和多机互联。

这张图用白板 app（一个 ai-space app）绘制并导出为 SVG；要修改，先改白板再重新导出。

## 📁 你的数据

ai-space 在一台机器上拥有的一切都放在一个目录里，默认 `~/.ai-space`（用 `SPACE_HOME` 覆盖）。没有锁定：都是普通文件和 SQLite，不运行 ai-space 也能读，并且每天备份。

```
~/.ai-space/
├── core/    ai-space 本身（本仓库），用 deploy/ 部署时放在这里
├── apps/    一个 app 一个目录；任何带 space.yaml 的 app 自动进入调度
├── data/    运行时状态（SQLite）和每个 app 的数据目录
├── logs/
└── .env     ai-space 配置，以及 app manifest 通过 ${VAR} 引用的密钥
```

`bun run init` 创建这个目录。新工作区装好即可用：它的 `.env` 打开目录应用所用的安装包网关，`runtimes.yaml` 列出本机找到的智能体 CLI，不克隆任何应用（[docs/install.md](docs/install.md#a-new-workspace)）。之前建的工作区保留它的默认应用：每个都是一个公开仓库，克隆到 `apps/` 后由它自己的安装脚本启动（目前是 [ai-usage](https://github.com/ericz-lab/ai-usage)）；在 `.env` 里设 `SPACE_DEFAULT_APPS=none` 跳过，给一串克隆地址则替换这个列表。

更多应用来自**应用目录**（[ai-space-apps](https://github.com/ericz-lab/ai-space-apps)）：面板里的「应用商店」，或 `space app install <名字>`。默认装的是签名的安装包，不克隆、不下载依赖、不运行脚本；加 `--source` 则把源码克隆到 `app-src/<名字>`，在本机构建，之后可以自己改。详见 [docs/app-catalog.md](docs/app-catalog.md)。

## ⌨️ 使用

日常入口是面板。脚本、任务和 SSH 场景下，`PATH` 上有一个 `space` 命令：

```bash
space                                 # 在终端里：在当前目录和 Developer 对话
space status                          # 健康、服务、任务、备份、模型负载、peers
space app ls                          # 工作区里的所有 app
space task run <app>/<task> --wait    # 立即运行一个任务并等待结果
space logs <app> -f                   # 跟踪某个 app 的日志
space model usage                     # 按 app 和模型统计 token
space usage --window 7d               # 按 app 和 agent 统计打开次数和使用时长
space notify test default             # 测试通知渠道
space backup ls                       # 每个 app 数据的快照
```

默认表格输出，`--json` 给脚本用。`space <command> help` 列出子命令；设计见 [docs/cli.md](docs/cli.md)。

## 🔒 安全

一个有 shell 权限的 AI 系统需要清晰的边界。简要来说：

- **不开端口。** Space 只向外连接：连到一个读不了内容的中转服务器，或在你自己的域名上走 Cloudflare Tunnel；从不监听公网接口。→ [远程访问](docs/remote.md) · [ingress](docs/ingress.md)
- **只有你允许的设备。** 经中转服务器来的每个请求，都必须来自你在这台机器上允许过的设备，随时可以移除。
- **域名前面有登录。** Cloudflare Access 保护面板和每个 app 的主机名。没有它时，让面板只留在回环地址上，或者开启内置登录（`SPACE_AUTH=builtin`，`space auth init`），它保护面板和 Space API；app 的主机名目前仍需要 Access。→ [auth](docs/auth.md)
- **App 用令牌。** 每个 app 用自己的令牌调用 Space API；来自其他站点页面、不带令牌的写请求一律拒绝。→ [面板信任边界](docs/panel.md#trust-boundary)
- **Web 终端默认关闭。** 开启后使用一次性票据、同源检查、可选口令、空闲超时、会话数上限，每个会话一条审计记录。→ [terminal](docs/terminal.md)
- **Agent 以你的账号行事。** 它们以你的用户身份、用你的 coding agent 登录运行。模型调用有并发上限并记入账本，成本始终可见。

## 🤔 为什么是 ai-space

服务器上的 coding agent 本身已经能做很多事。它缺的是一个能持续运转的地方：按时唤醒它、记住它做过什么、把它的结果交给另一个程序、在要紧时通知你。ai-space 就是这个地方。它不是工作流编排器，也不是聊天前端，而是你已经在用的 agent 和你用它们搭出来的小 app 之间的共享层。

<details>
<summary><b>与其他工具对比</b></summary>
<br/>

| | ai-space | 服务器上直接跑 agent | 工作流编排工具 | 聊天前端 |
| --- | --- | --- | --- | --- |
| Agent | 带自身工具的 Claude Code / Codex 会话 | 同左 | 多为流程里的模型 API 调用 | 多为模型 API 调用 |
| 定时与事件 | 内置，按 app 声明 | 手写 cron | 内置 | 不一定 |
| 有自己界面和数据的 app | 有，通过 `space.yaml` | 临时拼凑 | 不一定 | 不一定 |
| 通知、备份、用量账本 | 共享服务 | 自己动手 | 部分 | 部分 |
| 运行在哪 | 你的服务器，普通文件 | 你的服务器 | 自托管或云端 | 自托管或云端 |

如果你主要想要拖拽式流水线，或基于模型 API 的多人聊天界面，专门的工具会更合适。当干活的是 agent、而你希望它们一直运转下去时，ai-space 正合适。

</details>

## 📈 状态

已就位：调度器（时间表和事件触发）、总线、存储（数据库和对象存储交接）、备份、通知与收件箱、带用量账本的模型调用、带图片和可嵌入组件的对话、面板、peers、web 终端、`space` 命令行、服务托管和交互式 `setup`。

后续工作，大致按顺序：

- [ ] **资源上限**：受托管应用的 unit 里的资源上限。
- [ ] **定时 agent 任务上的 skills 与记忆**：对话轮次已经挂载 manifest 里的 `memory:` 并列出 `skills:`，定时 agent 任务两者都还没有。
- [ ] **托管 blob API**：在已经开通的对象存储之上加索引表、流式路由和预签名。
- [ ] **App 工具链**：`schema/space.schema.json`、`validate` 和 `/api/spec`。

分区状态表见 [docs/app-spec.md](docs/app-spec.md#implementation-status)。更长远的视角——对照操作系统给程序的东西，一个空间还欠它的 app 什么——见 [docs/roadmap.md](docs/roadmap.md)。

## 📚 文档

| 入门 | 构建 app | 运维一个空间 | 内部机制 |
| --- | --- | --- | --- |
| [让 agent 安装](docs/install-by-agent.md) | [App 规范](docs/app-spec.md) | [命令行](docs/cli.md) | [运行时](docs/runtimes.md) |
| [手工安装](docs/install.md) | [`space-app` skill](skills/space-app/SKILL.md) | [备份](docs/backup.md) | [路由](docs/router.md) |
| [Cloudflare](docs/cloudflare.md) | [调度器](docs/scheduler.md) | [服务托管](docs/supervision.md) | [入口](docs/ingress.md) |
| [机器](docs/machines.md) | [事件与调用](docs/events.md) | [Peers](docs/peers.md) | [时间字段](docs/time.md) |
| [应用目录](docs/app-catalog.md) | [存储](docs/storage.md) | [终端](docs/terminal.md) | [多语言](docs/i18n.md) |
| | [通知](docs/notify.md) · [模型](docs/model.md) · [语音](docs/speech.md) · [对话](docs/chat.md) | [面板](docs/panel.md) · [使用统计](docs/usage.md) | [路线图](docs/roadmap.md) |

全部文档按主题分组：[文档索引](docs/repository-map.md#docs)。

## 🧑‍💻 开发

```bash
bun install
bun run init           # 创建 ~/.ai-space（幂等）
bun run start          # 在 127.0.0.1:8700 启动 Space API 和面板
bun run dev            # 热重载，包括 web UI
bun run check          # 类型检查、lint、boundaries、boundary-casts、deadcode、测试
bun run hooks          # 每个 clone 一次：push 前自动运行检查
```

本地配置放在 `~/.ai-space/.env`（见 `.env.example`）；进程环境变量优先于它。贡献之前先读 [AGENTS.md](AGENTS.md)（工作方式、仓库地图、提交格式），Bun 约定见 [CLAUDE.md](CLAUDE.md)。

## 📄 许可

ai-space 以 [Sustainable Use License 1.0](LICENSE) 公开源码，版权属于 Nexia Global Limited。个人或非商业用途、以及公司自己内部的业务，可以免费运行和修改；出售它，或把它作为收费的产品或服务提供给别人，需要商业授权（[COMMERCIAL.md](COMMERCIAL.md)）。应用模板和 UI kit 是 MIT，第三方代码沿用各自的许可（[NOTICE.md](NOTICE.md)）。贡献代码见 [CONTRIBUTING.md](CONTRIBUTING.md)。

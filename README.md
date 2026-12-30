<div align="center">

<img src="docs/logo.png" alt="ai-space logo" width="140">

<h1>ai-space<br/><sub>A self-hosted home for your AI agents, apps and their data.</sub></h1>

<p>
  <a href="#-quickstart">Quickstart</a> ·
  <a href="#-key-features">Features</a> ·
  <a href="#%EF%B8%8F-architecture">Architecture</a> ·
  <a href="#-documentation">Docs</a> ·
  <a href="docs/roadmap.md">Roadmap</a>
</p>

<p>
  <img alt="status: early stage" src="https://img.shields.io/badge/status-early_stage-orange">
  <img alt="runtime: Bun" src="https://img.shields.io/badge/runtime-Bun-black?logo=bun">
  <img alt="language: TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white">
  <img alt="self-hosted" src="https://img.shields.io/badge/self--hosted-one_server-2ea44f">
  <img alt="agents: Claude Code and Codex" src="https://img.shields.io/badge/agents-Claude_Code_·_Codex-d97757">
</p>

<p>English | <a href="README.zh-CN.md">中文</a></p>

</div>

---

**ai-space turns one server into a long-running home for your AI.** Your agents, the apps they work in, and the data both produce live in one system behind one web panel, instead of in a dozen tools that do not know about each other.

You use it through three things:

- 🧩 **Apps** hold structured information and the scenarios you work in, and give the AI lasting context.
- 🤖 **Agents** take on complex, unstructured requests and carry out the work.
- 📊 **Widgets** keep the important state and results visible at a glance.

Underneath, the core gives every app what a running AI system needs and nobody wants to build twice: scheduled and event-driven tasks, notifications, model calls with a usage ledger, storage, daily backups, and one panel over several machines.

> [!NOTE]
> ai-space is at an early stage. The services listed below work today; the app contract and APIs may still change. See [Status](#-status).

## ✨ What it looks like in practice

| You want… | ai-space does it with |
| --- | --- |
| A dashboard of what Claude Code spent on every machine | The default app [ai-usage](https://github.com/ericz-lab/ai-usage), shown as a widget on the panel |
| An agent that runs every morning and pings you on Telegram when it finds something | A `cron` task with an `agent` target in the app's `space.yaml`, plus one `POST /api/notify` |
| One app reacting when another one changes | The app publishes an event; the other consumes it as a task trigger or an http delivery |
| To ask any app's agent a question from your phone | The panel's chat on your phone: scan a code once, with no account and no domain ([remote access](docs/remote.md)) |
| To build a new app without writing glue | Ask your coding agent; the shared [`space-app`](skills/space-app/SKILL.md) skill scaffolds it to the [app spec](docs/app-spec.md) |

## 🌟 Key features

- 🏠 **Own everything.** One server, one directory (`~/.ai-space`), plain files and SQLite. Data leaves it only for the model runtimes, bucket and chat apps you configure.
- 🤖 **Agents you already use.** Agents run as [Claude Code](https://claude.com/claude-code) or Codex sessions, with their skills, MCP tools and memory; the Anthropic API, DeepSeek Harness and Antigravity CLI (`agy`, for chat and agent tasks) are runtimes too. → [runtimes](docs/runtimes.md)
- 🗓️ **Scheduler.** `at` / `every` / `cron` schedules and event triggers, with `http`, `command` and `agent` targets. → [scheduler](docs/scheduler.md)
- 🔌 **Bus.** Events and calls between apps, delivered at least once, with a catalogue and a history. → [events](docs/events.md)
- 🔔 **Notify.** One call reaches Telegram, Discord, Slack, Feishu, DingTalk, WeCom, Bark, ntfy or a webhook; queued, rate limited, retried, and gathered in a panel inbox. → [notify](docs/notify.md)
- 🧠 **Model calls.** One `POST /api/model/run` for every app, a concurrency cap, and a ledger of tokens by app, purpose and model. → [model](docs/model.md)
- 🎙️ **Speech.** Transcription, speech and live dictation through one `/api/speech/*`, on a self-hosted provider or an API, with fallback, a local-only switch per app and a ledger in seconds and characters. → [speech](docs/speech.md)
- 💬 **Chat.** Threads with image attachments and an embeddable widget for apps' own pages. → [chat](docs/chat.md)
- 💾 **Storage & backup.** Per-app SQLite or PostgreSQL and a blob store; daily snapshots to any S3 bucket, weekly verification, restore. → [storage](docs/storage.md) · [backup](docs/backup.md)
- 🛠️ **Supervision.** ai-space can run each app's service as a systemd user unit (a LaunchAgent on macOS) and keep it in step with the manifest. → [supervision](docs/supervision.md)
- 🖥️ **Panel.** Conversations with agents, apps and dashboards in one page, with search, task history and an inbox, in English or Chinese; the earlier app launcher is at `/classic`; it counts how often each app and agent is opened and for how long. → [shell](docs/unified-shell.md) · [classic panel](docs/panel.md) · [usage](docs/usage.md)
- 💻 **Desktop app.** One client for Mac, Windows and Linux: the web panel in a window of its own, with a bar for Spaces and app tabs, a tray or menu bar icon, inbox notifications, Quick Chat over any app, voice input into any app and a floating ball; at first launch it opens the AI Space on that computer without a question, or, when there is none, installs the Server it carries with one button and one progress bar (started, stopped, updated and uninstalled from Settings afterwards); a link connects to one on another machine instead. → [desktop client](docs/electron-desktop.md)
- 🗣️ **Live Desk** (off by default). Talk to a realtime voice model that watches this computer's screen and answers aloud; it hands each task on the screen to a second model, the Operator, which works the apps one step at a time while you keep talking; it asks before anything that cannot be undone, and you can interrupt it at any time. macOS and Linux. → [Live Desk](docs/livedesk.md)
- 📱 **From anywhere.** Your phone, tablet and other computers open the Space after one scan or link and your Allow: no account, no domain, no open port. What passes is encrypted end to end. → [remote access](docs/remote.md)
- 🌐 **Peers.** One panel over several machines. → [peers](docs/peers.md)
- ⌨️ **Web terminal** (off by default) and a **`space` CLI** for everything the API does; `space` alone in a terminal is a chat with your coding agent in that directory, the same conversation the panel and the phone show. → [terminal](docs/terminal.md) · [cli](docs/cli.md)

## 🚀 Quickstart

On your own computer (Mac, Windows or Linux), download **AI Space Desktop** from the [latest release](https://github.com/ericz-lab/ai-space/releases/latest): it carries the Server, installs it on that computer at first launch and connects to it ([desktop client](docs/electron-desktop.md#this-computers-space)).

On a server or a headless machine, install the **AI Space Server** with one command, as the user that will own it (no sudo, no git, no Bun; a per-user service on `127.0.0.1:8700`; `space upgrade` installs the next release):

```bash
curl -fsSL https://ai-space.me/install.sh | bash      # Linux (systemd) and macOS
irm https://ai-space.me/install.ps1 | iex             # Windows, in PowerShell
```

It downloads the release's Server archive for that machine (the same one AI Space Desktop carries), checks it against the release's checksums and installs it ([one-command install](docs/release.md#one-command-install)). Then `space setup` adds the optional extensions.

From source, for development and for machines deployed by `git push`, the recommended way is to **let a coding agent do it**. It follows a written procedure, stops at the browser logins, and tells you what to click.

```text
# From a checkout on your laptop, in Claude Code or Codex:
> Install ai-space on <host> following docs/install-by-agent.md

# Or on the server itself:
git clone <this repository> ~/.ai-space/core && cd ~/.ai-space/core
claude   # then: "install ai-space on this machine"
```

Procedure: [docs/install-by-agent.md](docs/install-by-agent.md). Reference: [docs/install.md](docs/install.md).

<details>
<summary><b>Install by hand</b> (user-level systemd, no sudo)</summary>
<br/>

On the target machine, with Bun installed under `~/.bun`:

```bash
ssh <host> "git init --bare ~/.ai-space/repos/ai-space.git"
scp deploy/post-receive <host>:~/.ai-space/repos/ai-space.git/hooks/post-receive && ssh <host> chmod +x ~/.ai-space/repos/ai-space.git/hooks/post-receive
git remote add <host> <host>:~/.ai-space/repos/ai-space.git
git push <host> main      # checks out into ~/.ai-space/core, runs deploy/install.sh, restarts the unit
```

`deploy/install.sh` installs `deploy/ai-space.service` into `~/.config/systemd/user/`, enables linger, and restarts the service (on a Mac it writes a LaunchAgent instead; `space service` drives either). Logs: `space logs space -f`.

Then run `bun run setup` in `~/.ai-space/core`. It does the basic configuration first: checks the tools the basic install needs (bun and one logged-in AI runtime; git is optional, needed only for apps from source, `space app new` and the Fix Engineer), asks for the core values, and chooses who runs the apps' services. Then it offers the optional extensions, each of which can also be run later on its own: `space setup github`, `ingress` (a domain of your own through a tunnel, with Cloudflare's `cf` commands printed), `backup`, `notifications`, `peers`.

</details>

### What you need

Two things are required:

| # | What | Why |
| --- | --- | --- |
| 1 | **A coding agent** ([Claude Code](https://claude.com/claude-code), Codex, …) with its login | It installs ai-space, the panel's agents run as it, and you build apps with it |
| 2 | **A computer to run it on**: your own (Mac, Windows or Linux) with AI Space Desktop, or a machine that stays on (Linux with systemd, a Mac or Windows) with the Server | On a server, 1 vCPU / 2 GB runs the core with swap; 2 vCPU / 4 GB is comfortable with several apps (each agent session is about 150 MB) |

With only these, the basic install is complete: the panel is on loopback, opened on that computer itself, and new apps are local git repositories.

To open it on your phone or another computer, from anywhere, use **Settings › Connect a device**, or on a server without a screen:

```bash
space remote pair
```

It shows a QR code and a link, and lets the device in once you allow it. It needs no account and no domain, and it is off until you turn it on. Servers on Windows, apps installed from source, webhooks and the remote desktop do not go this way yet. → [remote access](docs/remote.md)

Add the rest when you need it, each with `space setup <name>`:

| Extension | What it takes | What it gives |
| --- | --- | --- |
| `ingress` | A domain and a Cloudflare account (free tier), or another tunnel with an access layer | The panel and every app on a hostname of your own, with a login in front and no open port |
| `github` | GitHub CLI (`gh`), logged in | Each new app gets a repository under your account; agents push with one login |
| `backup` | An S3-compatible bucket (Cloudflare R2: 10 GB free) or a mounted directory | Daily snapshots of every app, weekly verification, restore |
| `notifications` | A chat bot or webhook | Task failures and app messages in your chat |
| `peers` | A second machine | One panel over both |

## 🏗️ Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture.dark.svg">
  <img alt="ai-space architecture: clients, the AI Space Server with its apps, shared services, agent runtimes and workspace, peers, and optional extensions" src="docs/images/architecture.light.svg">
</picture>

- **Clients.** The web panel in any browser, AI Space Desktop on Mac, Linux and Windows, the mobile apps, the `space` CLI, and the coding agents that build apps with the shared skills. All of them talk to a Space through the one Space API.
- **AI Space Server.** One Space per machine. On a desktop computer, AI Space Desktop carries it and installs it; on a server or a headless machine it is installed with one command from the release's Server archive (`curl -fsSL https://ai-space.me/install.sh | bash`), or from source (`deploy/install.sh`) for development and git-push deploys. The Space service (Bun) serves the Space API and the panel, handles sign-in, keeps the app registry, routes app hostnames and runs the package gateway.
- **Apps.** Signed packages from the app catalog, or source apps built in `app-src` and App Studio. Each app may bring a service, widgets, agents, tasks and a pet, and calls the shared services instead of building its own: scheduler, bus, notify, chat, speech, storage, backup, supervision, shortcuts, models, terminal and Fix this.
- **Agent runtimes.** Agent runs and model calls go to Claude Code, Codex, DeepSeek Harness, Antigravity CLI (`agy`, for chat and agent tasks) or the Anthropic API, picked by four capability tiers.
- **Workspace.** Everything a Space owns lives in `~/.ai-space` as plain files and SQLite.
- **Peers.** A hub Space shows one panel over several machines and forwards calls, model runs and terminals to its peers; each peer keeps its own workspace.
- **Optional extensions.** `space setup ingress`, `backup`, `notifications`, `github` and `peers` add a hostname behind a login, bucket snapshots, chat messages, repositories and linked machines when you need them.

The diagram is drawn on the whiteboard app (an ai-space app) and exported from it as SVG; edit the board and export again to change it.

## 📁 Your data

Everything ai-space owns on a machine lives in one directory, `~/.ai-space` by default (override with `SPACE_HOME`). No lock-in: it is plain files and SQLite, readable without ai-space running, and backed up daily.

```
~/.ai-space/
├── core/    ai-space itself (this repository) when deployed with deploy/
├── apps/    one directory per app; any app with a space.yaml is scheduled automatically
├── data/    runtime state (SQLite) and per-app data directories
├── logs/
└── .env     ai-space configuration plus the secrets app manifests reference via ${VAR}
```

`bun run init` creates it. A new workspace starts ready to use: its `.env` turns on the package gateway that catalog apps open through, `runtimes.yaml` lists the agent CLIs found on the machine, and no app is cloned ([docs/install.md](docs/install.md#a-new-workspace)). A workspace made before keeps its default apps, each a public repository cloned into `apps/` and started by its own installer (today [ai-usage](https://github.com/ericz-lab/ai-usage)); `SPACE_DEFAULT_APPS=none` in `.env` skips them, a list of clone URLs replaces them.

More apps come from the **app catalog** ([ai-space-apps](https://github.com/ericz-lab/ai-space-apps)): the panel's App Store, or `space app install <name>`. By default an app arrives as a signed package and nothing is cloned, no dependencies are fetched, and no install script is run; `--source` clones it into `app-src/<name>` and builds it on your machine, so you can change it. Details in [docs/app-catalog.md](docs/app-catalog.md).

## ⌨️ Usage

The panel is the everyday entry. For scripts, tasks and SSH there is one `space` command on `PATH`:

```bash
space                                 # in a terminal: talk to the Developer in this directory
space status                          # health, services, tasks, backups, model load, peers
space app ls                          # every app in the workspace
space task run <app>/<task> --wait    # run a task now and wait for the result
space logs <app> -f                   # follow an app's log
space model usage                     # tokens by app and model
space usage --window 7d               # opens and time in use by app and agent
space notify test default             # test the notification channels
space backup ls                       # snapshots of every app's data
```

Tables by default, `--json` for scripts. `space <command> help` lists the verbs; [docs/cli.md](docs/cli.md) is the design.

## 🔒 Security

An AI system with shell access deserves a clear boundary. In short:

- **No open port.** The Space dials out, to a relay that cannot read what passes or, on a domain of your own, through a Cloudflare Tunnel; it never listens on the public interface. → [remote access](docs/remote.md) · [ingress](docs/ingress.md)
- **Only devices you let in.** Through the relay every request needs a device you allowed on the machine itself, and you can remove it at any time.
- **A login in front of a domain.** Cloudflare Access guards the panel and every app hostname. Without it, keep the panel on loopback, or turn on the built-in sign-in (`SPACE_AUTH=builtin`, `space auth init`), which protects the panel and the Space API; app hostnames still need Access for now. → [auth](docs/auth.md)
- **Tokens for apps.** Every app calls the Space API with its own token; tokenless writes from another site's page are refused. → [panel trust boundary](docs/panel.md#trust-boundary)
- **The web terminal is off by default.** When enabled it uses one-time tickets, same-origin checks, an optional passphrase, idle limits, a session cap and an audit row per session. → [terminal](docs/terminal.md)
- **Agents act with your account.** They run as your user, with your coding agent's login. Model calls run under a concurrency cap and are recorded in the ledger, so cost stays visible.

## 🤔 Why ai-space

A coding agent on a server can already do a lot. What it lacks is a place to keep going: something that wakes it on a schedule, remembers what it did, hands its result to another program, and tells you when it matters. ai-space is that place. It is not a workflow builder or a chat front-end. It is the shared layer between the agents you already use and the small apps you build with them.

<details>
<summary><b>Compared with other tools</b></summary>
<br/>

| | ai-space | A bare agent on a server | Workflow builders | Chat front-ends |
| --- | --- | --- | --- | --- |
| Agents | Claude Code / Codex sessions with their own tools | Same | Mostly model API calls inside a flow | Mostly model API calls |
| Schedules & events | Built in, declared per app | cron by hand | Built in | Varies |
| Apps with their own UI and data | Yes, via `space.yaml` | Ad hoc | Varies | Varies |
| Notifications, backups, usage ledger | Shared services | By hand | Partial | Partial |
| Where it runs | Your server, plain files | Your server | Self-hosted or cloud | Self-hosted or cloud |

If you mostly want a drag-and-drop pipeline or a multi-user chat UI over model APIs, a dedicated tool will serve you better. ai-space fits when the agents do the work and you want them to keep running.

</details>

## 📈 Status

In place: the scheduler (schedules and event triggers), the bus, storage (databases and blob hand-over), backups, notifications and the inbox, model calls with a usage ledger, chat with images and an embeddable widget, the panel, peers, the web terminal, the `space` CLI, service supervision and the interactive `setup`.

Next, roughly in order:

- [ ] **Resource limits** in the unit of a supervised app.
- [ ] **Skills and memory on scheduled agent tasks**: chat turns already mount the manifest's `memory:` and list its `skills:`; scheduled agent tasks do neither yet.
- [ ] **Managed blob API**: index table, streaming routes and presigning on top of the blob stores that are already provisioned.
- [ ] **App tooling**: `schema/space.schema.json`, `validate` and `/api/spec`.

The per-area table is in [docs/app-spec.md](docs/app-spec.md#implementation-status). The longer view, measured against what an operating system gives its programs, is in [docs/roadmap.md](docs/roadmap.md).

## 📚 Documentation

| Getting started | Building apps | Running a space | Internals |
| --- | --- | --- | --- |
| [Install by agent](docs/install-by-agent.md) | [App spec](docs/app-spec.md) | [CLI](docs/cli.md) | [Runtimes](docs/runtimes.md) |
| [Install by hand](docs/install.md) | [`space-app` skill](skills/space-app/SKILL.md) | [Backup](docs/backup.md) | [Router](docs/router.md) |
| [Cloudflare](docs/cloudflare.md) | [Scheduler](docs/scheduler.md) | [Supervision](docs/supervision.md) | [Ingress](docs/ingress.md) |
| [Machines](docs/machines.md) | [Events & calls](docs/events.md) | [Peers](docs/peers.md) | [Time fields](docs/time.md) |
| [App catalog](docs/app-catalog.md) | [Storage](docs/storage.md) | [Terminal](docs/terminal.md) | [i18n](docs/i18n.md) |
| | [Notify](docs/notify.md) · [Model](docs/model.md) · [Speech](docs/speech.md) · [Chat](docs/chat.md) | [Panel](docs/panel.md) · [Usage](docs/usage.md) | [Roadmap](docs/roadmap.md) |

Every doc, grouped by topic: [the docs index](docs/repository-map.md#docs).

## 🧑‍💻 Development

```bash
bun install
bun run init           # create ~/.ai-space (idempotent)
bun run start          # boot the Space API and the panel on 127.0.0.1:8700
bun run dev            # hot reload, including the web UI
bun run check          # typecheck, lint, boundaries, boundary-casts, deadcode, tests
bun run hooks          # once per clone: run the checks before every push
```

Local configuration goes in `~/.ai-space/.env` (see `.env.example`); process environment variables win over it. Read [AGENTS.md](AGENTS.md) before contributing (work style, repository map, commit format) and [CLAUDE.md](CLAUDE.md) for Bun conventions.

## 📄 License

ai-space is source-available under the [Sustainable Use License 1.0](LICENSE), copyright Nexia Global Limited. You may run and change it for personal or non-commercial use and for your own internal business purposes; selling it, or offering it to others as a paid product or service, needs a commercial license ([COMMERCIAL.md](COMMERCIAL.md)). The app templates and the UI kit are MIT, and third-party code keeps its own license ([NOTICE.md](NOTICE.md)). Contributions follow [CONTRIBUTING.md](CONTRIBUTING.md).

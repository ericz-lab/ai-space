# First install on a server

How to bring ai-space up on a fresh Linux machine, from an empty user account to a working space, your phone and your other computers connected to it, and then, if you want them, a panel on a domain of your own, backups, notifications and more machines. Everything runs as one non-root user; sudo is needed only for the few system packages named below.

What to have before starting is summarised in the README under [What you need](../README.md#what-you-need). The **basic install** (steps 1, 2, 4 and 10) needs only a coding agent and a Linux server: no GitHub account, no Cloudflare account, no domain, no bucket. The panel is then on loopback. `space remote pair` opens it on your phone and your other computers, from anywhere, with no account and no domain ([Your phone and other computers](#your-phone-and-other-computers)); an SSH port forward works too. Every other step is an **optional extension**, added afterwards in any order with `space setup <name>`: `github` (step 3), `ingress` (steps 5 and 6), `backup` (step 7), `notifications` (step 8), `peers` (step 9).

The order matters: each step only needs what the steps before it produced.

| Step | What it produces | Needed by |
| --- | --- | --- |
| 1. Server user and base tools | a user, git, Bun, a locale and time zone | everything |
| 2. Claude Code (or Codex) | the runtime login agents run with | panel chat, `agent` tasks, "Add from link" |
| 3. GitHub CLI · optional, `github` | HTTPS git credentials and an identity | private app repositories, a repository for each new app, agents that push |
| 4. ai-space core | `~/.ai-space`, the unit on `127.0.0.1:8700`, git-push deploys, `bun run setup` | everything after |
| `space remote pair` ([below](#your-phone-and-other-computers)) | a paired phone or computer | opening the panel from anywhere, without a domain |
| 5. Cloudflare Tunnel and DNS · optional, `ingress` | the panel and app hostnames on your own domain | only with a domain: apps from source, webhooks and the remote desktop from outside |
| 6. Cloudflare Access · optional, `ingress` | who may open those hostnames | must exist before the panel hostname does |
| 7. Cloudflare R2 · optional, `backup` | `SPACE_S3_*` (or a backup directory) | daily backups of every app, apps that declare `storage.blobs: s3` |
| 8. Notifications · optional, `notifications` | `SPACE_NOTIFY_*` | task failure reports, apps that notify |
| 9. Peers · optional, `peers` | `SPACE_NAME`, `SPACE_HUB_TOKEN` or `SPACE_PEER_*` | only with a second machine |
| 10. First app and checks | a tile, a chat, a task run | done |

## Letting an agent install it

The steps below are written for a person, but a coding agent with a shell (Claude Code, Codex, or any similar tool) follows them just as well, and it is the way to go when you would rather answer questions than type commands. The agent's own procedure, with the questions to ask, the stops and a checklist, is [install-by-agent.md](install-by-agent.md); this file stays the reference it points into. Two shapes, depending on where the agent runs.

**The agent runs on your machine, the server is remote.** Open the agent in a checkout of this repository, make sure `ssh <host>` works from a terminal (a host alias in `~/.ssh/config` is enough), and ask:

> Install ai-space on `<host>` following docs/install-by-agent.md. Do the root part of step 1 with sudo and the rest as the user that will own ai-space; stop at every step that needs a login in a browser and tell me what to do.

It runs steps 1, 2 and 4 over SSH and comes back with the browser login of step 2 (a URL and a code, which it can relay); that is the basic install. For the extensions you ask for, it adds the logins of steps 3 and 5 and the Access application of step 6. Steps 7 to 9 need values from you (bucket credentials, a webhook URL); give them in the terminal when it asks, they end up in the workspace `.env` and nowhere else.

**The agent runs on the server.** Install and log in to the agent first, which for Claude Code is step 2, then clone the repository and start the agent inside the checkout:

```bash
git clone https://github.com/<owner>/ai-space.git ~/.ai-space/core
cd ~/.ai-space/core && claude        # or: codex
```

> Install ai-space on this machine following docs/install-by-agent.md; this directory is the checkout.

Starting it inside the checkout matters: the agent reads `AGENTS.md` and the docs directly and runs `deploy/install.sh` from where they are. For Claude Code the login it needs to run is the same one step 2 asks for, so that is done once.

In both shapes, `bun run setup` is interactive and made for a terminal; an agent fills `~/.ai-space/.env` from `.env.example` instead (`deploy/install.sh` creates the file), restarts the unit, and runs the checks of step 10. Ask it to show you the `.env` values it chose before it writes them.

There are two ways to get AI Space, plus this one:

- **On a computer a person sits at** (a Mac, a Windows PC, a Linux desktop): AI Space Desktop. It carries the Server and installs it on that computer at its first launch, with no git, no Bun and nothing asked, then connects to it ([electron-desktop.md](electron-desktop.md#this-computers-space)).
- **On a server or a headless machine**: the one-command Server install, `curl -fsSL https://ai-space.me/install.sh | bash` (Linux with systemd, macOS) or `irm https://ai-space.me/install.ps1 | iex` (Windows), as the user that will own it. It downloads the release's Server archive for that machine, checks it and installs it as a per-user service, no sudo, no git, no Bun ([release.md](release.md#one-command-install)); `space upgrade` installs the next release. Step 1 here (the user, lingering) still applies, and steps 4 to 10 (setup and the extensions) follow it the same way.
- **From source** (this file): for development, and for machines deployed by `git push` (`deploy/post-receive`). The Server it installs is the same one, with the same background service and workspace, and it is updated with git, never by `space upgrade` or the client.

Each of them needs one coding agent signed in on the machine, as step 2 here.

Secrets end up in exactly two places: the workspace `.env` (`~/.ai-space/.env`, read by ai-space and by `${VAR}` in manifests) and the tools' own stores (`~/.claude`, `~/.config/gh`, `~/.cloudflared`). Nothing is committed.

## 1. Server user and base tools

Assumptions: Debian or Ubuntu, a public IP or at least outbound internet, SSH access with a key. Any distro with systemd user sessions works.

```bash
# as root, once
adduser space && usermod -aG sudo space          # or any user name; the rest runs as this user
apt-get update && apt-get install -y git curl unzip build-essential
timedatectl set-timezone Asia/Shanghai           # cron tasks without `tz` use the system zone
# optional: swap on a small box (1 to 2 GB RAM); each agent session costs ~150 MB
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

```bash
# as the space user
ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519   # only if the machine must push anywhere
curl -fsSL https://bun.sh/install | bash            # Bun under ~/.bun: the version in .bun-version (1.4.5) or newer
echo 'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"' >> ~/.profile && source ~/.profile
bun --version
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
git config --global init.defaultBranch main
```

Do not open any port other than SSH. ai-space, every app service and the peer routes bind loopback; the tunnel in step 5 is the only way in. With `ufw`: `ufw default deny incoming && ufw allow OpenSSH && ufw enable`.

Per-app runtimes (Python, uv, Node, ffmpeg) are installed when the app needs them, not here. An interpreter path an app needs at task time goes into the workspace `.env` as a plain variable (`MY_APP_PYTHON=...`) and is referenced as `${MY_APP_PYTHON}` in its manifest.

## 2. Claude Code

Claude Code is one supported runtime; panel chat, `agent` scheduler targets and the "Add from link" flow run on whichever runtime is configured ([runtimes.md](runtimes.md)). To use Claude Code, install and log in to the CLI as this user, in this home.

```bash
curl -fsSL https://claude.ai/install.sh | bash      # native installer, no Node required
claude --version
claude                                              # first run: pick a theme, then /login
```

Login on a headless machine: `/login` prints a URL; open it on your laptop, sign in, paste the code back into the terminal. The token is stored under `~/.claude/` (no keychain on Linux) and refreshes itself. Two alternatives:

- An API key instead of a subscription login: put `ANTHROPIC_API_KEY=...` in `~/.ai-space/.env`; ai-space loads that file into its environment and the spawned `claude` inherits it.
- A different binary or wrapper: `SPACE_CHAT_BIN=/path/to/claude` in the same file. The unit puts `~/.bun/bin` and `~/.local/bin` on PATH, so the two usual install locations need no override.

Then check the exact call ai-space makes, from a directory that will exist (the workspace root, created in step 4, or `/tmp` for now):

```bash
claude -p "Say ok" --output-format json
```

Optional, in `~/.claude/settings.json`: a default model and any global permissions. ai-space passes `--model` from the request, the agent manifest, then `SPACE_CHAT_MODEL` (default `sonnet`), so a setting here only affects sessions started by hand. Skills under `~/.claude/skills/` are this user's and are visible to every agent session. The space's shared skills are the `skills/` directory of the checkout; ai-space links them, and every app's skills, into `~/.ai-space/.claude/skills/` and `~/.ai-space/.agents/skills/` on boot, so `claude` or `codex` started in the workspace sees them all. The workspace also carries a guide for any agent tool started by hand there: `AGENTS.md` (which machine this is, the layout, the API, what not to touch) is generated by ai-space on boot and on each apps sync, `CLAUDE.md` is a link to it, and `AGENTS.local.md` is yours: written once, and whatever you put there is embedded in the generated file's last section, so every tool sees it.

## 3. GitHub CLI

Optional (`space setup github`). Apps live in `~/.ai-space/apps/<name>` and are usually clones of their repositories; agents that work on an app commit and may push. Cloning a public repository needs only git, and committing locally needs only git; `gh` is for private repositories, for `space app new` creating a repository under your account (`SPACE_GITHUB_OWNER`), and for agents that push. Without it, new apps stay local git repositories; answering `none` to the owner's question turns it off again. Use HTTPS with `gh` as the credential helper: one login, no deploy keys per repo.

```bash
# Debian/Ubuntu package repo, needs sudo once
(type -p wget >/dev/null || sudo apt-get install wget -y) \
 && sudo mkdir -p -m 755 /etc/apt/keyrings \
 && wget -qO- https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null \
 && sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null \
 && sudo apt-get update && sudo apt-get install gh -y

gh auth login --hostname github.com --git-protocol https --web   # device code, open on the laptop
gh auth setup-git                                                # git uses gh's token for https
gh auth status
```

Scopes: the default (`repo`, `read:org`, `gist`) is enough. Give the server its own account or a fine-grained token if agents will push, so that a compromised box can be revoked without touching your laptop. If a repo must be cloned over SSH instead, add the key from step 1 as a deploy key on that repo.

## 4. ai-space core

Two ways to put the code on the machine. Use the first for the first install; set up the second right after, because it is how every later version arrives.

**Clone once**

```bash
mkdir -p ~/.ai-space && git clone https://github.com/<you>/ai-space.git ~/.ai-space/core
cd ~/.ai-space/core && bash deploy/install.sh
```

`deploy/install.sh` runs `bun install --frozen-lockfile`, creates the workspace (`bun run init`: `apps/`, `data/`, `logs/`, a starter `.env`), links the `space` command into `~/.local/bin` ([cli.md](cli.md): `space status`, `space app ls`, `space task run …`, `space logs …`; `space help` lists the rest), installs `deploy/ai-space.service` into `~/.config/systemd/user/`, enables linger so the unit survives logout, starts it and curls `/healthz`.

The workspace is `~/.ai-space` unless `SPACE_HOME` is set for the install: `SPACE_HOME=/srv/space bash deploy/install.sh` creates the workspace there (apps then live in `/srv/space/apps/<name>`) and writes the path, made absolute, into the unit. A later run without `SPACE_HOME`, such as a git-push deploy, keeps the path the installed unit already has, so set it again only to move the workspace. The checkout may sit anywhere; the unit runs it from wherever `install.sh` was run.

### A new workspace

When `init` creates the workspace's `.env` (the first install, or `SPACE_HOME` pointing at an empty directory), it writes a few defaults after the starter values, so the panel works without editing anything (`src/space/workspace-init.ts`, `newWorkspaceEnv` in `src/space/defaults.ts`):

- `SPACE_DEFAULT_APPS=none`: nothing is cloned with git. Apps come from the app catalog, from the panel's first-use card or Add ([app-catalog.md](app-catalog.md)), and run as packages. A value given in the environment of that first `init` (`SPACE_DEFAULT_APPS=<clone URLs> bash deploy/install.sh`) is written instead.
- `SPACE_PACKAGE_PORT`: the loopback gateway packaged apps open through ([app-packages.md](app-packages.md#application-entry-gateway)). It is `SPACE_PORT` + 2 (8702) when that port is free, any free port otherwise, or the value in the environment; keep it stable afterwards, since an app's origin, and so its browser storage, depends on it.
- `runtimes.yaml`: the agent CLIs found on the machine (Claude Code, Codex, DeepSeek Harness, Antigravity CLI (`agy`), each by its absolute path), with `default:` the first completion-capable runtime that is signed in (omitted if only `agy` is), unless the environment already names a runtime (`SPACE_MODEL_BIN`, `SPACE_CHAT_BIN`, `SPACE_MODEL_SSH_HOST`, `SPACE_MODEL_API_KEY`) or the file exists. No CLI found, or none signed in yet: no file, and ai-space writes it, without a restart, once one is signed in ([runtimes.md](runtimes.md#when-nobody-chose)).

A workspace whose `.env` already exists is never rewritten: it keeps what it had, including the old defaults below (no package gateway until `SPACE_PACKAGE_PORT` is set, the built-in default apps when `SPACE_DEFAULT_APPS` is unset). The web terminal stays off on a new workspace too: with `SPACE_AUTH=external` and no access layer, anything that reaches the loopback port would get a shell ([terminal.md](terminal.md)).

Every workspace, new or old, also opens W-Pages' pages listener on `127.0.0.1`, `SPACE_PORT` + 3 (8703) by default ([pages.md](pages.md#serving-and-trust)). When that port is taken it takes any free port and pages' addresses change with it: set `SPACE_PAGES_PORT` to keep them stable, or `off` for no listener.

### Behind a proxy

`HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` (either spelling) in the service's environment or the workspace's `.env` apply to the Server and to what it starts. When one of them names a proxy, ai-space adds `127.0.0.1,localhost,::1` to `NO_PROXY` and `no_proxy` in its own processes, the `space` command and its children, and keeps your entries: requests to this machine (the model gateway, the Space API, an app's health check) never go to the proxy.

The connection to the relay ([remote.md](remote.md#the-relay)) is long-lived, so it goes out directly where that works. Where it does not, `HTTPS_PROXY` is asked for the way (`CONNECT`; an `http://` or `https://` proxy, also with a user and password), unless `NO_PROXY` lists the relay. Direct and proxy are tried in turns until one of them reaches it.

The Server's other long-lived connections outwards take the proxy as its requests do: an encrypted WebSocket (live dictation and Live Desk with Gemini, Feishu's connection, another machine of yours at an `https://` address) goes through `HTTPS_PROXY` with `CONNECT` unless `NO_PROXY` lists its host. One to a plain `http://` address goes out directly.

What you configure at a private address is on your own network, where a proxy that leads out does not: a model provider, a speech server or another machine at `10.*`, `172.16.*` to `172.31.*`, `192.168.*`, `169.254.*`, `fc00::/7`, `fe80::/10`, `*.local` or `*.home.arpa` is reached directly, and Claude Code on a gateway there gets that host in its `NO_PROXY`. Where the proxy does lead to such addresses, set `SPACE_PROXY_PRIVATE=1`. Apps and the agents' other requests follow `NO_PROXY` alone, as does a machine of yours under a public name: list its host there when the proxy cannot reach it.

### Default apps

With `SPACE_DEFAULT_APPS` unset (a workspace made before the defaults above), `init` clones the built-in default apps (`src/space/defaults.ts`) into `apps/<name>` when that directory is absent, and once ai-space answers, `install.sh` runs `bun src/index.ts install-defaults`, which runs each default app's own `deploy/install.sh` (a user unit, started) now that the app's `space.env` exists. Today the list is `ai-usage`, the usage dashboard; `SPACE_DEFAULT_APPS=none` in `.env` (or the environment of the `init` run) skips it, a comma-separated list of clone URLs replaces it. The default app binds loopback and its manifest names `http://127.0.0.1:<port>`; on a server with a hostname, set `SPACE_APP_URL_AI_USAGE=https://usage.<domain>` in `.env` (it keeps the manifest's `?lang={lang}&accent={accent}`) and add the hostname to the tunnel (step 5) like any other app. Its dashboard merges the peers of step 9 that run it too.

### Git-push deploys

Set up once per machine, from the laptop:

```bash
ssh <host> "git init --bare ~/.ai-space/repos/ai-space.git"
scp deploy/post-receive <host>:~/.ai-space/repos/ai-space.git/hooks/post-receive && ssh <host> chmod +x ~/.ai-space/repos/ai-space.git/hooks/post-receive
git remote add <host> <host>:~/.ai-space/repos/ai-space.git
git push <host> main      # checks out, installs, restarts, waits for the new Server, rolls back if it does not come up
```

What a push of `main` does there (`deploy/post-receive`):

1. Checks main out into the checkout the installed service runs from: the systemd unit's `WorkingDirectory` on Linux, the LaunchAgent's (`~/Library/LaunchAgents/ai.space.server.plist`) on a Mac, else `<workspace>/core`. The workspace is `SPACE_HOME`, else the unit's, else `~/.ai-space`.
2. Writes `.deploy` into that checkout: the commit and a fresh deploy id. The Server reads it at start and answers both on `GET /healthz` (`{ ok, version, commit, deploy }`; a release answers its `RELEASE.json` commit).
3. Runs `deploy/install.sh` (dependencies, the unit, the restart, its own wait for `/healthz`).
4. Waits, at most `AI_SPACE_DEPLOY_TIMEOUT` seconds (90), for `/healthz` to answer on `<SPACE_PORT>` at the address `SPACE_HOST` names (loopback when that is every address) with this deploy's id, so the process before, still answering, is not taken for the new one.
5. When the installer fails or the wait runs out: moves main in the bare repository back to the last commit that came up healthy (written to `ai-space-healthy` in the bare repository after step 4; without one, the commit in `.deploy`, else what main was before the push), so a deploy cut off by a reboot is not what a later one goes back to, checks it out, installs it and waits for it the same way. A first install has nothing to go back to and says so; a rollback that fails says so too, with what answers on the port now.

The pusher sees every step, and the last line is one of

```
ai-space deploy result: ok commit=<pushed> running=<pushed>
ai-space deploy result: rolled-back commit=<pushed> running=<previous>
ai-space deploy result: failed commit=<pushed> running=<commit|none|unknown>
```

with the log at `<workspace>/logs/deploy.log`. The hook exits 0, 1 (rolled back) or 2 (nothing healthy), but `git push` ignores a post-receive's status and returns 0 either way: read the result line, or deploy with `bun run deploy` below, which does. After a rollback `main` on the machine names the commit that runs, so `git ls-remote <host> main` tells what runs there. Only a push that moves `main` deploys; a tag or another branch is accepted and nothing else happens. Run by hand in the bare repository with nothing on stdin, the hook deploys its `main` again.

One deploy runs at a time on a machine: the hook holds `repos/ai-space.git/ai-space-deploy.lock` (a directory with its pid; one whose process is gone, whose number belongs to a process younger than the lock, or that names none after a minute is taken over), and a push that arrives meanwhile waits for it, at most `AI_SPACE_DEPLOY_LOCK_WAIT` seconds (900), then deploys `main` as it is by then. The installer runs with its output in a file under `<workspace>/logs/` that the pusher is shown as it grows, and with none of the hook's other descriptors, so a process it leaves running cannot keep `git push` waiting.

**Keeping the hook current.** The hook is a copy made at setup. `deploy/install.sh` (from a checkout, not a release) refreshes it on every run with `deploy/update-hook.sh`: `<workspace>/repos/ai-space.git/hooks/post-receive` and the hook of the bare repository the installer was started from are replaced by this checkout's `deploy/post-receive` when they are ai-space's own (their first comment line) and differ. A machine set up with an older hook therefore needs no step by hand: its next deploy runs the older hook one last time (checkout, install, no rollback), and that deploy's installer puts the new hook in place for every deploy after it.

**Several machines: `bun run deploy`.** From the checkout on the laptop, with main checked out and no changes to tracked files:

```bash
git config ai-space.deployRemotes "<canary> <second> <third>"   # once per clone: the deploy remotes, in order
bun run deploy --dry-run         # the plan: each remote's main now, and what would be pushed
bun run deploy                   # check once, then push main to each remote, one at a time
bun run deploy <host> [<host>]   # these remotes, in this order, instead of the configured list
```

It runs `bun run check` once (with a temporary `HOME`), then pushes the commit to the first remote alone, the canary, and to the others after it, one at a time. A remote counts as done when its hook's result line says `ok`, `git ls-remote` shows the commit on its main, and, when `git config ai-space.<remote>.healthUrl <url>` names one, that `/healthz` URL answers with the commit from the laptop as well (an address the laptop reaches without credentials, such as the machine's LAN or mesh address; a hostname behind Cloudflare Access is not). A push that has not finished after 30 minutes is stopped and counts as failed. The first remote that fails stops the run, and the others are not pushed; a remote already at the commit is not pushed again. The run ends with each remote's commit and status. Its pushes carry `AI_SPACE_CHECKED_COMMIT`, by which the pre-push hook (`.githooks/pre-push`) skips the check it ran already, instead of running it once per remote. A machine that still had the older hook reports no result line; its installer's own health line is taken instead and the run says so.

**From a release archive** instead of a checkout: a tagged release has an archive for Linux x64 and arm64, macOS arm64 and x64 and Windows x64 (`ai-space-<version>-<os>-<arch>.tar.gz`, [release.md](release.md#what-a-release-contains)), each with its own Bun, so the machine needs no Bun or Git for ai-space itself. `tar -xzf ai-space-<version>-linux-<arch>.tar.gz && bash ai-space-<version>-linux-<arch>/install.sh` installs the same unit (on a Mac a LaunchAgent, [release.md](release.md#the-background-service)), and installing the next archive upgrades it, with a rollback if it does not come up ([release.md](release.md)).

**Workspace `.env`**

The interactive way: `space setup` (or `bun run setup` in `~/.ai-space/core`). It does the basic configuration: checks the tools of steps 1 and 2 (bun and one logged-in runtime: Claude Code, Codex, DeepSeek Harness or Antigravity CLI (`agy`); git and its identity are optional, needed only for apps from source, `space app new` and the Fix Engineer), offers lingering for the systemd user manager, asks for the core values below and who runs the apps' services. It then lists the extensions with their state and configures the ones you name, now or later with `space setup github`, `ingress`, `backup`, `notifications` or `peers`; an extension's tools (`gh`, `cloudflared`, `cf`, `caddy`, `tar`, `zstd`) are checked only when it is on. It sends a test message, probes the bucket, shows a summary with secrets masked, writes `~/.ai-space/.env` keeping every line it did not touch, restarts the unit, and ends with "Basic install: ready" or what is missing, then each extension as `off`, `on` or `incomplete`. Existing values are the defaults, so re-running it is how a value is changed later, and re-running the basic part keeps every extension's values.

By hand: edit `~/.ai-space/.env`; `.env.example` in the checkout lists every key. Set now:

```bash
SPACE_HOST=127.0.0.1
SPACE_PORT=8700
SPACE_API_TOKEN=$(openssl rand -hex 32)     # paste the value; mutating routes require it
SPACE_MAX_CONCURRENCY=4                     # slow agent tasks hold a slot for minutes; 2 is tight
SPACE_CHAT_MODEL=sonnet
SPACE_SUPERVISOR=space                      # ai-space runs each app's service as space-<app>.service (supervision.md)
SPACE_NAME=<short machine name>             # what this space calls itself (machines.md)
```

`SPACE_PORT` unset or empty is 8700, the same for the service, the `space` command, `setup` and AI Space Desktop (`src/space/port.ts`). Anything but digits from 0 to 65535 is refused: the service does not start and says so. `0` lets the system pick a free port, for tests; the `space` command and other readers, which cannot know that port, try 8700.

`SPACE_SUPERVISOR=space` needs the lingering that `install.sh` enabled; `setup` checks it and offers only `operator` without it. On a Mac the apps run as LaunchAgents (`~/Library/LaunchAgents/space.<app>.plist`) instead, which needs the user logged in at the Mac (automatic login after a reboot) rather than lingering; `setup` checks that instead ([supervision.md](supervision.md#macos)). An app the operator already runs from its own LaunchAgent labelled after it moves over with `space app supervise <app>`. With `operator` (the default when the line is absent) the apps' services are units you install yourself, and two more lines tell the space how to handle them:

```bash
SPACE_SUPERVISOR=operator
SPACE_SERVICE_STOP="sudo systemctl disable --now {app}"   # what the panel runs when it uninstalls an app; user units: systemctl --user disable --now {app}
# SPACE_SERVICE_LOGS=                       # what `space logs <app>` runs; default journalctl --user -u {app} -n {lines} --no-pager {follow}
```

ai-space refuses to start with `SPACE_SUPERVISOR=space` and either template set: they describe the operator's units.

Restart and check:

```bash
space service restart           # systemctl --user restart ai-space; on a Mac the LaunchAgent
space logs space -n 30          # journalctl --user -u ai-space -n 30 --no-pager
space status                    # curl -s http://127.0.0.1:8700/healthz, and the rest
space app ls
```

If `systemctl --user` says the bus is not available, log out and back in once after `loginctl enable-linger`, or export `XDG_RUNTIME_DIR=/run/user/$(id -u)`.

### A certificate authority of your own

Where HTTPS goes through a company's proxy, or a model provider has a certificate your own authority signed, name the authority's PEM file in the workspace `.env`, by its full path, and restart:

```bash
NODE_EXTRA_CA_CERTS=/etc/ssl/corp-ca.pem
```

It is trusted besides the usual authorities, by ai-space's own calls (model providers, the app catalog, notifications) and by what ai-space starts (Claude Code and other Node tools, tasks); a tool that is not built on Node may want a variable of its own, such as `SSL_CERT_FILE`. An app that runs as a service of its own takes it from the app's `.env`. An installed package app gets it from ai-space. Bun reads the variable only as a process starts, so a Server that finds it in `.env` starts once more in place, with the same process id, and logs `starting again with NODE_EXTRA_CA_CERTS=…` (`src/space/extra-ca.ts`). A file that cannot be read is logged and left out.

Windows cannot replace a process in place: there the line in `.env` reaches only what ai-space starts, and the log says so. Set it for your user instead (`setx NODE_EXTRA_CA_CERTS C:\certs\corp-ca.pem`), sign in to Windows again, and restart.

A `space` command that goes out by itself (`space upgrade`) takes the variable from your shell.

## Your phone and other computers

On the server, in your own terminal:

```bash
space remote pair
```

It asks before it turns remote access on, waits about a minute for a certificate the first time, and prints a QR code and a link. Scan the code with the phone, or open the link in a browser on another computer. The device shows four digits, the terminal shows the same ones, and you allow it there. From then on the device opens the Space by itself, from any network. Run it again for the next device; `space remote` lists them, `space remote remove ID` signs one out. Where the machine has a screen, Settings › Connect a device does the same.

No account, no domain and no open port are involved: the server dials out to a relay, which passes on what it cannot read ([remote.md](remote.md)). Turning it on gets a certificate from Let's Encrypt under its Subscriber Agreement. An agent cannot do this for you; the yes is asked at a terminal.

What does not go this way:

- a Server on Windows, not yet;
- apps installed from source (packaged apps do open);
- [webhooks](hooks.md) and the remote desktop;
- the links between machines ([peers.md](peers.md)).

For those, and for a hostname of your own, there are steps 5 and 6. When a device does not get in, `space remote` says what is wrong and what to do ([remote.md](remote.md#when-it-does-not-work)). The relay's port is 8443: a network that lets out only web traffic can block it.

## 5. Cloudflare Tunnel and DNS

Optional (`space setup ingress`), for a domain of your own. Without steps 5 and 6 the panel stays on loopback; your devices get in as [above](#your-phone-and-other-computers), or from another machine through an SSH forward: `ssh -L 8700:127.0.0.1:8700 <host>`, then `http://127.0.0.1:8700`. An app with its own port needs that port forwarded the same way; a packaged app opens through the gateway port (`SPACE_PACKAGE_PORT`, which a new workspace has from `init`), forwarded the same way. Do not bind `0.0.0.0` instead of a tunnel: `SPACE_API_TOKEN` protects the API, not the panel, and any other public entry needs an access layer in front of it ([ingress.md](ingress.md)).

ai-space binds loopback on purpose. The tunnel publishes chosen ports on hostnames of your domain, TLS included, with nothing listening on the public IP.

A reverse proxy of your own instead of a tunnel must pass on the original `Host` or `X-Forwarded-Host`: [auth.md](auth.md#behind-a-reverse-proxy).

Prerequisites: the domain is on Cloudflare (nameservers switched, zone active) and you have a Zero Trust account (free tier is enough). Which Cloudflare objects a space uses and which tool manages each is in [cloudflare.md](cloudflare.md).

**Create the tunnel (dashboard-managed, recommended)**

In the Zero Trust dashboard: Networks → Tunnels → Create → Cloudflared, name it after the machine. It shows an install command with a token; take only the token and run cloudflared as a user unit, so this stays sudo-free and lives next to ai-space:

```bash
mkdir -p ~/.local/bin && curl -fsSL -o ~/.local/bin/cloudflared \
  https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x ~/.local/bin/cloudflared
mkdir -p ~/.cloudflared && echo 'TUNNEL_TOKEN=<token>' > ~/.cloudflared/env && chmod 600 ~/.cloudflared/env

cat > ~/.config/systemd/user/cloudflared.service <<'EOF'
[Unit]
Description=cloudflared tunnel
After=network-online.target
Wants=network-online.target
[Service]
EnvironmentFile=%h/.cloudflared/env
ExecStart=%h/.local/bin/cloudflared --no-autoupdate tunnel run
Restart=on-failure
RestartSec=5
[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload && systemctl --user enable --now cloudflared
```

(`cloudflared service install <token>` does the same as a system service and needs sudo; `setup` accepts either unit. It writes the token into the unit file, which is world-readable, so prefer the user unit.)

**Wildcard and router (recommended)**

One rule for every app, so installing an app never comes back here ([router.md](router.md)): the tunnel sends `*.example.com` to Caddy on loopback, and ai-space writes Caddy's configuration from the apps it knows. Caddy is one static binary, run as a user unit like `cloudflared`:

```bash
curl -fsSL "https://caddyserver.com/api/download?os=linux&arch=amd64" -o ~/.local/bin/caddy && chmod +x ~/.local/bin/caddy
cat > ~/.config/systemd/user/caddy.service <<'EOF'
[Unit]
Description=caddy (ai-space router)
After=network-online.target
Wants=network-online.target
[Service]
ExecStart=%h/.local/bin/caddy run --config %h/.ai-space/run/Caddyfile --adapter caddyfile
Restart=on-failure
RestartSec=5
[Install]
WantedBy=default.target
EOF
```

In `~/.ai-space/.env`: `SPACE_ROUTER=caddy` and `SPACE_DOMAIN=example.com` (`setup` asks for both). Then `bun src/index.ts init` writes an empty `~/.ai-space/run/Caddyfile`, and `systemctl --user daemon-reload && systemctl --user enable --now caddy` starts the unit; ai-space rewrites the file and reloads Caddy whenever an app is added or removed (`GET /api/router` lists the routes). On macOS the same binary (`os=darwin&arch=arm64`) runs from a LaunchAgent with the same command line.

On the tunnel (Tunnel → Public Hostname → Add):

| Hostname | Service | Notes |
| --- | --- | --- |
| `space.example.com` | `http://127.0.0.1:8700` | the panel; put Access on it before creating it (step 6). Or set `SPACE_PANEL_HOST=space.example.com` and let the wildcard carry it |
| `*.example.com` | `http://127.0.0.1:8080` | every app; a wildcard hostname is accepted, but the dashboard does not create its DNS record |

Then in DNS (the zone's DNS page, not Zero Trust): a proxied CNAME `*` to `<tunnel-id>.cfargotunnel.com`, which is the record the dashboard creates for an ordinary hostname. Apps keep working under their own explicit hostnames too: an explicit record wins over the wildcard, so an existing install migrates app by app, or not at all.

**Public hostnames, one per app (the alternative)**, one per thing you publish:

| Hostname | Service | Notes |
| --- | --- | --- |
| `space.example.com` | `http://127.0.0.1:8700` | the panel; put Access on it before creating it (step 6) |
| `<app>.example.com` | `http://127.0.0.1:<app port>` | one per app with a page; this is the app's `url` in its manifest |

Each rule creates the proxied CNAME in DNS. Nothing else in DNS is needed. Keep the zone's SSL mode at Full (strict); the tunnel terminates TLS at Cloudflare and speaks plain HTTP to loopback.

**The CLI route (recommended for scripts and agents).** Every dashboard step above and in steps 6 and 7 has a `cf` command, Cloudflare's unified CLI (`bun add -g cf`, Node 22+): the tunnel, its token, the ingress, the DNS records including the wildcard, the Access applications and the bucket. The commands, in the order that keeps Access ahead of the hostnames, are in [cloudflare.md](cloudflare.md); `setup` prints them with this machine's values. Run them from any machine logged in with `cf auth login`; the server only needs the token. The connector stays the `cloudflared` unit above.

**On a Mac (a peer behind its own tunnel)**

A Mac that is a peer ([peers.md](peers.md#deploying-a-peer)) runs `cloudflared` from a LaunchAgent instead of the systemd unit; ai-space does not write this one. `KeepAlive` true starts it again after any exit, including the clean one after it gives up reconnecting when the network went away in sleep (`no more connections active and exiting`); `ThrottleInterval` spaces the restarts. Save it as `~/Library/LaunchAgents/ai.space.<name>-tunnel.plist`, with the tunnel's name for `<name>` and your user name for `<you>` (launchd expands no `~`); `which cloudflared` gives the binary's path:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>ai.space.<name>-tunnel</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/cloudflared</string>
    <string>--no-autoupdate</string>
    <string>--config</string><string>/Users/<you>/.cloudflared/<name>.yml</string>
    <string>tunnel</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>/Users/<you>/Library/Logs/ai.space.<name>-tunnel.log</string>
  <key>StandardErrorPath</key><string>/Users/<you>/Library/Logs/ai.space.<name>-tunnel.log</string>
</dict>
</plist>
```

The `--config` file is a locally managed tunnel's (`tunnel:`, `credentials-file:`, and an ingress rule from `space-<name>.example.com` to `http://127.0.0.1:8700`). For a dashboard-managed tunnel, drop the `--config` pair, put the token under `EnvironmentVariables` as `TUNNEL_TOKEN`, and `chmod 600` the plist. If the log keeps showing QUIC timeouts (a network that blocks UDP 7844), add `protocol: http2` to the config file. Load it, and restart it after a change:

```bash
plutil -lint ~/Library/LaunchAgents/ai.space.<name>-tunnel.plist
launchctl bootout gui/$(id -u)/ai.space.<name>-tunnel 2>/dev/null    # when an older copy is loaded
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.space.<name>-tunnel.plist
launchctl kickstart -k gui/$(id -u)/ai.space.<name>-tunnel          # restart without reloading
launchctl print gui/$(id -u)/ai.space.<name>-tunnel | grep -E 'state|pid|last exit'
```

A sleeping Mac closes its tunnel: Cloudflare answers the hub itself with 530 `error code: 1033`, and `space peer ls` on the hub shows `tunnel not connected (Cloudflare 1033)`. A 502 instead means the tunnel is up and ai-space on the Mac is not answering. ai-space does not keep the Mac awake ([release.md](release.md#the-background-service)); to keep it reachable while it is on power:

- System Settings › Battery › Options (on a desktop Mac, Energy): turn on **Prevent automatic sleeping on power adapter when the display is off**, and set **Wake for network access** to *Only on Power Adapter* or *Always*.
- The same from a terminal: `sudo pmset -c sleep 0 displaysleep 10 womp 1 tcpkeepalive 1`; `pmset -g` shows what is in effect.
- A MacBook still sleeps when its lid is closed, unless it runs closed on power with an external display; no setting avoids that, so expect the peer `down` then. A peer that must always answer belongs on a machine that does not sleep.

## 6. Cloudflare Access

The panel routes carry no token (see [panel.md](panel.md)): whoever reaches the panel can open a chat with write permissions, which is a shell as this user. The access layer in front of the tunnel is the authentication. Create it before the panel hostname goes live.

Zero Trust → Access → Applications → Add → Self-hosted (or `cf zero-trust access applications create`, [cloudflare.md](cloudflare.md)):

- Application domain: `space.example.com`. Session duration: as you like (24 h is common).
- Identity: at minimum the One-time PIN login method; add an IdP (Google, GitHub) if you want one click instead of an emailed code.
- Policy `allow`: Emails = your address(es). Nothing else.
- Repeat for every `<app>.example.com` that is not meant to be public. A public app (a read-only page, a feed) gets no Access app. With the wildcard and router, one Access application on `*.example.com` covers every app under it; a public app then needs its own hostname outside the wildcard, or a bypass policy for its host.

Bypass rules the space needs later:

- **Peer routes** (step 9): the hub calls `/api/peer/*` on this hostname with a bearer token. Either add a policy `bypass` for the path `/api/peer/*` on that Access app, or create a service token (Access → Service Auth) and add a policy `Service Auth` that allows it; the hub then sends the token pair through `SPACE_PEER_<NAME>_HEADERS`.
- **Package connections** ([peers.md](peers.md#adding-a-peer)): the other way round, a peer opens a WebSocket to `/api/connections/channel` on the **hub's** hostname with its connection token. Either a `bypass` policy for that path on the hub's Access app (the route checks its own token and the peer's Space id), or a service token the peer sends through its connection's `headersEnv` (`space peer migrate --hub-headers`, `space connection create … --headers-env`). A peer moved off `SPACE_PEER_*` by `space peer migrate` needs this instead of the rule above.
- **App webhooks and API calls** from outside (a payment callback, a bot webhook): same choice, path bypass or service token, on that app's hostname.

Check from the laptop: the panel hostname shows the Cloudflare login page, then the panel; an incognito window is blocked; `curl -I https://space.example.com/api/apps` is a 302 to the login.

## 7. Cloudflare R2

Optional, now or any time later (Settings → Backups in the panel, or `space setup backup`). Backups go to any S3-compatible bucket (R2 here, or another provider) or to a directory on a mounted disk (`SPACE_BACKUP_URL=file:///mnt/backup/`, no account needed; [backup.md](backup.md)). The bucket itself is only needed when an app declares `storage.blobs: s3`; an app with `storage.blobs: file` uses `<workspace>/data/<app>/blobs/` and needs nothing here. R2 is recommended once files are large (video) or must survive the machine.

1. R2 → Create bucket (or `cf r2 buckets create --name <bucket>`). One bucket for the space is enough: each app gets its own prefix (`<app>/`) unless its manifest says otherwise.
2. R2 → Manage R2 API Tokens → Create API token: permission Object Read & Write, scoped to that bucket, no TTL. This one stays on the dashboard: `cf` offers only short-lived R2 credentials. Note the Access Key ID, Secret Access Key and the S3 endpoint `https://<account-id>.r2.cloudflarestorage.com`.
3. In `~/.ai-space/.env`:

```bash
SPACE_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
SPACE_S3_REGION=auto
SPACE_S3_ACCESS_KEY_ID=...
SPACE_S3_SECRET_ACCESS_KEY=...
SPACE_S3_BUCKET=<bucket>
```

4. `systemctl --user restart ai-space`. The next sync of an app that declares `s3` runs one `list` call with these keys and refuses the sync if it fails, so a wrong key shows up in the log at once. The app then reads `BLOB_URL` and `S3_*` from its `space.env`.
5. Backups now have a target: `s3://<bucket>/backups/<SPACE_NAME>/` by default (`SPACE_BACKUP_URL` to change it; one prefix per machine). Run `bun src/index.ts backup space` once from `~/.ai-space/core` and check the object appeared; from then on every app is snapshotted daily around 03:00 (see [backup.md](backup.md)).

Optional: a custom domain on the bucket (R2 → Settings → Public access) when an app serves files straight from the bucket; the domain must be on the same Cloudflare zone.

## 8. Notifications

Optional (`space setup notifications`). One channel called `default` is required as soon as any channel exists; apps that name no channel send there, and the scheduler reports tasks that failed three times in a row through `SPACE_NOTIFY_TASKS`. Pick the chat app you actually read.

**Telegram**

1. Talk to `@BotFather`, `/newbot`, keep the token.
2. Start a chat with the bot (or add it to a group and send one message), then read the chat id: `curl -s "https://api.telegram.org/bot<token>/getUpdates"` shows `chat.id` (negative for groups).
3. `SPACE_NOTIFY_DEFAULT=telegram://<token>@<chat_id>`.

**Feishu / Lark**: group settings → Bots → Custom bot; enable signature verification and copy the secret. `SPACE_NOTIFY_DEFAULT=feishu://open.feishu.cn/open-apis/bot/v2/hook/<token>?secret=<secret>`.

**Discord**: channel → Integrations → Webhooks; `SPACE_NOTIFY_DEFAULT=discord://<webhook_id>/<webhook_token>`. Slack, DingTalk, WeCom, Bark, ntfy and a generic webhook are listed in [notify.md](notify.md#channel-urls).

Then:

```bash
SPACE_NOTIFY_DEFAULT=...
SPACE_NOTIFY_TASKS=default
# optional second channel for a class of message: SPACE_NOTIFY_OPS=..., and apps name it in space.yaml
```

```bash
systemctl --user restart ai-space
curl -s -X POST -H "Authorization: Bearer $SPACE_API_TOKEN" http://127.0.0.1:8700/api/notify/channels/default/test
```

A message arrives, or `GET /api/notify/channels` shows the provider's error. Bot tokens live only here; apps never see them.

## 9. Peers

Optional (`space setup peers`). Skip this on a single machine. Peers are not addressed by IP: a peer is reached by its tunnel hostname (step 5), so the same hostnames serve both the operator and the hub. Decide which role this machine has:

What follows, and what `space setup peers` configures, is the older way (`SPACE_PEER_*` and `SPACE_HUB_TOKEN`), which keeps working. A peer is better added over a package connection, which needs no hostname on the peer ([peers.md](peers.md#adding-a-peer)), and a peer set up below is moved onto one later with `space peer migrate` on the hub ([peers.md](peers.md#moving-a-legacy-peer)).

- **This is the only machine, or the hub** (the one whose panel you open): nothing to set now. When a second machine exists, add to this `.env` `SPACE_PEER_<NAME>=https://space-<name>.example.com`, `SPACE_PEER_<NAME>_TOKEN=<that machine's SPACE_HUB_TOKEN>` and, if its Access app is not bypassed on `/api/peer/*`, `SPACE_PEER_<NAME>_HEADERS=CF-Access-Client-Id: ...; CF-Access-Client-Secret: ...`; restart; `GET /api/peers` shows `ok` and the counts.
- **This is a peer** of a hub elsewhere: `SPACE_HUB_TOKEN=$(openssl rand -hex 32)` and `SPACE_NAME=<name>` in this `.env`, the Access bypass or service token from step 6 on this panel hostname, and the token goes into the hub's `.env`.

What the hub token grants is everything the panel grants: chats with write permissions on this machine. Treat the hub's workspace accordingly. Details in [peers.md](peers.md).

## 10. First app and checks

The quickest first app comes from the app catalog: the panel's App Store tile, or
`space app install <name>` (the signed package; `--source` clones and builds it in
`app-src/<name>` instead; [app-catalog.md](app-catalog.md)). An app of your own, or one that is
deployed by `git push`, goes in by hand as below.

Put an app in place and walk through every service once. The `space-app` skill (`skills/space-app/SKILL.md`) does this in a chat; by hand:

```bash
cd ~/.ai-space/apps && git clone https://github.com/<you>/<app>.git      # or write apps/<name>/space.yaml for a link app
# the app's own .env (its secrets) and its dependencies (bun install); under SPACE_SUPERVISOR=operator also its user unit
curl -s -X POST -H "Authorization: Bearer $SPACE_API_TOKEN" http://127.0.0.1:8700/api/apps/sync
```

With the wildcard and router from step 5 the app is reachable at `https://<app>.example.com` as soon as the sync returns (a manifest with `url: /`, or one naming that hostname). Without them, add the app's hostname and its Access application on the dashboard now (steps 5 and 6).

Then check, in this order:

1. `journalctl --user -u ai-space -n 50` shows the app synced: storage provisioned, tasks registered, no manifest error.
2. `https://space.example.com` shows the tile (next to the default app's); the settings pop-over lists the service with its health.
3. Chat with "Space Assistant" (the space agent) and with the app's agent; the answer streams. With `acceptEdits` the agent can write in the app directory. Sessions reopen from the list.
4. Tasks drawer: run one task by hand (`POST /api/tasks/:id/run` with the token) and see the run and its output.
5. `cat ~/.ai-space/data/<app>/space.env` holds `DATABASE_URL`, `BLOB_URL` and `SPACE_APP_TOKEN`. Under `space`, `space app service <app>` shows `space-<app>.service` active and the last sync `installed` or `unchanged`, and `~/.ai-space/run/env/<app>.env` carries those variables plus `PORT`; under `operator`, the app's own unit has `EnvironmentFile=-%h/.ai-space/data/<app>/space.env`.
6. Stop a task's target once so it fails three times, or post a test notification: the message arrives on the default channel.
7. `git push <host> main` from the laptop redeploys and the unit comes back within seconds; the push ends with `ai-space deploy result: ok ...` ([git-push deploys](#git-push-deploys)).

## Windows

The Server runs on Windows itself, without WSL. The short way is AI Space Desktop for Windows: it carries the Server and installs it, with no Bun and nothing asked, into `%LOCALAPPDATA%\ai-space` with the workspace `%USERPROFILE%\.ai-space` and a Task Scheduler task as its background service ([electron-desktop.md](electron-desktop.md#this-computers-space), [release.md](release.md#installing-the-server)). Without the client, `irm https://ai-space.me/install.ps1 | iex` installs the same Server from the release's Windows x64 archive, which Windows on Arm runs emulated ([release.md](release.md#one-command-install)).

To remove it, use Settings › Desktop Client › This Computer's Space › Uninstall… in the client, or in a new terminal (the installer put `space` on your `Path`):

```powershell
space uninstall --dry-run     # what it would do
space uninstall               # stop the service, take space off your Path, delete %LOCALAPPDATA%\ai-space
space uninstall --workspace   # also delete %USERPROFILE%\.ai-space: every app, database and setting
```

Without `--workspace` your apps and data stay, and installing again picks them up. The program directory goes a few seconds after the command ends, since Windows will not delete a running program; close a terminal or an Explorer window that is open inside it first, or that part is left behind. What a browser stored for the panel and the apps' pages is the browser's to clear ([release.md](release.md#installing-the-server)).

From a checkout it needs Bun (the version in `.bun-version` or newer), Git, and an agent CLI that is signed in (`claude`). In PowerShell:

```powershell
git clone https://github.com/ericz-lab/ai-space.git; cd ai-space
bun install
bun src/index.ts init
bun src/index.ts start
```

`init` finds the agent CLIs on `Path` and in the per-user tool directories (`%USERPROFILE%\.local\bin`, `%APPDATA%\npm`, ...) and writes `runtimes.yaml`; `start` serves the panel on `http://127.0.0.1:8700`. What differs from Linux and macOS:

- **Links.** A user without Developer Mode may not make symbolic links. The skills in `<workspace>\.claude\skills\` are directory junctions, and `CLAUDE.md` is a copy of `AGENTS.md` that ai-space rewrites with it until someone else edits the copy. With Developer Mode on, `CLAUDE.md` is a symbolic link as elsewhere.
- **One service per workspace.** The lock on `run\service.lock` is a handle opened with no sharing instead of `flock`; a second `start` on the same workspace is refused the same way.

- **Apps.** An app of the catalog installs, opens, stops, starts, upgrades, rolls back and is removed as elsewhere (`space app install ai-todo`, `space app build ai-todo` from its source in `app-src\`). Windows keeps no executable bit, so an installed file is checked by its size and digest alone, and a package built on Windows marks no file executable.
- **Commands.** A manifest's `build:` and `deploy:` commands, command tasks and the operator's log and stop templates are written for a POSIX shell. On Windows they run in the one Git for Windows ships (`<Git>\bin\sh.exe`, found from `git` on `Path` or in `Program Files`); `SPACE_SHELL` names another. `C:\Windows\System32\bash.exe` is never used: it starts WSL. Inside that shell the working directory reads as an MSYS path (`/c/Users/...`).

- **Words of the `space` command.** `space.cmd` passes through cmd.exe, which ends the command at a line break and takes a bare `&`, `|`, `<`, `>` or `%NAME%` for its own; inside double quotes all but the line break and `%NAME%` come through. In PowerShell the installer's `space.ps1` hands on every word as it is. It is written only where the execution policy lets scripts run (`Get-ExecutionPolicy` says `RemoteSigned`, `Unrestricted` or `Bypass`), since PowerShell would otherwise refuse it and not look at `space.cmd`; a desktop Windows allows none until you say so (`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`, then install again or upgrade). A bare `--` has to be quoted there (`'--'`): PowerShell keeps it from a script. What works everywhere for a long or many-line text is stdin: `Get-Content note.txt | space -p -`.

- **The background service.** `bun src/index.ts service install` registers a task of the Task Scheduler that starts ai-space when you log on, in your own session, where your agent CLIs are signed in ([release.md](release.md#the-background-service)); `service status`, `stop`, `start`, `restart` and `remove` as elsewhere. Its output goes to `<workspace>\logs\space.log`. A stop ends the process at once: there is no drain on Windows.

- **The web terminal.** With `SPACE_TERMINAL_ENABLED=1` the panel's terminal opens PowerShell in a pseudoconsole ([terminal.md](terminal.md)); `SPACE_TERMINAL_SHELL` names another shell.

Not there yet on Windows: an app run on its own (`space app mode APP standalone`).

## What is not covered yet

- **The workspace `.env`.** `~/.ai-space/data/` is snapshotted daily to the R2 bucket once step 7 is done (see [backup.md](backup.md); `bun src/index.ts backups` lists them, `backup-verify` opens the newest). `~/.ai-space/.env` is never in a snapshot: keep a copy in the password manager.
- **Handing a running machine over to `SPACE_SUPERVISOR=space` in one step.** It goes app by app with `space app supervise <app>`, which waits for health and rolls back ([supervision.md](supervision.md#hand-over)). An app installer that writes its own unit must skip that when it sees `SPACE_SUPERVISOR=space` in its environment (`install-defaults` passes it), or its unit and the space's conflict.
- **PostgreSQL.** Only if an app declares `storage.database: postgres`: install the server, create a superuser for ai-space, set `SPACE_PG_ADMIN_URL`.

## Outside this repository

A release publishes AI Space Desktop and the Server on its own again (after 0.4.0, whose `install.sh` was a stub); what outside this repository has to follow, and this change does not do, is listed in [release.md](release.md#outside-this-repository): the install command, the two ways and the download links on ai-space.me, the owner's release job (the R2 mirror now runs in GitHub Actions, [release.md](release.md#the-r2-mirror)), and the download counter's names.

## Reinstall and recovery

The machine's identity is `~/.ai-space/.env`, `~/.ai-space/data/`, `~/.ai-space/apps/*/.env` and the three tool logins. With those restored on a fresh box, steps 1 to 4 and a `systemctl --user restart ai-space` bring everything back; the tunnel token and the Access apps are on Cloudflare's side and survive the machine.

# Installing ai-space as an agent

This is the procedure for a coding agent (Claude Code, Codex, or any tool with a shell) that has been asked to install ai-space. [install.md](install.md) is the reference and explains every choice; this file is the order to do things in, what to ask the person, where to stop, and how to prove the result. Read both before running anything.

## Ground rules

- **This is the source install: for development and for machines deployed by `git push`.** On a computer the person sits at (a Mac, a Windows PC, a Linux desktop), the way is AI Space Desktop: it carries the Server and installs it at its first launch ([electron-desktop.md](electron-desktop.md#this-computers-space)); point the person to it rather than running this procedure there. On a server or a headless machine that will not be deployed from a checkout, the shorter way is the one-command Server install, run as the owning user after step 1: `curl -fsSL https://ai-space.me/install.sh | bash` (Linux, macOS) or `irm https://ai-space.me/install.ps1 | iex` (Windows) ([release.md](release.md#one-command-install)); then continue from step 4 (setup and the extensions), and `space upgrade` updates it later. Ask the person which they want when it is not clear. If `space service info` on the machine already shows a unit (`source: release` for one the client or the script installed, `source: checkout` for a source install), say so and stop before installing over it.
- **Two shapes.** Either you run on the person's machine and reach the server over `ssh <host>`, or you run on the server itself inside the checkout at `~/.ai-space/core`. Say which shape you are in at the start; every command below is meant for the server.
- **Root only for step 1.** Create the user, packages, time zone, swap and firewall with `sudo`, then do everything else as the user that owns ai-space. Never run the service, Bun, Claude Code or `gh` as root.
- **Stop at the browser.** The Claude login, `gh auth login` and `cf auth login` (or, on the dashboard route, the Cloudflare tunnel and the Access application) need a browser. Print the URL or code, tell the person exactly what to do, wait.
- **Show before you write.** Print the `.env` values you intend to write, with secrets masked, and get a yes. Secrets go into `~/.ai-space/.env` or the tools' own stores and nowhere else; never into a commit, a log line or the chat transcript when it can be avoided.
- **No new ports.** ai-space, every app and the peer routes bind loopback; only SSH is open. Do not change that to "make it reachable".
- **Prove, do not assume.** Every phase ends with a command whose output you paste. The checklist at the end is the definition of done.

## Ask first

Before touching the machine, ask for what has no default:

1. The host and the SSH user you may use, or confirmation that you are on the server.
2. The name of the user that will own ai-space (default `space`; on a cloud image the existing sudo user is fine).
3. A short machine name for `SPACE_NAME`.
4. Which optional extensions to add now; each can be added later with `space setup <name>`, and none is needed for the basic install:
   - `ingress`: the panel on a domain of their own, through Cloudflare. Not needed to open it on a phone or another computer: that is `space remote pair`, at the end of phase 5;
   - `github`: a GitHub owner for new apps' repositories (and `gh` for private repositories and pushes);
   - `backup`: an S3 or R2 bucket, or a backup directory;
   - `notifications`: a chat channel;
   - `peers`: another machine.

Everything else has a default from `.env.example` and the docs. The basic install (phases 1, 2, 3, 5 and 8) needs no GitHub account, Cloudflare account, domain or bucket.

## Procedure

### Phase 1: system (root part of install.md step 1)

```bash
sudo adduser --disabled-password --gecos '' space && sudo usermod -aG sudo space   # skip if using an existing user
sudo apt-get update && sudo apt-get install -y git curl unzip build-essential
sudo timedatectl set-timezone <zone>
sudo loginctl enable-linger space
sudo ufw default deny incoming && sudo ufw allow OpenSSH && sudo ufw --force enable
```

If you created a new user, copy the SSH key so the person can log in as it: `~/.ssh/authorized_keys` into the new home, owned by the user, mode 700 on the directory. Swap (2 GB) only on a box with 2 GB RAM or less.

Proof: `id space`, `timedatectl | grep zone`, `sudo ufw status`.

### Phase 2: Bun and git identity (user part of step 1)

As the ai-space user:

```bash
curl -fsSL https://bun.sh/install | bash
echo 'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"' >> ~/.profile && source ~/.profile
git config --global user.name "<name>" && git config --global user.email "<email>" && git config --global init.defaultBranch main
```

Proof: `bun --version` prints 1.4.5 (the version in `.bun-version`) or newer.

### Phase 3: Claude Code (step 2)

```bash
curl -fsSL https://claude.ai/install.sh | bash
claude --version
```

If the installer answers 403 (some cloud provider IP ranges are blocked), install from npm instead: `bun add -g @anthropic-ai/claude-code --registry https://registry.npmjs.org`. The explicit registry matters on images that ship a `~/.npmrc` pointing at a vendor mirror that does not carry the package.

Then stop: the person runs `claude` once and `/login` (URL plus code on a headless machine), or gives you an `ANTHROPIC_API_KEY` for the workspace `.env`. When they say it is done:

Proof: `claude -p "Say ok" --output-format json` from `/tmp` returns `"is_error":false`.

### Phase 4: GitHub CLI (step 3, extension `github`, optional)

Only needed to clone private app repositories, for agents that push, and for `space app new` to create a repository for each new app. Public repositories clone with git alone. Install `gh` from the package repository as in install.md, then stop for `gh auth login --web` (device code). After: `gh auth setup-git`, and `SPACE_GITHUB_OWNER=<user or org>` in the workspace `.env` if new apps should get a repository there.

Proof: `gh auth status`.

### Phase 5: ai-space core (step 4)

```bash
mkdir -p ~/.ai-space && git clone https://github.com/<owner>/ai-space.git ~/.ai-space/core
cd ~/.ai-space/core && bash deploy/install.sh
```

`install.sh` installs dependencies, creates the workspace with a starter `.env` (on a new workspace with `SPACE_DEFAULT_APPS=none`, a `SPACE_PACKAGE_PORT` and a `runtimes.yaml` of the agent CLIs found, [install.md](install.md#a-new-workspace)), installs and starts the ai-space unit and waits for `/healthz`. A new workspace clones no app: apps come from the app catalog. To bring the old default app back, run the first install as `SPACE_DEFAULT_APPS=https://github.com/ericz-lab/ai-usage.git bash deploy/install.sh`; `install.sh` then runs its installer (its own user unit on port 8880). If `systemctl --user` reports no bus, `export XDG_RUNTIME_DIR=/run/user/$(id -u)` or log in again over SSH.

`bun run setup` is interactive and made for a terminal; do not drive it. Fill `~/.ai-space/.env` yourself from `.env.example`, keeping the lines `init` wrote:

```bash
SPACE_HOST=127.0.0.1
SPACE_PORT=8700
SPACE_API_TOKEN=<openssl rand -hex 32>
SPACE_MAX_CONCURRENCY=2            # 4 on a box with 4 GB or more
SPACE_CHAT_MODEL=sonnet
SPACE_SUPERVISOR=space             # operator only when `loginctl show-user $USER -p Linger` is not Linger=yes (on a Mac: when `launchctl print gui/$(id -u)` fails)
SPACE_NAME=<machine name>
```

With `SPACE_SUPERVISOR=operator` add `SPACE_SERVICE_STOP=systemctl --user disable --now {app}`; with `space` leave `SPACE_SERVICE_STOP` and `SPACE_SERVICE_LOGS` out, or ai-space will not start ([supervision.md](supervision.md)).

Show the values, write them, `systemctl --user restart ai-space`. `install.sh` reports the core as installed once `/healthz` answers; a default app whose installer fails is reported on its own line and retried with `bun src/index.ts install-defaults`, not a failed install.

Proof: `curl -s 127.0.0.1:8700/healthz` answers `"ok":true` (with the version); `curl -s 127.0.0.1:8700/api/apps` lists the apps installed so far (none on a new workspace; `ai-usage` when it was asked for, and then `curl -s 127.0.0.1:8880/healthz` answers); `journalctl --user -u ai-space -n 20` shows `listening on` and no error. Also set up git-push deploys from the person's machine if you are in the first shape (install.md step 4, second block) and prove it with one push. With phase 8, this is the basic install.

**Then the person connects their phone or computer.** Stop here, and ask them to run this in their own terminal; there is no domain or account to set up ([install.md](install.md#your-phone-and-other-computers)):

```bash
ssh -t <host> space remote pair      # on the server itself: space remote pair
```

It asks them to turn remote access on (a certificate from Let's Encrypt, under its Subscriber Agreement), shows a QR code and a link, and asks them to allow the device by its four digits. **Do not run it for them**, answer its questions through a terminal of yours, or call `/api/remote` instead: letting a device in is the owner's decision, and the command refuses to run without a person's terminal. If they want none of this, or the Server is on Windows, show them the forward: `ssh -L 8700:127.0.0.1:8700 <host>` on their machine, then `http://127.0.0.1:8700`; an app with its own port needs its port forwarded the same way.

Proof: `space remote` lists the device, and the person has the panel open on it. When it says what keeps it from working, tell the person that.

### Phase 6: tunnel and Access (steps 5 and 6, extension `ingress`, only with a domain)

Order matters: the Access application first, the public hostname second, so the panel is never reachable without login.

Cloudflare changes go through the `cf` CLI ([cloudflare.md](cloudflare.md)); do not use `wrangler` or hand-written API calls.

1. Install `cf` where the person can log in (`bun add -g cf`, needs Node 22+; on the server or on their laptop). Stop: `cf auth login` opens a browser (device flow); relay the URL and code, wait, then `cf auth whoami` shows `"authenticated": true`. If the person would rather click, the dashboard route of install.md steps 5 and 6 still works: they create the tunnel and the Access application and give you the token.
2. Run the commands `setup` printed (or the list in cloudflare.md) in order: tunnel, Access applications for `space.<domain>` (and `*.<domain>` with the router) with an allow policy on their email, then the ingress, then the DNS records, then `cf tunnels token get`. Show each `--body` before running it.
3. Install `cloudflared` under `~/.local/bin` and the user unit from install.md with the token in `~/.cloudflared/env` (mode 600).

Proof: `systemctl --user is-active cloudflared`; from outside, `curl -sI https://space.<domain>/api/apps` is a 302 to the Cloudflare login; the person opens the panel in a browser and sees it after login.

### Phase 7: bucket, notifications, peers (steps 7 to 9, extensions `backup`, `notifications`, `peers`, each optional)

- **Backup to a directory** (no account): `SPACE_BACKUP_URL=file:///<mounted dir>/`, restart, then `bun src/index.ts backup space`. Proof: `bun src/index.ts backups` lists it.
- **Bucket:** `cf r2 buckets create --name <bucket>` (or the dashboard); stop: the person creates the bucket-scoped R2 API token on the dashboard and gives you the two keys. `SPACE_S3_*` in `.env`, restart, then `bun src/index.ts backup space` from the checkout. Proof: the object appears in the bucket; `bun src/index.ts backups` lists it.
- **Notifications:** `SPACE_NOTIFY_DEFAULT` and `SPACE_NOTIFY_TASKS=default`, restart. Proof: `POST /api/notify/channels/default/test` with the API token and the person confirms the message arrived.
- **Peer:** follow install.md step 9 for the role the person chose. Proof: `GET /api/peers` on the hub shows this machine `ok`.

### Phase 8: first app (step 10)

The quickest first app comes from the app catalog (`space app install <name>`, [app-catalog.md](app-catalog.md)); otherwise clone or create one app under `~/.ai-space/apps/` and `POST /api/apps/sync`. Then run the seven checks of install.md step 10. The `space-app` skill in `skills/space-app/` covers creating or adopting an app.

## Report back

End with: the shape you worked in, the user and workspace path, every `.env` key you set (values masked), the checklist below with each line marked, what was skipped and why, and the exact next action for the person if anything is waiting on them.

## Checklist

Base, required on every install:

- [ ] Non-root user owns ai-space; `sudo` works for it; only port 22 is open (`sudo ufw status`)
- [ ] Time zone set (`timedatectl`)
- [ ] `bun --version` is 1.4.5 or newer, on PATH in a fresh login shell
- [ ] git identity set (`git config --global -l`)
- [ ] One runtime logged in: `claude -p "Say ok" --output-format json` returns `"is_error":false`, `codex login status` exits 0, or `dsh` / `agy` is signed in ([runtimes.md](runtimes.md))
- [ ] `~/.ai-space/core` is a clean checkout of the intended branch (`git status`, `git log -1`)
- [ ] `systemctl --user is-active ai-space` is `active`, `is-enabled` is `enabled`, `loginctl show-user <user> -p Linger` is `yes`
- [ ] `curl -s 127.0.0.1:8700/healthz` answers `"ok":true` (with the version)
- [ ] `ss -ltn` shows 8700 on 127.0.0.1 only
- [ ] `~/.ai-space/.env` has `SPACE_API_TOKEN`, `SPACE_NAME`, `SPACE_SUPERVISOR` (and `SPACE_SERVICE_STOP` only under `operator`); mode 600; not in any git repository
- [ ] when ai-usage was installed, under `space`: `space app service ai-usage` shows `space-ai-usage.service` active, and no `ai-usage.service` of its own is enabled
- [ ] `journalctl --user -u ai-space -n 50` has no error lines
- [ ] The person has a copy of `.env` in their password manager (it is never in a backup)

Reachability, without `ingress`:

- [ ] The person opened the panel on a device of theirs: `space remote` lists it, or they used `ssh -L 8700:127.0.0.1:8700 <host>`

Reachability, when a domain was requested (`ingress`):

- [ ] `cloudflared` user unit active; token file mode 600
- [ ] Access application exists for the panel hostname before the hostname does (`cf zero-trust access applications list`)
- [ ] `curl -sI https://space.<domain>/api/apps` from outside is 302; an incognito browser is blocked; the person can log in and see the panel

Other extensions, when requested:

- [ ] GitHub: `gh auth status` logged in, `gh auth setup-git` done, `SPACE_GITHUB_OWNER` set if new apps should get a repository
- [ ] Bucket: `backup space` ran and `backups` lists the snapshot
- [ ] Notifications: test message received on the default channel
- [ ] Peer: `GET /api/peers` shows `ok` on the hub
- [ ] Git-push deploy: one push from the person's machine redeployed and `/healthz` came back

First app, when one was added:

- [ ] Tile visible, service health dot green (or no service)
- [ ] Chat with the space agent streams an answer
- [ ] One task run by hand shows its output in the tasks drawer
- [ ] `~/.ai-space/data/<app>/space.env` exists with the expected keys

## Known snags

| Symptom | Cause | Fix |
| --- | --- | --- |
| `claude.ai/install.sh` returns 403 | the cloud provider's IP range is blocked | `bun add -g @anthropic-ai/claude-code --registry https://registry.npmjs.org` |
| `bun add -g` returns 404 from a mirror | image ships `~/.npmrc` with a vendor registry | pass `--registry https://registry.npmjs.org`, or remove the line |
| Bun installer fails on unzip | `unzip` not installed | `apt-get install -y unzip` |
| `systemctl --user` says no bus | no user session (came in via `su`) | `export XDG_RUNTIME_DIR=/run/user/$(id -u)` or log in over SSH as the user |
| `/healthz` never answers after `install.sh` | the unit failed | `journalctl --user -u ai-space -n 50`; usually a bad `.env` line |
| Chat says `Executable not found in $PATH: "claude"` | the unit predates the `PATH=` line in `deploy/ai-space.service` (systemd ignores the login shell's PATH) | reinstall the unit with `deploy/install.sh`, or set `SPACE_CHAT_BIN=/full/path/to/claude` in `~/.ai-space/.env`; app services that call `claude` themselves need the full path in their own `.env` |
| Panel opens without a login page | hostname created before the Access application | remove the hostname, create Access, add it again |

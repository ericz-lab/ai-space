---
name: space-app
description: Bring a project, a link or an app with its own repository and deploy channel (spec 1) into ai-space, or change such an app (identity, service, agents, widgets, tasks, storage, notify, status) by the app spec, then put it in the workspace and sync it. A plain new app is the app-studio skill's (spec 2), not this one's. Use when a prompt asks to add, register, adopt, edit, pause, archive or remove an app, or to give an app an agent, a widget, a scheduled task, a database, a blob store or a notification channel. 当用户说"把 XX 接入 ai-space""建一个有自己仓库和部署通道的 app""改 app""修改 app""给 XX 加个 agent / 小组件 / 定时任务 / 数据库""暂停 app""归档 app""下架 app"时触发。
argument-hint: "<name> [--link <url>] [--adopt <dir>] [--port <n>] [--no-github]"
allowed-tools: Read, Write, Edit, Glob, Grep, Bash(git *), Bash(gh *), Bash(bun *), Bash(curl *), Bash(ssh *), Bash(scp *), Bash(rsync *), Bash(mkdir *), Bash(cp *), Bash(ls *), Bash(cat *), Bash(chmod *), Bash(systemctl *), Bash(journalctl *), Bash(ss *), Bash(lsof *)
user-invocable: true
---

# space-app

The contract is [docs/app-spec.md](../../docs/app-spec.md). This skill is the procedure that gets an app from an idea to a running, registered, verified entry in the workspace, and the procedure for changing one afterwards. Nothing here is machine-specific: hosts, ports, tokens and channels come from the workspace and the operator.

When creating or changing timestamps, deadlines, date inputs, reports or scheduled tasks, read [Time and timezone conventions](../../docs/time.md) and apply its field semantics, timezone resolution and verification checklist. Do not assume the server's timezone is the user's timezone.

Two places you may be running:

- **on the space host**, in an operator session: the workspace is `${SPACE_HOME:-~/.ai-space}` and the Space API is `http://127.0.0.1:${SPACE_PORT:-8700}`;
- **on a development machine** with SSH access to the host: prefix host-side commands with `ssh <host>` and copy files with `scp` or `rsync`. Ask which host when it is not obvious.

Set these once and reuse them in every command below:

```bash
WS=${SPACE_HOME:-$HOME/.ai-space}
API=http://127.0.0.1:${SPACE_PORT:-8700}
TOKEN=$(grep -E '^SPACE_API_TOKEN=' "$WS/.env" 2>/dev/null | cut -d= -f2-)
[ -n "$TOKEN" ] || TOKEN=$(cat "$WS/run/operator-token" 2>/dev/null)   # on the host
```

## 0. Decide the mode

| Mode | When | What is produced |
| --- | --- | --- |
| **link** | the operator wants a page, a tool elsewhere or a repository on the panel | `apps/<name>/space.yaml` with identity fields only (manifest-only app) |
| **create** | a new app the person wants in a repository with a deploy channel of its own; any other new app is a spec-2 package, by the [app-studio](../app-studio/SKILL.md) skill (`space app create`) | a new repository from `templates/`, deployed into `apps/<name>` |
| **adopt** | an existing project that should become an app | `space.yaml` and the service contract added to that repository |
| **edit** | anything about an existing app changes | the manifest (and code) changed in the repository, redeployed, resynced |

Collect what is missing before touching anything:

| Item | Rule |
| --- | --- |
| name | `[a-z0-9][a-z0-9._-]*`; directory = repository = `name:` = unit = data directory. Renaming later touches all five, so settle it first. |
| description | one sentence; goes on the panel card and into every agent's context |
| page or not | an app with a page declares `url:` and gets a tile; without `url` it has no tile, whatever else it declares |
| service or not | a process that listens gets `service:` (port, health); an agent-only or task-only app has none |
| icon | an SVG in the repository (64x64 viewBox, rounded square), an emoji, or an http(s) URL |

Do not invent values: a description you cannot write from the request is a question to the operator, not a guess.

## 1. Read the workspace first

```bash
curl -sS -H "authorization: Bearer $TOKEN" "$API/api/apps?all=1" | jq -r '.apps[] | [.name, .status, (.url // "-")] | @tsv'   # names already taken
curl -sS -H "authorization: Bearer $TOKEN" "$API/api/services"   | jq -r '.services[] | [.app, .port] | @tsv'                # ports already taken
grep -E '^SPACE_(NOTIFY_|S3_|PG_ADMIN_URL)' "$WS/.env" | cut -d= -f1                          # channels, S3, Postgres available
```

Pick a free port for a service. Declare only what the workspace can honour: `storage.blobs: s3` needs `SPACE_S3_*`, `storage.database: postgres` needs `SPACE_PG_ADMIN_URL`, a `notify.channels` entry needs a matching `SPACE_NOTIFY_<NAME>`. If the operator wants one that is not configured, say so and either configure it with them or leave the section out.

## 2. Link app

One request, no repository, no restart. Either hand the panel a link and let it read the page:

```bash
curl -sS -X POST "$API/api/apps" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"link":"https://example.test/tool"}'
```

or post the identity fields directly (`name`, `title`, `description`, `icon` as emoji or URL, `url`, `repo`). The panel writes `apps/<name>/space.yaml` and syncs it. A link app cannot declare a service; if it later grows code, replace the directory with the clone (mode **adopt**) and restart.

An app that runs on another machine with its own ai-space does not need a link app: connect that machine as a peer through a package connection ([docs/peers.md](../../docs/peers.md)) and its apps, agents, widgets and services appear here as `<peer>/<app>`, with chat forwarded. `GET /api/peers` lists link apps a peer makes redundant under `duplicates`; delete those.

To remove one: `curl -sS -X DELETE -H "authorization: Bearer $TOKEN" "$API/api/apps/<name>"`. For an app with code the same call uninstalls it: service stopped, directory moved to `<workspace>/trash/`, data kept.

## 3. Create a code app

1. **Directory and template.** `space app new <name> --dir <projects>/<name> [--title T] [--port N] [--no-github]` does this step and step 8 in one go when the `space` command is on `PATH` (an ai-space checkout: `bin/space`); then continue at step 2. By hand: create the project directory where the operator keeps projects (ask if unknown; never inside the ai-space checkout) and copy `templates/` from this skill into it: `space.yaml`, `README.md`, `AGENTS.md`, `env.example` (rename to `.env.example`), `gitignore` (rename to `.gitignore`), `icon.svg`, `src/index.ts`, `agents/assistant.md`, `agents/assistant.svg`, `deploy/app.service`, `deploy/post-receive`, `deploy.sh`. Replace every `my-app` / `My App` / `8710` with the real name, title and port. Delete the sections the app does not need (`agents`, `widgets`, `tasks`, `storage`, `notify`); an empty section is worse than none.
2. **Service contract** (only if the app has a service): read `PORT`, bind `127.0.0.1` and nothing else, answer `GET /healthz` with 200, log to stdout, exit on `SIGTERM` within 10 seconds. The template does all of this; keep it when you replace the handler.
3. **Page** (optional). It opens inside the shell: a frame under the shell's one header, often with a conversation beside it, so it is laid out by its own width, never the window's or the device's ([App pages](../../docs/app-spec.md#app-pages)). It keeps the three page rules (full-bleed, Chinese and English, theme button; the package template's `public/` has them ready to copy), marks its header and every control in it the person needs for [the system bar](../../docs/app-spec.md#the-system-bar), and loads `/_space/usage.js`, `/_space/feedback.js` and `/_space/talk.js` (at runtime when a bundler builds the page). It has **no chat, question box or assistant button**, and no `assistant:` section: [New conversation](../../docs/app-spec.md#one-way-in-to-the-ai) in the shell's header is the one way in to the AI. The page says what is on screen with `spaceTalk.context` (names and ids, never a text), brings words to a new conversation with `compose`, and reads its data again in `onAnswer`; all of it optional, since the script is missing on the app's bare port.
4. **Widget** (optional): `GET <source>` returns `{ ok: true, items: [{ text, url?, time? }] }`, at most twenty items, and `{ ok: false, error }` on failure. A path `source` needs a `service`; without one give a full URL. The same answer may add `blocks` (a state card), `views` (2 to 4 switchable block sets), `copy` on a block, and `actions` that POST back to the same `source` with `x-space-widget-action: 1` and `{ action, value? }`; the source then answers `{ ok: true, message? }` or `{ ok: false, error }`. See [Blocks](../../docs/app-spec.md#blocks-a-state-card-instead-of-a-list) and [Views, copy and actions](../../docs/app-spec.md#views-copy-and-actions).
5. **Agent** (optional): a prompt file per agent under `agents/`. **The first one listed answers New conversation over the app**; an app that lists none has the space's own assistant there, which works from its `AGENTS.md` and capabilities. Write the prompt self-contained (the app's `AGENTS.md` and description are appended automatically). The agent works through the app's own commands, since it cannot press the page's buttons: give the app a `src/cli.ts` with what the person may ask for (list, show by id, add, change) and describe it in the prompt. `tools` is what runs without asking: name the commands that read and those that can be taken back (`Bash(bun src/cli.ts list *)`), never bare `Bash` or `Bash(bun *)`, and leave out every write that cannot be undone, so the person is asked; the prompt also says to wait for a yes, because Codex does not read `tools`. **Every agent gets its own `avatar`** (`agents/<name>.svg`, 64x64 viewBox rounded square in the app's colours with a glyph that says what the agent does, or a single emoji); without one the panel falls back to the app icon and the agent is indistinguishable from the app. Check `GET /api/agents` shows the avatar after the sync.
6. **Skills** (optional): one directory per skill under `skills/<name>/SKILL.md`, referenced from the agents that use them. Write each one for every machine the app runs on: no hostname, IP address, ssh alias, home directory or path outside the workspace, and no marker of its own to tell "the server" from "the dev machine". Paths come from the app's environment (`SPACE_APP_DIR`, `SPACE_APP_DATA_DIR`, `DATABASE_URL`, `BLOB_URL`, in `data/<app>/space.env` on the host), the API from `SPACE_API_URL`, and where the session runs from the workspace `AGENTS.md` ("This machine"). A skill that must reach another machine takes the host from the operator's notes (`AGENTS.local.md`) or asks. Machine facts the app needs go in the Deployment section of its `AGENTS.md`, not into skills or prompts.
7. **Validate the manifest** from an ai-space checkout before deploying, so a rejected app never reaches the host:

   ```bash
   APP_DIR=/path/to/my-app bun -e 'import { loadManifest } from "./src/space/manifest/manifest.ts"; const m = await loadManifest(process.env.APP_DIR!); console.log("ok", m.app)'
   ```

   Any error means the whole app would be skipped at sync; fix it here. This replaces `bun run validate` until that command exists.
8. **Repository.** `git init` and a first commit with the template. GitHub is an optional extension of the space: only when `SPACE_GITHUB_OWNER` is set in the workspace `.env` (`space setup github`) and `gh` is logged in, also create a private repository named after the app under that owner (`gh repo create <owner>/<name> --private --source . --push`) unless `--no-github`, and put the origin URL into `repo:`. Otherwise the app stays a local repository; do not ask the operator to set up GitHub just to create an app. The repository never holds `.env`, `space.env`, `data/` or database files; the template `.gitignore` already says so.

## 4. Adopt an existing project

Same end state as a created app, reached by adding to what exists:

- `space.yaml` at the repository root, name equal to the directory the app will live in;
- the service contract from step 3.2 (`PORT`, loopback, `/healthz`, `SIGTERM`); keep the project's old variables as fallbacks so it still runs standalone;
- its skills and prompts rewritten by step 3.6: a project that grew up on one machine usually has `ssh <host>` and `~/<project>/data/...` baked into them, and those send a session on the host over ssh to itself and to a path the workspace no longer uses;
- storage read from `DATABASE_URL` / `DATABASE_URL_<NAME>` / `BLOB_URL` + `S3_*` first, old variables second. An existing SQLite file placed at `<workspace>/data/<app>/<database>.db` (`main.db` for the default database) before the first sync is kept as it is, never rewritten; see [docs/storage.md](../../docs/storage.md);
- its page as in step 3.3: the header marked, the three scripts, and a chat or AI button of its own taken out in favour of New conversation;
- a widget endpoint if the panel should show anything; `.env.example` covering every variable; `AGENTS.md` with the app-spec skeleton; the template `.gitignore` entries; the unit loading `space.env`;
- cron entries the project used to have become `tasks:` and leave the crontab.

Validate as in step 3.7.

## 5. Put it in the workspace

1. **Directory.** `<workspace>/apps/<name>` on the host is a clone or a checkout of the repository, never a copy without `.git`. Deployment channels, pick one and write it into the app's `AGENTS.md`: a bare repository at `<workspace>/repos/<name>.git` whose `post-receive` hook is the template `deploy/post-receive` (`space app deploy`: checkout, the manifest's `deploy` install, check and build, restart only when they pass; preferred), `git pull` on the host, or the template `deploy.sh` (rsync, install the unit, restart, health check; no sudo). Put the type check into `deploy.check` so a broken push never restarts the service.
2. **Secrets.** Real values go to `<workspace>/apps/<name>/.env` with `scp`; the workspace `.env` holds anything the manifest references as `${VAR}`.
3. **Service.** Under `SPACE_SUPERVISOR=space` skip this step: the sync writes and starts `space-<name>.service`, and a hand-installed `<name>.service` is a conflict. Under `operator`, a user-level systemd unit runs it: install `deploy/app.service` as `~/.config/systemd/user/<name>.service`, `loginctl enable-linger`, `systemctl --user enable --now <name>`. The unit loads the app `.env` and `<workspace>/data/<name>/space.env`, so provisioned storage reaches the process without code. Unit changes are not deployed by a git hook; reinstall the file and `daemon-reload` by hand (`deploy.sh` does).
4. **Register.** No restart is needed in either case.
   - A **new directory** is registered by the workspace-wide sync, which re-reads every `apps/*/space.yaml` the way boot does:

     ```bash
     space app sync            # or: curl -sS -X POST "$API/api/apps/sync" -H "authorization: Bearer $TOKEN"
     ```

     The response has `synced` (one summary per app: tasks created, updated, orphaned) and `skipped` (directory and parse error for every rejected manifest; the others still sync). Your app must be in `synced`.
   - An **existing app** re-reads only its own manifest:

     ```bash
     space app sync <name>     # or: curl -sS -X POST "$API/api/apps/<name>/sync" -H "authorization: Bearer $TOKEN"
     ```

     A 400 carries the parse error and the previous good state stays.
5. **Expose** (only for apps with a page). Exposure is the operator's tunnel and access layer, outside ai-space: put the access rule in place before the hostname resolves, point the hostname at `127.0.0.1:<port>`, then write the public URL into `url:` and sync again. No `url`, no tile.

## 6. Edit an existing app

The manifest lives in the repository. Change it there, commit, deploy, sync; never edit `<workspace>/apps/<name>/space.yaml` in place for an app with code, because the next deploy silently reverts it. Manifest-only apps are the exception: they have no repository, so edit the file on the host (or delete and recreate through the API).

| Change | Do | Then |
| --- | --- | --- |
| identity (`title`, `description`, `icon`, `url`, `repo`) | edit the top level; `title` and `description` in English, other languages under `i18n:`, names as in [Display names](../../docs/app-spec.md#display-names) (app `Notes`, agent `Notes Librarian`, widget `Notes · Recent`) | sync; tile appears only with `url` |
| `service` | change command, port (check `GET /api/services` for clashes), health | reinstall the unit if the command or port changed; restart; sync |
| add or change an agent | `agents/<name>.md` + `agents/<name>.svg` + the `agents:` entry (`name`, `title`, `description`, `prompt`, `tools`, `avatar`, optional `model`, `skills`); keep the one that answers New conversation first | sync; `GET /api/agents` lists it with its avatar; open one chat turn to prove the prompt and tool list |
| add or change a widget | endpoint in the service + the `widgets:` entry (`source`, `link`, `size`, `refresh` ≥ 15s) | sync; `GET /api/widgets` shows its payload or its error |
| a button that sets an AI to work on something | `POST /api/talks` with `{ ref, title, text, project? }` from the service, `/_space/talk.js` and `spaceTalk.open(id)` on the page, the state from `GET /api/talks?ref=` ([docs/talks.md](../../docs/talks.md)); no manifest field, and no runner, transcript or approvals of the app's own | press it: the space asks the person, then the conversation runs beside the app |
| what the AI knows of the page, an "ask about this" button | `spaceTalk.context` / `compose` / `onAnswer` from `/_space/talk.js` ([one way in](../../docs/app-spec.md#one-way-in-to-the-ai)); what the AI should do is a command of the app, named in its agent's prompt | open the app in the shell, press New conversation: "In view" names what is open |
| add or change a task | one of `at` / `every` / `schedule` and/or `triggers: [{ event: <app>/<event>, filter, debounce }]`, one of `run.http` / `run.command` / `run.agent`, a `timeout`, optional `notify: { when: [error], channel }` | sync; `GET /api/tasks` shows the effective schedule and triggers; `POST /api/tasks/:id/run` with the token proves the target, `POST /api/events` with the publisher's `SPACE_APP_TOKEN` proves a trigger |
| storage | `database`, `databases: [...]`, `blobs` | sync provisions and rewrites `space.env`; restart the service so it reads the new variables; nothing is ever dropped by a manifest change |
| notify | `channels`, `default`, `title`, `window` | every channel must exist as `SPACE_NOTIFY_<NAME>` in the workspace `.env`; sync |
| pause / archive | `status: paused` (listed, tasks and service stop) or `archived` (hidden, everything stops) | sync; storage stays |
| hide from the panel | `PATCH /api/apps/<name>` with `{ "hidden": true }`; the app stays registered and scheduled | not a manifest field; the layout keeps it |
| remove | `space app uninstall <name>` (or `DELETE /api/apps/<name>`): stops the service and moves the checkout to `<workspace>/trash/`; tasks, agents and widgets disappear | `<workspace>/data/<name>/` stays until the operator removes it by hand; confirm before deleting anything |

Parsing is strict: an unknown key or a wrong type rejects the whole app. Validate locally (step 3.7) before every deploy.

## 7. Verify

Every mode ends with evidence, not a claim:

```bash
curl -sS -H "authorization: Bearer $TOKEN" "$API/api/apps/<name>" | jq '.app | {name, status, url, agents: (.agents|length), widgets: (.widgets|length)}'
curl -sS -H "authorization: Bearer $TOKEN" "$API/api/services" | jq '.services[] | select(.app=="<name>")'       # port + health, apps with a service
curl -sS -H "authorization: Bearer $TOKEN" "$API/api/widgets"  | jq '.widgets[] | select(.app=="<name>")'         # widget payload or error
curl -sS -H "authorization: Bearer $TOKEN" "$API/api/tasks"    | jq '.tasks[] | select(.app=="<name>") | {name, nextRunAt: .state.nextRunAt}'
curl -sS -H "authorization: Bearer $TOKEN" "$API/api/agents"   | jq '.agents[] | select(.app=="<name>")'
curl -sS -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:<port>/healthz"     # on the host
cat "$WS/data/<name>/space.env"                                                 # provisioned variables, never edited by hand
```

An app with a page is then looked at in a browser, as docs/app-spec.md#checking-a-page says: in its own tab at 1440 and 375 px, both languages and themes, and in the shell (`/#/app/<name>`), where its controls stand in the shell's header, New conversation opens beside it with the right "In view", and the page is whole at the width that is left. Report what was seen. An app that still has a chat of its own also passes docs/app-spec.md#pages-with-a-message-box.

Then record what went live in the app's `AGENTS.md` (host, port, unit, deploy command, public URL) and report to the operator: repository, host and port, public URL or "no page", what the panel shows, and every step skipped with its reason.

## Pitfalls

- A new app directory is unknown to the per-app route: `POST /api/apps/<name>/sync` answers 404 until `POST /api/apps/sync` (or a boot) has seen the directory.
- An app without `url` has no tile even with a service, agents and widgets; an app with neither `url` nor `service` appears nowhere except `GET /api/apps?all=1`.
- A widget `source` given as a path needs a `service` with a port; an app without one must give a full URL.
- Manifests edited on the host drift from the repository and are lost on the next deploy. Edit in the repository.
- `space.env` is generated; hand edits are overwritten at the next sync. Change the manifest instead.
- A dev server started with `eval "$(space app env <name>)"` or `space.env` opens the installed app's real database and blobs; six apps' dev copies wrote into the person's data that way (2026-12). Start a dev copy with `eval "$(space app env <name> --dev)"`: same token and API URL, `SPACE_APP_DATA_DIR`, `DATABASE_URL*` and `BLOB_URL` in a scratch directory (`--data <dir>` to choose it; a postgres database becomes a SQLite file there, an S3 store a file store).
- A unit file is not part of what a git hook deploys. Copy it and `systemctl --user daemon-reload` yourself.
- Ports are unique per workspace; two services on one port fight silently. Check `GET /api/services` first.
- Task cron expressions live only in `space.yaml`; anything left in a crontab runs twice.
- Deleting an app directory does not delete `<workspace>/data/<name>/`; that is a separate, confirmed step.
- Bare `Bash` in an agent's `tools` is a shell for anyone who can reach the panel. Use `Bash(cmd *)` patterns.
- A skill or prompt with a hostname, ssh alias, home directory or "am I on the server" marker of its own works on the machine it was written on and nowhere else: a query skill written on a dev machine kept ssh-ing from the host to the host, and to a data path from before the app moved into the workspace. Take paths from `space.env` and the machine from the workspace `AGENTS.md` (step 3.6).
- A page shipped inside a framed card, in one language, or without a theme button had to be redone in one app after another (hive, 2026-10). Every page keeps the three page rules of docs/app-spec.md#app-pages from the first version: full-bleed, Chinese and English with a 中 / EN switch, a system / light / dark theme button applied before the first paint. A spec-1 app with a page gives its manifest `url: …?lang={lang}`; a package's page gets `?lang=` from the Space's entry without declaring it, and keeps the template's handling (read `?lang` first, save it, the switch overrides) as docs/i18n.md#apps describes.
- Every page loads `/_space/feedback.js` from the first version. Its button (Fix this, 随手改) shows only when the page has a tab of its own; in the shell the person asks New conversation for the change. Both work from the app's `AGENTS.md`, so keep its rules, checks and deploy channel current. See docs/app-spec.md#fix-this.
- Twelve apps had built a chat, an AI button or a question box of their own, and all of them were taken out again (2026-12). Do not add one, nor an `assistant:` section or the chat widget.
- A page that chooses its layout by `screen.width` or the user agent shows its desktop layout in the narrow frame beside an open conversation. Use media or container queries: in the frame they go by the page's own width.
- A packaged app also runs on Windows: a file path made with `new URL(..., import.meta.url).pathname` is `/C:/...` there and opens nothing (the store's ai-todo and task-shelf showed broken icons, 2026-11). Use `Bun.fileURLToPath(new URL(...))` or `import.meta.dir`; `space app release` refuses the `.pathname` form for a portable package.
- A fix merged to an app's main reaches nobody who installed it from the store until it is released: ai-todo's Windows fix sat on main for a day while the store served the broken 0.1.0. When a change touches what the package carries, raise `version` in `space.release.yaml` and `package.json` in the same pull request and push the `v<version>` tag after the merge.
- Bun 1.3.0's YAML reads ` ... ` inside a value as a document end, except unquoted in a nested mapping. Write "etc." or "…" in manifest text instead.
- An agent without `avatar` shows the app icon on the panel; an app that was shipped that way (portfolio, 2026-09-08) had to be patched afterwards. Add the avatar together with the prompt file.

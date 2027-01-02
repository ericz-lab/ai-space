# CLI: one `space` command for the whole space

Status: implemented (`src/cli/`, `bin/space`, `src/space/logs/`). `bun src/index.ts <command>` is the same program, and its older subcommand spellings are aliases.

## Problem

Everything a space does is reachable from the shell today, but in three different spellings:

- `bun src/index.ts <command>` from inside `~/.ai-space/core`, for the handful of commands that grew there one by one: `init`, `setup`, `env`, `notify`, `backup`, `backup-verify`, `backups`, `restore`, `model-import`, `chat-import`. Each parses its own arguments, prints its own usage line, and exits with its own codes.
- `curl -s http://127.0.0.1:8700/api/...` with a bearer token for everything else: tasks, apps, services, model usage, notifications, backups' status, peers, the router. The generated workspace `AGENTS.md` teaches agents these routes one by one.
- `journalctl --user -u <app>` and `systemctl --user ...` for the parts ai-space does not cover yet (an app's log, a restart).

The web terminal ([terminal.md](terminal.md)) removed the need for an SSH client, but what one types into it is still this mix. An operator has to remember which spelling covers which verb, an agent has to be taught all three, and a skill that wants to be portable across machines ([machines.md](machines.md)) has to spell out `cd ~/.ai-space/core && bun src/index.ts ...` because there is no command on `PATH`.

## Shape

One executable, `space`, on `PATH` on every machine that runs ai-space, and on the laptop. Nouns then verbs, `gh`-style, one screen of help per level:

```
space                                 talk to the Developer in this directory (space code)
space status                          the machine at a glance
space ops     ls | scan | ignore | sleeps | set
space auth    status | init | reset-password | revoke-sessions | device-add | devices | device-revoke
space app     ls | show | sync | deploy | service | start | stop | restart | mode | supervise | hide | unhide | uninstall | env | new
              create | build | catalog | release | keygen | pack | inspect-package | install | upgrade | packages | open | rollback | remove-package
space task    ls | show | run | runs | enable | disable | create | rm
space logs    <app> [-n 100] [-f]     an app's log, or `space logs space` for ai-space itself
space model   usage | calls | status | budget | run | import
space usage   [--window 30d] [--kind app|agent|builtin]
space notify  send | ls | channels | test
space backup  run | ls | verify | restore
space chat    ls | import | search
space remote  status | pair | on | off | remove
space delegate start | say | stop | show | ls | race
space worktree add | ls | show | rm | pr | sweep | diff
space develop ls | add | rm | sessions | snapshots
space orders  give | goal | fork | group | from-issue | issues | schedule | import
space dashboard list | cards | show | create | add | remove | move | rename | delete
space component create | update | show | list | delete
space widget create | update | show | list | delete
space interface show | set | rail | add | remove | undo | reset
space pages   publish | ls | show | versions | rollback | export | rm | import
space event   ls | emit
space consumer ls | show | add | rotate | rm
space hook    ls | show | add | deliveries | rotate | rm
space messenger ls | connect | disconnect | bind | set | unbind
space peer    ls | rename | migrate
space connection ls | create | grant | scopes | same-app | alias | fallback | enable | disable | rm
space mesh    status
space browser ls | accounts | open | snapshot | goto | click | hold | fill | press | screenshot | ask | done
space memory  ls | show | write | rm | sync | approve
space router  show | sync
space api     <METHOD> <path> [body]  the escape hatch: one raw call with the token added
space service status | info | install | start | stop | restart | remove | workspace
space upgrade | uninstall | open
space setup   [github | ingress | backup | notifications | peers]
space init | start | install-defaults | codex-upgrade
space completion zsh | bash
```

The CLI is a client of the running ai-space, not a second implementation of it:

```
space task run x ──── HTTP + token ────▶ 127.0.0.1:8700 /api/tasks/x/run
                                              │
                                        the same code the panel uses
```

Rules:

- **One implementation per operation, in the service.** A verb that has a route calls the route; a verb that has none gets the route first, then the verb. The CLI never opens `space.db` for something the API can answer. The exceptions are the commands that must work with ai-space down or before it exists: `init`, `setup`, `start`, `install-defaults`, `codex-upgrade`, `auth *`, `service *`, `upgrade`, `uninstall`, `app env` (reads the storage inventory), `app new`, `app pack`/`inspect-package`/`release`/`keygen`, `backup run`, `backup ls --target`, `backup verify`, `backup restore`, `model import`, `chat import`. They stay disk-bound, as they were. `backup run` is disk-bound on purpose: it is the command the daily task spawns, and an operator typing it wants the synchronous result, not a 202.
- **Same command anywhere.** On the machine it talks to loopback. From a task's `command:` it inherits `SPACE_API_URL` and `SPACE_APP_TOKEN` from `space.env`, so `space notify send` and `space event emit` need no `--app`. From the laptop it reaches a machine through a forwarded port (`SPACE_API_URL=http://127.0.0.1:8701`) or, simpler, `ssh <host> space ...`, since the binary is there. Peers are not addressed through the hub (only a conversation is, with [`--on`](#on-another-machine)): a peer exposes `/api/peer/*` only, and its tasks, logs and backups stay on that machine ([peers.md](peers.md)).
- **Readable by default, parseable on request.** Human output is a table with fixed columns, relative times and no color. `--json` prints exactly what the route returned, so an agent or a script gets the API's own shape and nothing invented by the CLI. Errors go to stderr as `space: <what>`; stdout carries only the result, so `eval "$(space app env x)"` and `space task ls --json | jq` stay clean.
- **stdin only when asked.** A body or a prompt comes from the argument, from `--json-file`, or from stdin when the argument is `-` (`space -p -`). The CLI never reads stdin on its own: inside a task or a hook, stdin may be a pipe nobody closes, and a command that waits on it hangs the run.
- **Questions only on a terminal.** `app uninstall`, `task rm`, `consumer rotate`/`rm`, `hook rotate`/`rm`, `connection rm` (and full trust), `app rollback`/`remove-package`, `auth revoke-sessions`, `auth device-revoke`, `orders schedule rm`, `orders issues rm` and `uninstall` ask before acting, and `app install`/`upgrade` of a catalog app asks before trusting a publisher this Space does not trust yet; `--yes` (or `-y`) skips the question (`--trust` the publisher's), and without a terminal the question is a usage error rather than a silent default. Answering no prints `nothing done` (`uninstall`: `nothing removed`) and exits `1`.
- **Say what happens.** A verb that changes something prints one sentence saying what it did (`connection ID removed`), not the route's JSON, unless `--json`. A request that takes a while (an install, a build, a restart) prints one progress line on stderr first; `-q` drops it. A mistyped command or verb names the nearest one (`did you mean: space status?`). When nothing answers, the error names the next step: `space service status`/`start` for this machine, `--url`/`SPACE_API_URL` for another; a `401` names `--token`/`SPACE_API_TOKEN`, and `space status` stops on it rather than showing an empty machine.
- **Honest exit codes.** `0` done; `1` the operation failed (the server said no, a run failed, a delivery errored or is still queued under `--wait`); `2` usage; `3` ai-space not reachable; `130` for a `space -p` ended with Ctrl+C. The older `notify` returned `1` for both failure and unreachable; the scheduler's hooks only test for non-zero, so the split is safe.
- **No new dependency.** Argument parsing is by hand, in `src/cli/args.ts` (every flag declared, an unknown one a usage error); there are some thirty nouns, not a hundred flags.
- **The old spellings keep working.** `bun src/index.ts backup <app>` is what the backup task spawns and what the older docs say. `main.ts` keeps them as aliases (`env` → `app env`, `new-app` → `app new`, `backup` → `backup run`, `backup-verify` → `backup verify`, `backups` → `backup ls`, `restore` → `backup restore`, `model-import` → `model import`, `chat-import` → `chat import`; `notify …` is `notify send …` because `send` is that noun's default verb). An alias followed by `help` (`space backups help`, `space help restore`) prints the help of its noun. Nothing outside the checkout changed on the day the CLI landed.

## Commands

`APP` and `TASK` are names as the API knows them; a task is `<app>/<task>` or its id.

| Command | Does | Route or file |
| --- | --- | --- |
| `space` / `space code [PATH] [-c \| -r [ID]] [--on MACHINE] [--model M] [--permission ask\|edit\|plan\|full] [--effort E] [-p WORDS\|- [--deny]]` | a conversation with the Developer in a directory, in the terminal; `-p` sends one message and prints the answer ([below](#space-in-a-terminal)) | `/api/develop/*`, `/api/agents/space/developer/*`, `/api/conversations`; the same under `/api/peers/:peer/` with `--on` |
| `space harness -p [PROMPT] [flags]` | ai-space's own agent as one process per conversation, with Claude Code's flags and `stream-json` over stdio: what the Space harness runtime starts ([harness.md](harness.md#protocol)); by hand it answers one message, from the argument or stdin | the model at `ANTHROPIC_BASE_URL`, disk |
| `space auth status` / `init [--password-stdin]` / `reset-password [--password-stdin]` / `revoke-sessions [--yes]` / `device-add <name>` / `devices` / `device-revoke <id> [--yes]` | the owner's password, sessions and device credentials of the built-in sign-in ([auth.md](auth.md)); the password is asked without echo or read from stdin, never an argument | disk (`space.db`), works without ai-space |
| `space app create NAME [--title T] [--description D]` / `space app build NAME` | apps made inside the Space: the source in `app-src/NAME` from the template, packed and installed or upgraded ([app-studio.md](app-studio.md)) | `/api/studio/*` |
| `space service status` / `install [--root DIR] [--bun PATH]` / `start` / `stop` / `restart` / `remove` / `workspace` | ai-space's own background service on this machine: the systemd user unit on Linux, the LaunchAgent on a Mac, the Task Scheduler task on Windows; `install` is what `deploy/install.sh` runs, `restart` is for after an `.env` edit ([release.md](release.md#the-background-service)) | disk and systemd, launchd or Windows Task Scheduler, works without ai-space |
| `space service info [--json]` | read only: whether the unit is installed and runs, the directory it runs (`root`) and what that is (`source`: `release` for `<prefix>/current` of a release installation, with its `prefix`, `RELEASE.json` as `release` and who installed it as `installedBy` (`desktop`, `script`); `checkout` for a source tree; `unknown`), the workspace and the port its `.env` names (else 8700). AI Space Desktop decides by it whether it may manage this computer's Server ([electron-desktop.md](electron-desktop.md#this-computers-space)) | disk and a read of systemd, launchd or the Task Scheduler, works without ai-space |
| `space upgrade [--version <x.y.z>] [--force]` / `space upgrade --from <archive.tar.gz> [--force]` / `space upgrade --check` / `space uninstall [--workspace] [--yes] [--dry-run]` | a release installation: download the latest (or that) release's Server archive for this machine from the R2 mirror or GitHub, check its SHA-256 against the release's manifest and install it when it is newer (never older, the same version is current, `--force` overrides); `--from` installs an archive at hand (not older and not the same build unless `--force`); rollback when it does not answer. A Server AI Space Desktop installed (`installedBy: desktop`) is left to the client, a source checkout to git. `--check` prints the installed and the latest version. `uninstall` removes the services, the `space` command and the program; the workspace stays unless `--workspace` ([release.md](release.md#upgrading)) | the release's manifest and archive, disk, the service manager |
| `space open [--print]` | open the panel in the browser, or print its address | none |
| `space status` | health, app services with their health, tasks failing or overdue, last backup per app, model calls in flight, peers up or down, how long the Space has run this time and in all; one screen | `/healthz`, `/api/services`, `/api/tasks`, `/api/backups`, `/api/model/status`, `/api/peers`, `/api/space/uptime` |
| `space ops` | what the Space's watch over itself found ([ops.md](ops.md)): each machine's state, CPU, memory and disk, every open problem with its check id, and the inspections that are late or unclear | `GET /api/ops` |
| `space ops scan` | look now instead of waiting for the next five minutes | `POST /api/ops/scan` |
| `space ops ignore CHECK [--off]`, `space ops sleeps PEER [--off]` | send no more news about a check (a peer's: `PEER/CHECK`); this peer may sleep | `PATCH /api/ops/checks` |
| `space ops set [--notify on\|off] [--disk N] [--memory N] [--cpu N]` | notifications and limits; without a flag it prints them | `PATCH /api/ops/settings` |
| `space app ls [--panel]` | every app: title, status, service health, url, hidden (`--panel`: only what the panel shows) | `GET /api/apps?all=1` |
| `space app catalog [--refresh]` / `space app install NAME [--source [--ref REF]] [--no-source] [--replace-app] [--trust]` / `space app upgrade NAME [--source [--ref REF]\|--package] [--no-source] [--replace-source] [--replace-app] [--trust]` | apps of the app catalog: what is listed, installed and updatable; install the signed package or build from source in `app-src/NAME` ([app-catalog.md](app-catalog.md)) | `/api/app-catalog/*` |
| `space app release [DIR] [--output-dir D] [--variant bundle\|source\|both] [--sign-key FILE]` / `space app keygen --out FILE` | build a checkout by its `build:` section into the packages to publish; make a publisher's signing key ([app-catalog.md](app-catalog.md#publishing-an-app)) | disk, works without ai-space |
| `space app pack DIR --output FILE [--include PATH,...] [--manifest FILE] [--target OS/ARCH] [--source-included] [--sign-key FILE]` | build a package from explicitly selected prepared files, without network or build hooks ([app-packages.md](app-packages.md)) | disk, works without ai-space |
| `space app inspect-package FILE [--trusted-key FILE] [--check-host]` | verify every file and inspect signature/compatibility without executing code | disk, works without ai-space |
| `space app show APP` | the manifest as synced, storage, tasks, agents, widgets, last backup | `GET /api/apps/:app`, `.../storage`, `.../backups` |
| `space app sync [APP]` | re-read one `space.yaml` or every app directory | `POST /api/apps/sync`, `POST /api/apps/:app/sync` |
| `space app deploy APP [--rev REV] [--git-dir DIR] [--no-restart]` | on the host: check out `REV`, run the manifest's `deploy` install, check and build commands, then sync and restart; a failure restores the previous tree and leaves the service running, exit 1 ([app-spec.md](app-spec.md#deploy)) | disk (`src/space/deploy/`), then `POST /api/apps/:app/sync`, `GET`/`POST /api/apps/:app/service` |
| `space app service APP` | a package app: its process state, pid, port, since when, mode, last error. A spec-1 app: who runs the service (`SPACE_SUPERVISOR`), the unit, its state, restarts, since when, the last sync's outcome ([supervision.md](supervision.md)) | `GET /api/packages/apps/:app/runtime`, `GET /api/apps/:app/service` |
| `space app start` / `stop` / `restart APP` | a package app: its process, by hand; a stop holds until the next start ([app-packages.md](app-packages.md#the-owners-control-of-a-process)). A spec-1 app: the space's unit; under `operator` the answer names the `systemctl` command instead | `POST /api/packages/apps/:app/runtime`, `POST /api/apps/:app/service` |
| `space app mode APP on-demand\|background\|standalone\|default` | how this Space runs a package app's process: started when used and stopped when idle, kept running, as a system service of its own that outlives a restart or stop of the Space ([app-packages.md](app-packages.md#running-on-its-own)), or as the app declares | `POST /api/packages/apps/:app/runtime` |
| `space app supervise APP [space\|operator]` | hand the app from the operator's unit to the space's (or back), waiting for health and rolling back on failure; exit 1 when rolled back ([supervision.md](supervision.md#hand-over)) | `POST /api/apps/:app/service` `{ action: "supervise" }` |
| `space app hide APP` / `unhide` | the panel's hidden flag | `PATCH /api/apps/:app` |
| `space app uninstall APP [--yes] [--force]` | stop, remove, forget; asks unless `--yes`; refuses while a task of the app runs unless `--force` | `DELETE /api/apps/:app` |
| `space app exec APP@MACHINE [--stdin] [--timeout 10m] -- COMMAND…` | in a turn of that app's agent running here: one command of the app, run on the machine the app is on; its output and exit code ([model-machines.md](model-machines.md#the-app-there-the-conversation-here)) | `POST /api/away/exec` |
| `space app env APP` | `export` lines of the provisioned variables; stderr warns they are the installed app's data | disk (`storage.envFor`) |
| `space app env APP --dev [--data DIR]` | the same for a dev server: data, databases and blobs in a scratch `DIR` | disk (`storage.devEnvFor`) |
| `space app new NAME [--dir D] [--title T] [--port N] [--no-github]` | the `new-app` command of [app-spec.md](app-spec.md): the `space-app` template filled in, `git init`, first commit, a private repository under `SPACE_GITHUB_OWNER` when set and `gh` is on PATH (otherwise a warning, and the app stays local) | disk (`app-new.ts`) |
| `space task ls [--app APP] [--failing] [--all]` | task, schedule, enabled, last run, next run (`--all`: orphaned tasks too) | `GET /api/tasks` |
| `space task show TASK` | effective view, state, last runs | `GET /api/tasks/:id`, `/runs?limit=5` |
| `space task run TASK [--wait] [--timeout D]` | force a run; `--wait` polls the run history to its end, prints the output and exits with its status | `POST /api/tasks/:id/run`, then `GET .../runs` |
| `space task runs TASK [-n 20] [--output]` | history, newest first (`--output`: each run's captured output) | `GET /api/tasks/:id/runs` |
| `space task enable` / `disable TASK [--reset]` | `{ enabled }` override; `--reset` clears it | `PATCH /api/tasks/:id` |
| `space task create` / `rm TASK [--yes]` | an API task from flags (`--app --name --cron [--tz]\|--every\|--at --http [--method]\|--command [--cwd]`, optional `--timeout --description`), a JSON argument, `-` or `--json-file`; delete an API task or an orphaned manifest task with its history (a live manifest task is removed in `space.yaml`) | `POST`, `DELETE /api/tasks` |
| `space logs APP [-n N] [-f]` | the app's log, tail or follow; `space logs space` for ai-space | `GET /api/apps/:app/logs` (new, below) |
| `space model usage [--window 5h\|24h\|7d\|30d] [--app APP] [--by app\|tag\|model\|runtime]` | sums by app, tag, model, runtime; the same numbers as the panel's Model usage | `GET /api/model/usage` |
| `space model calls [--app] [--tag] [-n]` | recent calls | `GET /api/model/calls` |
| `space model status` | runtimes, concurrency, in flight; then each runtime that met a credit, quota or rate limit: resting now or ready, the last limit and until when it rested | `GET /api/model/status` |
| `space model budget [ls]` / `set APP\|--space [--tokens N] [--usd X] [--tz ZONE]` / `clear APP\|--space` | daily budgets with today's use; set one (`--tokens` takes `500k`, `2M`; a new budget needs `--tz`, its day's zone, a changed one keeps its own; `set` replaces both limits); remove one ([model.md](model.md#budgets)) | `/api/model/budgets*` |
| `space model run [--app] [--model\|-m] [--tag] [--mode slim\|full] [--system] [--timeout D] PROMPT\|-` | one call, the answer streamed to stdout (`stream: true`); `--timeout` takes `90s`, `10m`, `1h` or plain milliseconds; `--json` for the whole answer with the ledger row; a call past a daily budget exits 1 with the refusal | `POST /api/model/run` |
| `space model import APP FILE` | today's `model-import` | disk |
| `space usage [--window 7d\|30d\|90d\|all] [--kind app\|agent\|builtin]` | opens and time in use per app, agent and built-in, by time and then opens; the panel's App usage ([usage.md](usage.md)) | `GET /api/usage` |
| `space notify send [--app] [--level] [--title] [--url LINK] [--channel C] [--key K [--window D]] [--wait] TEXT` | today's `notify`, same flags; `--channel` sends to one channel only, `--key` dedups within `--window` (default from the manifest's `notify.window`) | `POST /api/notify` |
| `space notify ls [--app] [-n]` | history with deliveries | `GET /api/notifications` |
| `space notify channels` / `test NAME` | channels and their state; a test message | `GET /api/notify/channels`, `POST .../test` |
| `space backup run APP` | snapshot now, synchronously: the same code the daily task spawns | disk (`backup/cli.ts`) |
| `space backup ls [APP] [--target]` | every app's last snapshot, or one app's list; `--target` lists the bucket itself, no ai-space needed | `GET /api/backups`, `GET /api/apps/:app/backups` |
| `space backup verify [APP…]` / `restore APP [--at TIME] (--to DIR \| --in-place [--stopped])` | today's `backup-verify` and `restore`, unchanged | disk |
| `space chat ls --app APP --scope S [-n 30]` / `import APP FILE` | threads of one scope; the older `chat-import` | `GET /api/chat/threads`, disk |
| `space chat search WORDS... [--agent APP/AGENT] [-n 20]` | messages of every agent's kept sessions that hold every word (a quoted phrase is one), best first: the agent, the session, the message's place, its age and a snippet ([sessions.md](sessions.md#search)) | `GET /api/sessions/search` |
| `space event ls [--name] [--app] [-n 30]` / `emit NAME [--data JSON] [--app APP]` | recent events; publish one | `GET`, `POST /api/events` |
| `space consumer ls` / `show NAME` | external consumers of the bus: events, calls, token hint, last contact; one with its delivery counts ([events.md](events.md#external-consumers)) | `GET /api/consumers`, `GET /api/consumers/:name` |
| `space consumer add NAME --event E [--filter k=v1,v2] [--call APP/CAP] [--description D]` | create one; `--filter` applies to every event and call; or a JSON body, `-`, `--json-file`; prints the token once | `POST /api/consumers` |
| `space consumer rotate NAME [--yes]` / `rm NAME [--yes]` | a new token, or revoke; both end the old token and its open streams at once | `POST /api/consumers/:name/rotate`, `DELETE /api/consumers/:name` |
| `space hook ls` / `show NAME` / `deliveries NAME [--limit N]` | webhooks ([hooks.md](hooks.md)): form, event, last delivery; one with the tasks it starts; what came in and why something was refused | `GET /api/hooks`, `GET /api/hooks/:name`, `GET /api/hooks/:name/deliveries` |
| `space hook add NAME [--event APP/EVENT] [--github]` | create one, for the event `hooks/NAME` unless named; prints its address and, once, its secret | `POST /api/hooks` |
| `space hook rotate NAME [--yes]` / `rm NAME [--yes]` | a new secret, or remove; the old secret or the address ends at once | `POST /api/hooks/:name/rotate`, `DELETE /api/hooks/:name` |
| `space messenger ls` | talking to an agent from Feishu ([messengers.md](messengers.md)): the connection, who may write, what was ignored | `GET /api/messengers` |
| `space messenger connect feishu [--app-id ID] [--secret-stdin]` / `disconnect feishu [--yes]` | set the Feishu app (asks for its id and secret; a script pipes the secret), or forget it | `POST`, `DELETE /api/messengers/feishu` |
| `space messenger bind NAME [--id ou_…] [--agent APP/AGENT] [--approve on\|off]` / `set NAME …` / `unbind NAME [--yes]` | let a person write (prints the code they send to the bot), change their agent or whether they may approve, or remove them | `POST /api/messengers/feishu/people`, `PATCH`, `DELETE /api/messengers/feishu/people/:name` |
| `space peer ls` | how each peer is reached (`connection`, or `legacy` for `SPACE_PEER_*`, with a line naming `space peer migrate` while any is left), health, snapshot age, app counts | `GET /api/peers` |
| `space peer rename OLD NEW` | rename a peer: its `.env` lines and everything the hub keeps under its name; publishes `space/peer.renamed` ([peers.md](peers.md#renaming-a-peer)) | `POST /api/peers/:peer/rename` |
| `space peer migrate NAME \| --all [--manual \| --finish] [--dry-run] [--keep-legacy] [--hub-url URL] [--hub-headers H] [--peer-id ID] [--wait S]` | move a `SPACE_PEER_*` peer onto a package connection under the same name, keeping what the hub stores for it: the connection, the peer asked to dial back with full trust (or the commands to run there, `--manual`, then `--finish`), a bounded check, the `.env` lines commented out; no restart; exit 1 when a peer is not moved ([peers.md](peers.md#moving-a-legacy-peer)) | `GET /api/peers`, `POST /api/peers/:peer/migrate` |
| `space delegate start ROLE\|AGENT --brief-file PATH\|- [--brief TEXT] [--continue ID] [--image ORDER]...` / `say ID MESSAGE` / `stop ID` / `show ID` / `ls [--session SID]` | from any agent's turn: hand work to a team member or another agent (`<app>/<agent>`, `<machine>/<app>/<agent>`; waits up to ten minutes when the person must allow it first), add a message to its running turn (exit 1 when not taken, with `ended`, `unsupported`, or `unreachable` for a delegate on another machine that does not answer), stop it (prints what it had said, and how many it started still run), its record and last steps, this conversation's delegations (a racer with its race, lane and model); `start` and `say` need the turn's `SPACE_RUN_TOKEN` and use its `SPACE_API_URL`, the others also work with the operator's token ([orders.md](orders.md#routes-and-commands)) | `/api/delegations*` |
| `space delegate race ROLE\|AGENT --models A,B[,C] --brief-file PATH\|- [--brief TEXT]` / `race show ID` / `race stop ID` / `race pick ID DELEGATION` / `race ls [--session SID]` | from an agent's turn: the same brief on two or three `runtime/tier` models, one racer each in its own worktree, the results back together as one message; a race's racers with their worktrees, diff stats and reports; stop every racer (prints what each had said); name the winner (prints how to continue it and the others' worktrees, never removed); `race` needs the turn's `SPACE_RUN_TOKEN`, the others also work with the operator's token. A role named `show`, `stop`, `pick` or `ls` is raced by its agent ([orders.md](orders.md#race)) | `/api/delegations/races*` |
| `space worktree add REPO [--name NAME] [--base REF] [--topic ID]` / `ls [--topic ID] [--all]` / `show ID` / `rm ID [--force]` / `sweep` / `pr ID [--send checks\|comments]` / `diff ID [--stat] [--path FILE]...` | the git worktree of a piece of work: fetch and branch NAME beside the checkout (`app-src/<app>-<name>/` for an app; REPO is an app's name or a path), print its path; list with ahead/behind and dirty; remove (refused without `--force` when files or commits would be lost; the branch stays); list what can go (topic archived, merged, directory gone) without removing it. `diff` prints its changes against the commit it was cut from (committed, uncommitted and untracked; binary and very large files named only; the branch's commits once its directory is gone) as a patch, `--stat` the files only ([worktrees.md](worktrees.md#changes)). In an agent's turn the run token binds it to the turn's delegation and topic, and the turn sees only its topic's ([worktrees.md](worktrees.md)). `pr` looks the branch's pull request up now and prints its state and checks; `--send checks` or `--send comments` (the person's, not a turn's) writes the failing checks with their logs' ends, or the unresolved review comments, into the topic as one order ([worktrees.md](worktrees.md#pull-requests)) | `/api/worktrees*` |
| `space develop [ls]` / `add PATH [--name NAME]` / `rm PROJECT` / `sessions [ls] [--project ID] [--archived]` / `sessions new PROJECT [--worktree [--branch NAME]] [--title T] [--model M] [--permission ask\|edit\|plan\|full] [--effort E]` / `sessions show ID` / `sessions archive ID [--undo]` / `snapshots ls ID` / `snapshots restore ID POINT [--yes]` / `snapshots prune ID [--all]` | the Develop page's projects (directories of the Server's machine; PATH made absolute where it was typed) and their sessions: list, add, forget a project with its sessions (no file is touched), list sessions newest first with their state, make one on the checkout or on a new worktree (prints its directory), read one, archive one; a session's restore points (`turn:<n>`, the files before turn n; `undo:<k>`, the files before a rewind or restore), a restore (a preview without `--yes`; the files now are kept first as an undo point), dropping the oldest beyond the caps or all ([develop.md](develop.md#checkpoints-and-rewind)). Talking to the Developer is the page's ([develop.md](develop.md)) | `/api/develop/*` |
| `space orders import decree [--from PATH\|URL] [--machine NAME]` / `import hive --from PATH [--hive-machine NAME]`, both `[--images DIR] [--dry-run]` | add the old path's history to the orders store: decree's orders (default: this workspace's `data/decree/main.db`), or hive's topic rooms with their orders and transcripts from a copy of hive's db; reads only, deletes and uninstalls nothing, a second run adds nothing; prints a count per kind and each skipped item with the reason. The path is read by the Space, on its machine ([orders.md](orders.md#importing-the-old-path)) | `POST /api/orders/import` |
| `space orders group ls [--archived]` / `new --title T --member ROLE --member ROLE... [--lead ROLE]` / `show ID` / `say ID WORDS...` / `set ID [--title T] [--lead ROLE] [--add ROLE]... [--remove ROLE]... [--archive\|--unarchive]` / `stop ID` | groups: a conversation of the person with two or more team members; the members a message names with `@` answer in turn, else the lead; `say` prints the turns it queued; `stop` stops the running turn and drops the queued ones ([orders.md](orders.md#groups)) | `/api/orders/groups*` |
| `space orders fork TOPIC` | a new topic with TOPIC's lead and settings whose first order goes on from a copy of TOPIC's conversation; TOPIC stays as it was; refused for a topic with no conversation yet or on a runtime that cannot fork ([sessions.md](sessions.md#forking-a-topic)) | `POST /api/orders/topics/:id/fork` |
| `space orders give WORDS... [--to ROLE] [--topic ID] [--queue] [--goal T --done-when T [--rounds N]]` | give an order from the command line, optionally with a goal for its topic (`--rounds` 1 to 10, default 3); prints the order and its topic | `POST /api/orders` |
| `space orders goal show ID` / `set ID --goal T --done-when T [--rounds N]` / `clear ID` | a topic's goal: show it with its round and each check's verdict and reason, set or replace it (a done, idle topic is checked at once), clear it ([orders.md](orders.md#goals)) | `GET /api/orders/topics/:id`, `PUT\|DELETE /api/orders/topics/:id/goal` |
| `space orders schedule ls` / `add --title T --text T (--cron EXPR --tz ZONE \| --at INSTANT \| --every DUR) [--to ROLE] [--model M] [--same] [--disabled]` / `rm ID [--yes]` / `run ID` | scheduled orders: list them with their next and last run, add one (a cron needs its IANA zone, an instant its offset; `--same` keeps adding to one topic), delete one (the orders it gave stay), give one's order now without moving its next run ([orders.md](orders.md#scheduled-orders)) | `/api/orders/schedules*` |
| `space orders from-issue URL\|OWNER/NAME#N [--no-plan] [--to ROLE]` | open a topic from an open GitHub issue, read with the Space machine's `gh`: its title, body, labels and newest comments go into the order as quoted material, the topic keeps the issue's link and starts in plan mode unless `--no-plan`, led by the Director or ROLE; the same open issue again prints its existing topic. Nothing is written to GitHub ([orders.md](orders.md#issues)) | `POST /api/orders/from-issue` |
| `space orders issues ls` / `add OWNER/NAME [--label L] [--no-plan] [--to ROLE] [--every MIN] [--disabled]` / `set ID [--label L] [--plan\|--no-plan] [--to ROLE] [--every MIN] [--enable\|--disable]` / `rm ID [--yes]` / `poll [ID]` | the repositories whose open issues with a label (default `space`) open topics by themselves: list them with gh's state on that machine, each watch's last poll, state and topics opened; add one (polled at once, then every 10 minutes unless `--every`); change, remove (its topics stay), poll one or all now (prints what opened, what was set aside and what waits; exit 1 when a poll failed) ([orders.md](orders.md#the-watcher)) | `/api/orders/issues*` |
| `space dashboard list` / `cards [WORD]` / `show DASHBOARD` / `create TITLE [CARD]...` / `add DASHBOARD CARD... [--size 2x2]` / `remove DASHBOARD CARD` / `move DASHBOARD CARD [POSITION] [--at 2,0] [--size 2x2]` / `rename DASHBOARD TITLE` / `delete DASHBOARD [--yes]` | the shell's dashboards; DASHBOARD is an id or a title, CARD a ref (`widget:APP/NAME`, `app:APP`, `component:ID`, `conversation:ID`, `dashboard:ID`) or, to remove or move, its number in `show`; a change that crossed another one is made again on the newer dashboard; `create` and `show` print the `[[show …]]` line. A turn uses its run token ([dashboards.md](dashboards.md#commands)) | `/api/dashboards*` |
| `space component create TITLE [FILE\|-]` / `update ID [FILE\|-] [--title TITLE]` / `show ID [--html] [--version N]` / `list` / `delete ID [--yes]` | components: HTML from a file or stdin, a new version keeps the state; prints the `[[show …]]` line. A turn uses its run token and changes only its own agent's ([dashboards.md](dashboards.md#components)) | `/api/components*` |
| `space widget create TITLE [FILE\|-] [--size 1x1\|2x1\|1x2\|2x2] [--icon EMOJI]` / `update ID [FILE\|-] [--title TITLE] [--size S] [--icon EMOJI]` / `show ID` / `list` / `delete ID [--yes]` | widgets made from JSON data, for a conversation, a dashboard and the phone's Home Screen; ID is `3f9a…` or `made-3f9a…`; `update` replaces the content whole and keeps the ticks of checks that stay; `show` says what is ticked; prints the `[[show …]]` line, and `--help` has a payload to copy. A turn uses its run token and changes only its own agent's, or one its scheduled order names ([dashboards.md](dashboards.md#made-widgets)) | `/api/made-widgets*` |
| `space interface show` / `set [--theme T] [--light COLOURS] [--dark COLOURS] [--text S] [--density D] [--radius PX] [--rail-side left\|right] [--rail-width PX] [--recent N] [--hide LIST] [--open REF] [--title WORDS] [--shortcuts LIST]` / `rail [set\|add\|remove\|move ...]` / `add PLACE REF [--height PX]` / `remove PART` / `undo` / `reset` | how the shell looks and what stands where; `set` changes only the named fields and the value `default` puts one back; a change that crossed another one is made again on the newer interface; `undo` takes back the last change, whoever made it. A turn uses its run token ([interface.md](interface.md#commands)) | `/api/interface*`, `GET /api/dashboards/cards` |
| `space pages publish FILE.html\|FOLDER\|FILE.zip [--name NAME] [--secret] [--spa] [--note TEXT]` / `ls` / `show NAME` / `versions NAME` / `rollback NAME VERSION` / `export NAME [--version N] [--to DIR]` / `rm NAME [--yes]` | W-Pages: publish a page or a new version of NAME (records the conversation that ran the command, from `SPACE_AGENT_ID`, `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`), list pages with their addresses, one page with where a comment on it goes, its versions and who published each, roll back, a version's files into a folder (default `data/pages/work/NAME`), delete ([pages.md](pages.md#the-command)) | `/api/pages/sites*` |
| `space pages import wpages [--from DIR] [--dry-run]` | add the wpages app's pages, versions, files, comments and bindings (default: this workspace's `data/wpages`, read from a copy of its db); reads only, uninstalls nothing, a second run adds nothing; prints the counts, each skipped item with the reason, and each page's old and new address ([pages.md](pages.md#importing-the-apps-pages)) | `POST /api/pages/import` |
| `space pages import whiteboard --from DIR\|main.db [--dry-run]` | the Whiteboard app's boards as whiteboard pages, read from a copy of its database; run again it adds what changed since and keeps pages changed here ([pages.md](pages.md#importing-the-whiteboard-apps-boards)) | `POST /api/pages/import` |
| `space browser …` | web pages an agent works in and the person can take over ([browser.md](browser.md)): `open URL [--in ego\|client] [--account NAME]` prints the task's id and the page as text, `click` and `fill` act on its numbered things (`click` also on a point of the screenshot, `420,260`), `hold` presses either for `--for 2s` (points and `hold` in ego only), `press` sends a key, `ask ID REASON` hands the page to the person and waits until it comes back; the other verbs are in that document | `/api/browser*` |
| `space mesh status` | the private network as this machine's mesh client sees it: each node's address, online, path (`direct`, `relay`, `idle`), home relay, OS and tags, then the connections whose endpoint is a mesh node; one line and exit 1 when there is no running client ([mesh.md](mesh.md#knowing-the-network-srcspacemesh)) | `GET /api/mesh` |
| `space remote [status]` / `pair` / `on` / `off [--yes]` / `remove ID [--yes]` | opens this Space on a phone or another computer without a domain: whether it can be reached, what keeps it and the devices let in; `pair` turns it on if needed, prints a QR code and a link, shows the device's four digits and asks to allow it. `pair` and `on` need the owner at a terminal of this machine: no `--yes`, nothing piped, not in a turn, a task or an app ([remote.md](remote.md#in-a-terminal)) | `/api/remote*` |
| `space relay serve DOMAIN --address IP --name-server NAME (--allow FILE \| --open) [--block FILE] [--limit NAME=N]…` | runs a relay on this machine until stopped, for phones to reach Spaces that open no port; needs no workspace ([remote.md](remote.md#running-a-relay)) | none |
| `space relay status [--dir DIR]` | how the relay on this machine stands: Spaces and their use this month, whom it turned away and why, certificates left, memory; read from its socket file, no address in it ([remote.md](remote.md#running-a-relay)) | none |
| `space memory [ls] [--shared \| --app APP]` / `show FILE [--app APP]` / `write FILE [--app APP] < TEXT` / `rm FILE [--app APP] [--yes]` / `sync [--now]` / `approve FILE` | the agents' long-term memory: every scope with its file count, agents and directory, or one scope's files (index first, `local/` last, whether this machine's index lists each, the `machine:` of each); print a file (`local/NAME.md` for one of `local/`); write one whole from stdin (not `MEMORY.md`, which is generated); delete one (asks unless `--yes`). Without `--app` the workspace memory ([app-spec.md](app-spec.md#memory)). `sync` shows, on a hub, the workspace memory's sync with each peer, the files held back and why, and the conflicts kept as copies; `--now` runs a round first. `approve` lets the held-back versions of a file travel as they are ([app-spec.md](app-spec.md#memory-on-several-machines)) | `/api/memory*` |
| `space router show` / `sync` | routes with status; write and reload | `GET /api/router`, `POST /api/router/sync` |
| `space api METHOD PATH [BODY\|-] [--app]` | one call with the operator token (`--app`: the app's own); JSON pretty-printed, SSE one line per event | any |
| `space init` / `setup` / `start` / `install-defaults` | the lifecycle commands, unchanged; `setup` is the basic configuration, `setup github` / `ingress` / `backup` / `notifications` / `peers` one optional extension each ([install.md](install.md)) | disk |
| `space codex-upgrade run [--dry-run] [--no-update] [--no-restart]` | update the Codex CLI, check each codex tier's model, restart so the catalogue gives the tiers ([runtimes.md](runtimes.md#keeping-codex-tiers-current)) | disk, ssh |
| `space completion zsh\|bash` | a completion script from the same command table the help prints | |

Global flags, before or after the noun: `--json`, `--url <api url>`, `--token <token>`, `-q` (no table header), `--help` at every level. One exception: after `notify send`, `--url` is the notification's link, so the API's address goes before `notify` there. `space` alone opens a conversation in a terminal ([`space` in a terminal](#space-in-a-terminal)); with stdin or stdout not a terminal, or with `--json`, it prints the help, as `space help` always does. `space <noun>` alone prints the help of that noun; a noun whose default verb takes no arguments or allows bare invocation (e.g. `status`, `init`, `setup`, `start`, `service`, `usage`, `mesh`) runs it.

A duration flag (`--every`, `--timeout`) is read as a duration in `space.yaml` is (`parseDuration` in `src/space/scheduler/schedule.ts`): a number with `ms`, `s`, `m`, `h` or `d` in any case (`30m`, `1.5h`, `1H`), or plain milliseconds, rounded down to whole milliseconds and at least 1; `0` is refused.

Two aggregate views deserve one line each. `space status` is composed in the CLI from seven existing routes rather than from a new `/api/status`, because it is the only reader and the routes already answer in milliseconds from the health cache. `space model usage` prints the same table the panel does; the CLI is the place to check a bill from a task or a cron mail without opening a browser.

## `space` in a terminal

```
cd ~/code/shop
space                     a conversation with the Developer in this directory
space -c                  go on with the newest one here
space -p "why does the cart lose its items?"      one message, the answer on stdout
```

`space` alone, in a terminal, opens a chat like Claude Code's: the answer as it is written, the tools with their output, approvals and questions, and messages added while the agent works. `space code [PATH]` is the same spelled out, for another directory. When stdin or stdout is not a terminal, `space` alone prints the help, as it always did.

It is a client of the running ai-space, not an agent of its own. The conversation is a session of the [Develop page](develop.md): the Space runs it, with the runtime, the models, the permission and the memory it has there. So:

- the same conversation goes on in the panel and on the phone, and one begun there goes on here;
- an approval shows in all of them, and the first answer counts;
- closing the terminal ends nothing: a running turn goes on in the Space, and `space -c` finds it again.

| Flag | Does |
| --- | --- |
| `-c`, `--continue` | go on with the newest conversation of the directory; when there is none, it says so and starts a new one |
| `-r`, `--resume [ID]` | choose from the conversations of every machine, or go on with one: a Develop session's number, `MACHINE/NUMBER` for another machine's |
| `--on MACHINE` | work on another machine, below |
| `--model M` | the model, as `/model` lists it (`claude/advanced`) |
| `--permission ask\|edit\|plan\|full` | what the Developer may do without asking ([permissions.md](permissions.md)); without it a new conversation takes what is set for its project |
| `--effort low\|medium\|high\|xhigh\|max` | how long the model thinks |
| `-p`, `--print WORDS` | one message without a screen, [below](#one-message-space--p) |

`--model`, `--permission` and `--effort` are kept with the conversation: it has them the next time too, here and in the panel (another machine's does not, [below](#not-yet)). `/new` begins with what the conversation has by then.

The flags work without the noun (`space -c`, `space --on david ~/work/x`): no noun begins with a dash. A bare word stays a noun, so a mistyped one gets its `did you mean`, and is never read as a path or as a message.

| Key | Does |
| --- | --- |
| Enter | send; while a turn runs, add to it, or wait behind it when the runtime cannot take it now |
| Shift+Enter, Alt+Enter, Ctrl+J | a new line |
| Esc | stop the running turn |
| Shift+Tab | the next permission: ask, edit, plan |
| Ctrl+O | the full output of a tool |
| ↑ ↓ | earlier messages |
| Ctrl+C | clear what is typed; twice, leave |

A Windows terminal may not pass Shift+Tab on; `/permission` does the same.

An approval or a question stands above the editor until it is answered, here or elsewhere: ↑ ↓ and Enter, a number on its own, or Esc to deny. It takes no key in its first half second, and none while you write: words, digits and Enter then go into the draft, and ↑, ↓ or Esc goes back to the answers. So a message typed without looking never allows anything.

`/help`, `/model`, `/permission`, `/effort`, `/compact [what to keep]`, `/new`, `/resume`, `/stop` and `/exit` are the screen's own commands; any other `/word` goes to the agent, as its skills do. `@` completes a file of the directory. The words around the conversation are Chinese when `LC_ALL`, `LC_MESSAGES` or `LANG` says so (the first of them that is set), else English.

### On another machine

`space --on david ~/work/x` talks to the Developer of a peer ([peers.md](peers.md)), through the Space the command talks to. PATH is a directory there and is taken as typed, absolute or from `~`. Without it, a terminal offers that machine's projects; without a terminal, the error lists them. An unknown or offline machine is an error that names the ones there are. `space -c --on david` goes on with the newest conversation of that machine: a peer does not tell in which directory each one works.

When `--url` or `SPACE_API_URL` names another address than this workspace's own, the Space may be on another machine, where the current directory means nothing. So PATH, `--on` or `--resume` is required, also for a port of this machine: it may be forwarded, as `http://127.0.0.1:8701` is above. What the Space runs itself (a turn, a task, an app) has the Space's own address in `SPACE_API_URL`, and needs none of them.

### One message: `space -p`

```bash
space -p "what changed since yesterday?"
git diff | space -p -                          # - reads the message from stdin
space -p "run the tests and fix what fails" --permission edit --deny
space -p "is the build green?" --json | jq -r .text
```

- **The message** is the word right after `-p`, whatever it looks like (`space -p "--json"` sends `--json`). It is at most 20,000 characters, which a `git diff` reaches quickly.
- **stdout** is the answer's text as it is written, and nothing else. With `--json` it is one object at the end: `machine`, `session`, `title`, `end` (`done`, `failed`, `stopped`, `lost`), `text`, `error`.
- **stderr**, when it is a terminal and without `-q`, shows a line per tool, and at the end how to go on with the conversation. The permission the turn runs with is told first when it is not `ask` or the conversation is an earlier one; `full` is told also where stderr is no terminal.
- **Requests.** Nobody can press Allow here. An approval or a question is told once on stderr, and the turn waits until it is answered in the panel or on the phone. With `--deny` every request is denied at once, so a script never hangs on one.
- **Exit codes.** `0` done; `1` failed, stopped or lost; `2` usage, also for an empty message; `3` ai-space not reachable; `130` after Ctrl+C and `143` after SIGTERM, which stop the turn on the Space first (a second one leaves at once); `141` when nobody reads stdout any more (`| head -1`), which stops the turn too.
- **A Space that goes away.** The command takes the line up again. When it has been down for 5 minutes, it ends with `lost`; the turn may still go on there, and `space --resume` shows it.
- It works with `--continue`, `--resume ID` and `--on`. A message to a conversation whose turn still runs is added to that turn, and what the agent says after reading it is the answer. When the turn ends before the agent read it, there is no answer: stderr says so, and the exit code is `1`.

### Not yet

- **Pictures.** Paste one in the panel; the conversation is the same.
- **`@` files on another machine.** Type the path; the agent finds it.
- **A new worktree.** `space develop sessions new PROJECT --worktree` makes one, and `space --resume NUMBER` works in it.
- **A peer's settings.** The model, permission and effort chosen here for a conversation on another machine are sent with each turn, but not kept with it there. Gone on with later, it runs at `ask`, or at that machine's own level where that allows less, until you choose another.

## The one new route: logs

`space logs` was the one verb the API could not answer: where an app's log lives depends on who runs it: the operator's command under `SPACE_SUPERVISOR=operator`, the unit's journal or log file under `space` ([supervision.md](supervision.md)).

Rather than have the CLI shell out to `journalctl` itself (which would tie it to systemd and to the machine it runs on), the route went in first and hides where the log lives (`src/space/logs/`):

```
GET /api/apps/:app/logs?lines=100          the last N lines, text/plain, the command's exit code in x-exit-code
GET /api/apps/:app/logs?follow=1           the same, then new lines as they come: SSE, one `line` event each,
                                           a comment every 15 s, `end` {code} when the command exits
GET /api/apps/space/logs                   ai-space's own log (the `ai-space` unit)
```

The backend is a per-machine command template, like `SPACE_SERVICE_STOP`: `SPACE_SERVICE_LOGS` in the workspace `.env`, with `{app}` (the unit), `{lines}` and `{follow}` (`-f` or nothing) substituted, default `journalctl --user -u {app} -n {lines} --no-pager {follow}`; on a machine without journald, `tail -n {lines} {follow} <dir>/{app}.log` does. Only those three words are substituted, only for a plain app name, and only for an app the space knows (or `space`), so the request cannot smuggle a shell word into the operator's template. The command runs under a shell wrapper that forwards the kill to its child: when the reader leaves, `journalctl -f` dies with it instead of living on under init. Operator token required: a log is not panel data. Under `SPACE_SUPERVISOR=space` ([supervision.md](supervision.md)) the template is not set and `{app}` is the space's unit, `space-<app>.service`, so the default reads its journal; on macOS the route reads the app's `<workspace>/logs/<app>/service.log` with `tail` instead (supervision.md#macos). The CLI does not change.

## Where it lives

```
bin/space                 exec bun <checkout>/src/index.ts "$@", without the current directory's bunfig.toml
src/index.ts              boot() and the services; every command word goes to src/cli/main.ts with boot injected
src/space/config.ts       loadConfig, openStorage, openBackups: what the entry point and the CLI share
src/cli/main.ts           global flags, nouns, aliases, help at every level, errors → exit codes
src/cli/types.ts          Ctx, Noun, Verb, the exit codes, UsageError, ApiError, Unreachable
src/cli/args.ts           the flag parser (declared flags, `--k v`, `--k=v`, `-k v`, `--`)
src/cli/client.ts         url + token resolution (flags, then env, then <workspace>/.env), fetch with timeout,
                          JSON and SSE readers, `ApiError` for exit 1 and `Unreachable` for exit 3
src/cli/output.ts         tables (widths from the rows, right-aligned numbers), relative times, sizes, tokens, money
src/cli/common.ts         JSON bodies, confirmations, progress lines, the app a command acts as
src/cli/task-view.ts      task lookup (<app>/<name>, bare name, id), schedule and target text
src/cli/harness.ts        `space harness`: its flags, stdin, exit codes; the words reach it unread (`main.ts`)
src/cli/code.ts           `space` alone, `space code` and `space -p`: the flags, and which conversation to open
src/cli/code/             that conversation: the Space's side (space.ts, session.ts), the screen (ui/), -p's output (print.ts)
src/cli/app.ts            `space app`; verbs in files of their own: app-deploy.ts (deploy), app-new.ts (new), app-exec.ts (exec),
                          app-studio.ts (create, build), app-catalog.ts (catalog, install, upgrade),
                          app-package.ts (pack, inspect-package, release, keygen, packages, open, rollback, remove-package)
src/cli/orders.ts         `space orders`; orders-goal.ts (give, goal), orders-issues.ts (from-issue, issues)
src/cli/worktree.ts       `space worktree`; worktree-pr.ts (pr), worktree-diff.ts (diff)
src/cli/service.ts        `space service`; upgrade.ts, uninstall.ts and open.ts one bare noun each
src/cli/lifecycle.ts      init, install-defaults, setup, codex-upgrade, start
src/cli/setup/            setup's walk-through (setup.ts), its tool and extension checks, the Cloudflare plan
src/cli/status.ts, auth.ts, task.ts, logs.ts, model.ts, usage.ts, notify.ts, backup.ts, chat.ts, delegate.ts,
        develop.ts, dashboard.ts, component.ts, widget.ts, interface.ts, pages.ts, event.ts, consumer.ts, hook.ts, peer.ts, connection.ts, mesh.ts, remote.ts, browser.ts, memory.ts, router.ts,
        api.ts, completion.ts: one noun each
src/cli/testing.ts        runCli(): the CLI against a scripted fetch, stdout and stderr collected
src/cli/testing-golden.ts golden transcripts: each case runs the real verb, compared with __golden__/<test file>.txt
src/cli/*.test.ts         every verb: the call it makes, the table it prints, the code it exits with
```

`bin/space` runs the entry point rather than `main.ts` directly so there is exactly one process shape: `src/index.ts` imports the CLI and hands it `boot`, and the CLI never imports the entry point back. Without a word `src/index.ts` is `start`, which is what the service unit runs; so `bin/space` hands on an empty word when it gets none, and `main.ts` decides between the conversation and the help. What the entry point and the CLI both need (`loadConfig`, the openers) lives in `src/space/config.ts` and is imported from there; `src/index.ts` exports only `boot`.

Install: `deploy/install.sh` links `~/.local/bin/space` to `bin/space` of the checkout (the unit and the profile already put `~/.local/bin` on `PATH`, [install.md](install.md) step 1). `package.json` has `"bin": { "space": "bin/space" }`, so a laptop checkout is `bun link` away, and `bun run space …` works without it. The generated workspace `AGENTS.md` ([guide.ts](../src/space/guide.ts)) shows the `space` spellings, the `notify` and `space-app` skills lead with them, and the older documents that still say `bun src/index.ts …` are not wrong: those words are aliases.

URL and token resolution follows what the process already has. URL: `--url`, then `SPACE_API_URL` (set in a task's command and in every app's `space.env`), then `SPACE_HOST` and `SPACE_PORT` from the workspace `.env` (a Server bound to every address, `0.0.0.0` or `::`, is reached on `127.0.0.1`), then `http://127.0.0.1:8700`. Token: `--token`, then `SPACE_API_TOKEN` from the environment or the workspace `.env`, then, for a space on this machine under `SPACE_AUTH=builtin` (its address is loopback or one of this machine's own), `<workspace>/run/operator-token`; `SPACE_APP_TOKEN` (a task's command) is presented only on the routes that take an app's identity. A `--url` that names another machine never gets the workspace `.env`'s token: pass `--token`, or set `SPACE_API_TOKEN` for that call. The CLI reads that `.env` only for these values and only when they are not already set, so a run from anywhere on the machine works without `cd`.

## What shipped

Everything in the table, in one change: the skeleton with help and exit codes, the older commands under their nouns with aliases, every read and write verb, the logs route with `SPACE_SERVICE_LOGS`, `task run --wait`, `app new`, `completion`, the `install.sh` link and the `bin` entry. Service supervision reads the journal of the space's unit through the same route and verbs.

## Not in this design

- **Remote operation through the hub.** `--on` is for a conversation only. `space --on david task ls` would need the peer to expose its whole API to the hub, which [peers.md](peers.md) deliberately does not. `ssh david space task ls` is the same keystrokes and keeps the boundary.
- **A TUI for the rest.** The conversation has a screen; for everything else tables and `-f` are enough, and the panel is the interactive view.

Model calls accept `space model run --mode slim|full --system "Custom instructions" PROMPT`.
The default text-only mode is slim. Full retains native runtime context and tools;
custom system instructions are supported in either mode. See [completion modes](runtimes.md#completion-modes).

### Package applications and Hub connections

`space app pack DIR --output FILE --include web,dist --target any/any` builds an explicitly selected artifact. Add `--manifest FILE` to use a reviewed spec-2 release manifest without changing the source tree's legacy manifest; see [package-migration.md](package-migration.md). `space app inspect-package FILE --check-host` verifies it without running code. On the selected Space (`--url`, with its operator credential), use:

```sh
space app install notes.spaceapp
space app upgrade notes-v2.spaceapp
space app packages
space app open notes
space app open notes --space-id HUB_UUID --connection CONNECTION_UUID
space app open notes --space-id HUB_UUID --connection CONNECTION_UUID --mesh
space app rollback notes RETAINED_OPERATION_ID --yes
space app remove-package notes --yes
space connection ls
space connection create incoming PEER_UUID --apps notes
space connection create outgoing HUB_UUID --endpoint https://hub.example.com --token-env MY_HUB_TOKEN
space connection create outgoing HUB_UUID --endpoint http://100.64.0.1:8700 --token-env MY_HUB_TOKEN   # a mesh node: plain HTTP
space connection create outgoing HUB_UUID --endpoint http://100.64.0.1:8700 --fallback https://hub.example.com --token-env MY_HUB_TOKEN
space connection fallback CONNECTION_UUID https://hub.example.com
space connection fallback CONNECTION_UUID --clear
space connection grant CONNECTION_UUID --apps notes
space connection grant CONNECTION_UUID --apps ''
space connection scopes CONNECTION_UUID --scopes panel,agents,events
space connection scopes CONNECTION_UUID --full-trust on --yes
space connection same-app CONNECTION_UUID on
space connection alias CONNECTION_UUID office
space connection alias CONNECTION_UUID --clear
space connection disable CONNECTION_UUID
space connection enable CONNECTION_UUID
space connection rm CONNECTION_UUID
```

`--allow-unsigned` is an explicit trust decision for a package without a signature. Signed packages use the host's configured publisher keys. Install/upgrade/change commands print an operation UUID before writing; reuse it with `--operation-id UUID` if the response is interrupted. `app open` prints a one-use URL rather than launching a browser on the server; `--mesh` asks for it on the mesh origin, for a browser that reaches the app's Space over the mesh (`road: "mesh"`, [app-packages.md](app-packages.md#direct-open)), and gets the next origin when there is none. A use-only peer connection cannot install or manage remote apps; `--url` requires a separate operator credential for that Space.

Creating an incoming connection returns its token once. Store it in the outgoing peer's host environment under the selected name; restart that Space to load a new environment variable. `--fallback URL` on an outgoing connection is a second endpoint, an HTTPS origin, dialed when the endpoint fails to connect (a network failure, a timeout, a mesh endpoint the client does not report) but not when it refuses the handshake; `connection fallback` sets or clears it later, and `connection ls` shows `fallback (<host>)` in its `via` column while the channel is on it ([mesh.md](mesh.md#connections-over-the-mesh)). `--headers-env NAME` on an outgoing connection names a second variable with `Name: value; Name: value`, headers it sends when it dials, for an access layer in front of the other Space (a Cloudflare Access service token). The `--apps` list always names apps **owned by the machine where the command runs**: installed packages, or spec-1 apps with a `service.port`, which are shared API-only ([app-packages.md](app-packages.md#source-apps-over-a-connection)). On a peer's outgoing connection it controls Hub-to-peer access and starts empty. `grant` replaces the list; an app left off it loses its in-flight requests and sockets, the connection and the other apps' streams stay up.

`scopes` sets what the other Space may do through this machine's peer API ([app-packages.md](app-packages.md#peer-scopes)): `--scopes` replaces the ticked list (`panel`, `agents`, `events`, `model`, `tasks`, `terminal`, `desktop`, `apps`, `memory`, `pages`, `manage`; empty grants none), `--full-trust on|off` the switch that grants every scope, present and future. Turning full trust on asks first, or needs `--yes` without a terminal; `create` takes `--scopes`, `--full-trust` and `--alias` too. A removed scope ends only the streams that needed it. `alias` names the other Space here as a peer (default: the name it gives itself); give it a legacy peer's old name to keep that peer's stored state ([peers.md](peers.md#adding-a-peer)). `same-app ID on|off` is the connection's same-app switch: with it on, the other Space's copy of an app that declares `counterparts` (same name, publisher and protocol) may reach this machine's copy on its declared paths with a service token, with no app grant and no tile ([cross-machine.md](cross-machine.md#apps-that-find-themselves)); off by default. `ls` shows for each connection what this machine grants (`apps here`, `scopes here`, `same-app`) and, under `peer`, whether the other Space is a peer here with what it grants, or why it is not. `space peer ls` lists every peer, legacy and connection ones; a connection peer's `url` reads `connection:<id>`.
